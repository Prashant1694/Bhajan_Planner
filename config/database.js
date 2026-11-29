const { Sequelize, Transaction } = require("sequelize");
const path = require("path");
const os = require("os");

// Under test (NODE_ENV=test, or any process started by node --test) the database is always a
// temporary file: never the project's bhajans.db, even if DB_PATH points at it.
const PROJECT_DB = path.join(__dirname, "..", "bhajans.db");
const UNDER_TEST = process.env.NODE_ENV === "test" || Boolean(process.env.NODE_TEST_CONTEXT);
const TEST_DB = path.join(os.tmpdir(), `bhajan-test-${process.pid}.db`);
const storagePath = UNDER_TEST
  ? process.env.DB_PATH && path.resolve(process.env.DB_PATH) !== path.resolve(PROJECT_DB)
    ? process.env.DB_PATH
    : TEST_DB
  : process.env.DB_PATH || PROJECT_DB;

if (process.env.NODE_ENV === "production" && !process.env.DB_PATH) {
  console.warn(
    "⚠️  [Database] WARNING: DB_PATH is not set in production. Mount a persistent volume (e.g. DB_PATH=/data/bhajans.db) so 90-day sessions, PINs, and submissions survive container restarts."
  );
}

// How long a statement waits for another writer before giving up. node-sqlite3 opens every
// connection with 1 s, which made busy Thursday evenings fail with "Server Busy".
const BUSY_TIMEOUT_MS = 30000;

// Applied once to every new connection (see getConnection below). These are per-connection
// settings, and Sequelize's SQLite dialect opens a separate connection for every transaction.
// journal_mode is not here: WAL is a property of the database file, set once at start-up
// (databaseInitializer.js).
const CONNECTION_PRAGMAS = [
  `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`,
  // Sequelize already turns this on for each connection; listed so the setting is explicit.
  "PRAGMA foreign_keys = ON",
  // A commit is on disk before the request is answered, even if the machine loses power.
  "PRAGMA synchronous = FULL",
  // Keep the -wal file small (checkpoint every ~400 KB of changes).
  "PRAGMA wal_autocheckpoint = 100",
  "PRAGMA cache_size = -20000",
  "PRAGMA temp_store = MEMORY"
];

const sequelize = new Sequelize({
  dialect: "sqlite",
  storage: storagePath,
  logging: false,
  // A transaction takes the write lock when it begins. A transaction that only took it at its
  // first write would fail at once (SQLITE_BUSY) whenever another write happened in between,
  // because WAL mode cannot upgrade an outdated read snapshot.
  transactionType: Transaction.TYPES.IMMEDIATE,
  // Busy/locked errors can still occur when another process (e.g. a one-off
  // maintenance task) writes to the same SQLite file. Retry with backoff.
  retry: {
    max: 5,
    match: [/SQLITE_BUSY/, /SQLITE_LOCKED/],
    backoffBase: 250,
    backoffExponent: 1.5
  }
});

// ------------------------------------------------------------------------------------------
// Connection set-up. The SQLite dialect never uses Sequelize's pool (pool.afterCreate never
// ran), so the settings are applied here, the first time each connection is handed out.
// ------------------------------------------------------------------------------------------
const connectionManager = sequelize.connectionManager;
const openConnection = connectionManager.getConnection.bind(connectionManager);
const closeConnection = connectionManager.releaseConnection.bind(connectionManager);
const CONFIGURED = Symbol("bhajanPlannerPragmas");
const GATE_RELEASE = Symbol("bhajanPlannerTransactionGate");

function applyConnectionPragmas(connection) {
  return new Promise((resolve, reject) => {
    connection.exec(`${CONNECTION_PRAGMAS.join(";\n")};`, (err) => (err ? reject(err) : resolve()));
  });
}

// One transaction at a time in this process; the others wait here, in JavaScript.
// Each transaction has its own connection, and node-sqlite3 runs statements on libuv's small
// thread pool (4 threads). A transaction waiting for SQLite's write lock sleeps inside its
// thread, so with a 30 s busy timeout, four waiting transactions would leave none for the one
// holding the lock, and everything would stall for 30 s or more (reproduced with 10 parallel
// transactions). SQLite allows a single writer anyway, so queueing here costs nothing.
const gateWaiters = [];
let gateHeld = false;

function passGateOn() {
  while (gateWaiters.length > 0) {
    const next = gateWaiters.shift();
    if (next.settled) continue; // gave up waiting
    next.settled = true;
    clearTimeout(next.timer);
    next.resolve(gateReleaser());
    return;
  }
  gateHeld = false;
}

function gateReleaser() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    passGateOn();
  };
}

function enterTransactionGate() {
  if (!gateHeld) {
    gateHeld = true;
    return Promise.resolve(gateReleaser());
  }
  return new Promise((resolve, reject) => {
    const waiter = { settled: false, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      // Same wording as SQLite's own error, so every "server busy" handler recognises it.
      const err = new Error(
        `SQLITE_BUSY: database is locked (another change did not finish within ${BUSY_TIMEOUT_MS / 1000} s)`
      );
      err.code = "SQLITE_BUSY";
      reject(err);
    }, BUSY_TIMEOUT_MS);
    if (typeof waiter.timer.unref === "function") waiter.timer.unref();
    gateWaiters.push(waiter);
  });
}

connectionManager.getConnection = async function getConfiguredConnection(options) {
  // Transactions ask for a connection under their own id; everything else shares "default".
  const forTransaction = Boolean(options && options.uuid && options.uuid !== "default");
  const leaveGate = forTransaction ? await enterTransactionGate() : null;
  try {
    const connection = await openConnection(options);
    if (!connection[CONFIGURED]) {
      connection[CONFIGURED] = applyConnectionPragmas(connection).catch((err) => {
        connection[CONFIGURED] = null; // try again on the next request
        throw err;
      });
    }
    await connection[CONFIGURED];
    if (leaveGate) connection[GATE_RELEASE] = leaveGate;
    return connection;
  } catch (err) {
    if (leaveGate) leaveGate();
    throw err;
  }
};

// Called when a transaction commits or rolls back (and after each query on "default", which
// stays open).
connectionManager.releaseConnection = function releaseConfiguredConnection(connection, force) {
  const leaveGate = connection ? connection[GATE_RELEASE] : null;
  if (leaveGate) connection[GATE_RELEASE] = null;
  try {
    return closeConnection(connection, force);
  } finally {
    if (leaveGate) leaveGate();
  }
};

// Called instead of releaseConnection when a COMMIT or ROLLBACK itself fails (Sequelize's
// forceCleanup). It must let the next transaction in too: otherwise one failed commit (a full disk,
// an I/O error) would hold the gate for good and every later write would wait 30 s and fail. The
// stock version hands the connection to a pool the SQLite dialect never uses; this one closes it
// (SQLite rolls back what the failed transaction left open) and forgets it.
connectionManager.destroyConnection = async function destroyConfiguredConnection(connection) {
  const leaveGate = connection ? connection[GATE_RELEASE] : null;
  if (leaveGate) connection[GATE_RELEASE] = null;
  try {
    if (connection && typeof connection.close === "function") {
      await new Promise((resolve) => connection.close(() => resolve()));
      for (const [key, value] of Object.entries(connectionManager.connections || {})) {
        if (value === connection) delete connectionManager.connections[key];
      }
    }
  } finally {
    if (leaveGate) leaveGate();
  }
};

module.exports = sequelize;
