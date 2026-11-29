// There is always an active super admin (audit P1.14): nobody can change their own role, the
// last active super admin cannot be demoted or deactivated, and the start-up bootstrap promotes
// SUPER_ADMIN_USER again instead of inserting a duplicate (which crashed every start-up).
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const bcrypt = require("bcrypt");
const { setupTestDb } = require("./setup");

let app;
let AdminUser;
let adminUserService;
let initializeSuperAdmin;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function loginAsSuperAdmin() {
  const agent = request.agent(app);
  const loginPage = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(loginPage.text)
  });
  assert.equal(res.status, 200);
  return agent;
}

async function superAdmin() {
  return AdminUser.findOne({ where: { username: process.env.SUPER_ADMIN_USER } });
}

function formFor(admin, overrides = {}) {
  return {
    display_name: admin.display_name,
    title: admin.title || "",
    username: admin.username,
    google_email: admin.google_email || "",
    role: admin.role,
    ...overrides
  };
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
  AdminUser = require("../models/AdminUser");
  adminUserService = require("../services/adminUserService");
  ({ initializeSuperAdmin } = require("../services/databaseInitializer"));
});

test("you cannot change your own role, in the form or by posting it", async () => {
  const me = await superAdmin();
  const agent = await loginAsSuperAdmin();

  const editPage = await agent.get(`/admin/admin-users/${me.id}/edit`);
  assert.equal(editPage.status, 200);
  assert.match(editPage.text, /You cannot change your own role/);

  const res = await agent
    .post(`/admin/admin-users/${me.id}`)
    .type("form")
    .send({ ...formFor(me, { role: "admin" }), _csrf: extractCsrf(editPage.text) });
  assert.equal(res.status, 400);
  assert.match(res.text, /cannot change your own role/);
  assert.equal((await superAdmin()).role, "super_admin");
});

test("the last active super admin cannot be demoted or deactivated by another admin", async () => {
  const me = await superAdmin();
  const other = await AdminUser.findOne({ where: { username: "regular_admin" } });

  await assert.rejects(
    adminUserService.updateAdmin(me.id, formFor(me, { role: "admin" }), other.id),
    /only active Super Admin/
  );
  await assert.rejects(adminUserService.toggleActive(other.id, me.id), /last active Super Admin/);
  await assert.rejects(adminUserService.deleteAdmin(other.id, me.id), /last active Super Admin/);
  const after = await superAdmin();
  assert.equal(after.role, "super_admin");
  assert.equal(after.is_active, true);
});

test("a form without a role keeps the current role instead of demoting", async () => {
  const me = await superAdmin();
  const other = await AdminUser.findOne({ where: { username: "regular_admin" } });
  const { role: _omitted, ...withoutRole } = formFor(me, { display_name: "Renamed Super Admin" });
  await adminUserService.updateAdmin(me.id, withoutRole, other.id);
  const after = await superAdmin();
  assert.equal(after.role, "super_admin");
  assert.equal(after.display_name, "Renamed Super Admin");
});

test("with two super admins, one can demote the other", async () => {
  const me = await superAdmin();
  const second = await AdminUser.create({
    username: "second_super",
    display_name: "Second Super",
    password_hash: await bcrypt.hash("Second#Super123", 4),
    role: "super_admin",
    is_active: true
  });
  await adminUserService.updateAdmin(second.id, formFor(second, { role: "admin" }), me.id);
  assert.equal((await AdminUser.findByPk(second.id)).role, "admin");
  await second.destroy();
});

test("start-up promotes SUPER_ADMIN_USER again instead of inserting a duplicate", async () => {
  const me = await superAdmin();
  // As if the account had been demoted directly in the database.
  await AdminUser.update({ role: "admin" }, { where: { id: me.id } });
  assert.equal(await AdminUser.count({ where: { role: "super_admin", is_active: true } }), 0);

  await initializeSuperAdmin(); // threw a UNIQUE constraint error before
  let after = await AdminUser.findByPk(me.id);
  assert.equal(after.role, "super_admin");
  assert.equal(await AdminUser.count({ where: { username: process.env.SUPER_ADMIN_USER } }), 1);

  // A deactivated super admin is reactivated the same way.
  await AdminUser.update({ is_active: false }, { where: { id: me.id } });
  await initializeSuperAdmin();
  after = await AdminUser.findByPk(me.id);
  assert.equal(after.is_active, true);
  assert.equal(after.role, "super_admin");

  // The password was not touched: the super admin can still sign in.
  await loginAsSuperAdmin();
});
