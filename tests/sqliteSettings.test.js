// The SQLite settings must really be in force (audit P1.12). They used to sit in
// pool.afterCreate, which Sequelize's SQLite dialect never calls, so the database ran in
// rollback-journal mode with a 1 s lock timeout and busy evenings ended in "Server Busy".
// These checks read the live values from SQLite instead of the source text.
const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const { QueryTypes } = require("sequelize");
const { setupTestDb, sequelize } = require("./setup");

async function pragma(name, transaction) {
  const rows = await sequelize.query(`PRAGMA ${name}`, { type: QueryTypes.SELECT, transaction });
  return rows[0] ? Object.values(rows[0])[0] : undefined;
}

function exec(db, sql) {
  return new Promise((resolve) => db.exec(sql, (err) => resolve(err || null)));
}

const EXPECTED = {
  busy_timeout: 30000,
  foreign_keys: 1,
  synchronous: 2, // FULL
  wal_autocheckpoint: 100,
  cache_size: -20000,
  temp_store: 2 // MEMORY
};

test.before(async () => {
  await setupTestDb();
});

test("start-up switches the database file to WAL", async () => {
  assert.equal(String(await pragma("journal_mode")).toLowerCase(), "wal");
});

test("the shared connection and every transaction's own connection get the settings", async () => {
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(Number(await pragma(name)), value, `${name} on the shared connection`);
  }
  // Sequelize opens a new connection for each transaction.
  for (let round = 0; round < 2; round++) {
    await sequelize.transaction(async (transaction) => {
      for (const [name, value] of Object.entries(EXPECTED)) {
        assert.equal(Number(await pragma(name, transaction)), value, `${name} inside a transaction`);
      }
    });
  }
});

test("a transaction holds the write lock from its first statement (BEGIN IMMEDIATE)", async () => {
  const other = new sqlite3.Database(sequelize.options.storage);
  try {
    assert.equal(await exec(other, "PRAGMA busy_timeout = 0;"), null);
    await sequelize.transaction(async (transaction) => {
      await pragma("busy_timeout", transaction); // only reads so far
      const err = await exec(other, "BEGIN IMMEDIATE;");
      assert.ok(err, "another connection must not be able to start writing");
      assert.match(err.message, /SQLITE_BUSY/);
    });
    assert.equal(await exec(other, "BEGIN IMMEDIATE; ROLLBACK;"), null, "free again after commit");
  } finally {
    await new Promise((resolve) => other.close(() => resolve()));
  }
});

test("parallel read-then-write transactions all succeed, without stalling", { timeout: 20000 }, async () => {
  await sequelize.query(
    "CREATE TABLE IF NOT EXISTS _sqlite_settings_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)"
  );
  await sequelize.query("DELETE FROM _sqlite_settings_probe");
  const started = Date.now();
  // Before: 9 of 10 failed at once with SQLITE_BUSY (deferred transactions), and with a 30 s
  // timeout but no queue, 10 hung for minutes (node-sqlite3's 4 worker threads all waiting).
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) =>
      sequelize.transaction(async (transaction) => {
        await sequelize.query("SELECT COUNT(*) AS c FROM _sqlite_settings_probe", {
          type: QueryTypes.SELECT,
          transaction
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await sequelize.query("INSERT INTO _sqlite_settings_probe (n) VALUES (:n)", {
          replacements: { n: i },
          transaction
        });
      })
    )
  );
  const failures = results.filter((r) => r.status === "rejected").map((r) => r.reason.message);
  assert.deepEqual(failures, []);
  assert.ok(Date.now() - started < 10000, `took ${Date.now() - started} ms`);
  const [rows] = await sequelize.query("SELECT COUNT(*) AS c FROM _sqlite_settings_probe");
  assert.equal(Number(rows[0].c), 12);
});

test("plain writes keep working while transactions queue", { timeout: 20000 }, async () => {
  await sequelize.query(
    "CREATE TABLE IF NOT EXISTS _sqlite_settings_mixed (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)"
  );
  const writes = [];
  for (let i = 0; i < 10; i++) {
    writes.push(
      sequelize.transaction(async (transaction) => {
        await sequelize.query("INSERT INTO _sqlite_settings_mixed (n) VALUES (:n)", {
          replacements: { n: i },
          transaction
        });
      })
    );
    writes.push(
      sequelize.query("INSERT INTO _sqlite_settings_mixed (n) VALUES (:n)", {
        replacements: { n: 100 + i }
      })
    );
  }
  const results = await Promise.allSettled(writes);
  assert.deepEqual(
    results.filter((r) => r.status === "rejected").map((r) => r.reason.message),
    []
  );
});

test("a failed transaction lets the next one in", async () => {
  await assert.rejects(
    sequelize.transaction(async (transaction) => {
      await pragma("busy_timeout", transaction);
      throw new Error("planned failure");
    }),
    /planned failure/
  );
  const value = await sequelize.transaction(async (transaction) => pragma("foreign_keys", transaction));
  assert.equal(Number(value), 1);
});

test("a COMMIT that fails does not hold up the next transaction", { timeout: 20000 }, async () => {
  // Sequelize then "kills" the connection with destroyConnection, not releaseConnection.
  const qi = sequelize.getQueryInterface();
  const realCommit = qi.commitTransaction;
  let failed = false;
  qi.commitTransaction = async function failingCommit(...args) {
    if (!failed) {
      failed = true;
      throw new Error("SQLITE_IOERR: disk I/O error (simulated)");
    }
    return realCommit.apply(this, args);
  };
  try {
    await assert.rejects(
      sequelize.transaction(async (transaction) => pragma("busy_timeout", transaction)),
      /simulated/
    );
  } finally {
    qi.commitTransaction = realCommit;
  }
  const started = Date.now();
  const value = await sequelize.transaction(async (transaction) => pragma("foreign_keys", transaction));
  assert.equal(Number(value), 1);
  assert.ok(Date.now() - started < 5000, `the next transaction waited ${Date.now() - started} ms`);
});

test("busy and locked errors from other processes are still retried", () => {
  const retry = sequelize.options.retry;
  assert.ok(retry.match.some((pattern) => String(pattern).includes("SQLITE_BUSY")));
  assert.ok(retry.match.some((pattern) => String(pattern).includes("SQLITE_LOCKED")));
  assert.equal(retry.backoffBase, 250);
});
