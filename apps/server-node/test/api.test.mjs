import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import { generateECDSAKeyPair } from "@renbostudios/edge-ota-core";
import { sha256, startServer, totp } from "./helpers.mjs";

let s, alice, bob, projectA, projectB;
const uid = crypto.randomUUID().slice(0, 8);
const aliceEmail = `alice-${uid}@test.local`;

before(async () => {
  s = await startServer();
  alice = await s.signup(aliceEmail);
  bob = await s.signup(`bob-${uid}@test.local`);
  projectA = await s.createProject(alice, "A");
  projectB = await s.createProject(bob, "B");
});
after(() => s?.stop());

test("odd asset names return 404 and never crash the server", async () => {
  for (const name of ["..png", "...x", "%2e", "updates.db", "a".repeat(64) + ".png"]) {
    assert.equal((await s.api(`/api/assets/${name}`)).status, 404, name);
  }
  assert.ok(s.alive());
});

test("one customer's publish keeps another customer's uploaded files", async () => {
  const hash = await s.uploadAsset(alice, "alice image");
  assert.equal((await s.publish(bob, projectB, "bob bundle")).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await s.api(`/api/assets/${hash}.png`)).status, 200);

  const res = await s.publish(alice, projectA, "alice bundle", {
    assets: [{ hash, key: "image", fileExtension: ".png", contentType: "image/png" }],
  });
  assert.equal(res.status, 200);
  const manifest = await (await s.checkForUpdate(projectA.id)).text();
  assert.match(manifest, new RegExp(`/api/assets/${hash}\\.png`));
});

test("a release with missing assets is refused", async () => {
  const res = await s.publish(alice, projectA, "no assets", {
    assets: [{ hash: sha256("never uploaded"), key: "x", fileExtension: ".png", contentType: "image/png" }],
  });
  assert.equal(res.status, 409);
});

test("refused uploads leave no files behind", async () => {
  const count = s.uploads().length;
  const other = await generateECDSAKeyPair();
  assert.equal((await s.publish(alice, projectA, "forged", { signWith: other })).status, 401);
  assert.equal((await s.publish(alice, projectA, "mismatch", { bundleHash: sha256("else") })).status, 400);
  assert.equal((await s.publish(bob, projectA, "not a member")).status, 403);
  const form = new FormData();
  form.append("bundle", new Blob(["incomplete"]), "b");
  assert.equal((await s.api(`/api/projects/${projectA.id}/updates`, { method: "POST", token: alice, body: form })).status, 400);
  assert.equal(s.uploads().length, count);
});

test("a pinned release survives a push, and unpinning follows the latest", async () => {
  const project = await s.createProject(alice, "Pins");
  const opts = { token: alice, projectId: project.id };
  const v1 = (await (await s.publish(alice, project, "v1")).json()).updateId;
  await s.api("/api/channels/production", { ...opts, method: "PUT", body: { active_release_id: v1 } });

  const push = await (await s.publish(alice, project, "v2")).json();
  assert.equal(push.channelPinned, true);
  assert.match(await (await s.checkForUpdate(project.id)).text(), new RegExp(v1));
  const releases = await (await s.api("/api/releases", opts)).json();
  assert.deepEqual(releases.filter((r) => r.status === "Active").map((r) => r.id), [v1]);

  await s.api("/api/channels/production", { ...opts, method: "PUT", body: { active_release_id: "" } });
  assert.match(await (await s.checkForUpdate(project.id)).text(), new RegExp(push.updateId));
});

test("a rollback keeps a pin for another app version, and moves a pin for the same one", async () => {
  const erin = await s.signup("erin@test.local");
  const project = await s.createProject(erin, "Pins and rollbacks");
  const opts = { token: erin, projectId: project.id };
  const publish = async (content, runtimeVersion) =>
    (await (await s.publish(erin, project, content, { runtimeVersion })).json()).updateId;
  const rollback = (id) => s.api(`/api/releases/${id}/rollback`, { ...opts, method: "POST" });
  const served = async (runtime) =>
    (await (await s.checkForUpdate(project.id, { "expo-runtime-version": runtime })).text()).match(/"id":"([^"]+)"/)[1];

  const pinned = await publish("a1", "1.0.0");
  await publish("a2", "1.0.0");
  const old = await publish("b1", "2.0.0");
  const bad = await publish("b2", "2.0.0");
  await s.api("/api/channels/production", { ...opts, method: "PUT", body: { active_release_id: pinned } });

  assert.ok((await rollback(old)).ok);
  assert.equal(await served("1.0.0"), pinned);
  assert.notEqual(await served("2.0.0"), bad);
  const next = await publish("b3", "2.0.0");
  assert.equal(await served("2.0.0"), next); // 2.0.0 did not become pinned

  assert.ok((await rollback(pinned)).ok);
  const moved = await served("1.0.0");
  assert.notEqual(moved, pinned);
  await publish("a3", "1.0.0");
  assert.equal(await served("1.0.0"), moved); // still pinned, to the new release
});

test("rollout follows the device id, not the IP address", async () => {
  const project = await s.createProject(alice, "Rollout");
  await s.publish(alice, project, "r1");
  await s.api("/api/channels/production", { token: alice, projectId: project.id, method: "PUT", body: { rollout: 50 } });
  const statuses = new Set();
  for (let i = 0; i < 20; i++) {
    const ask = (ip) => s.checkForUpdate(project.id, { "eas-client-id": `device-${i}`, "x-forwarded-for": ip });
    const [wifi, mobile] = [await ask("203.0.113.1"), await ask("198.51.100.7")];
    assert.equal(wifi.status, mobile.status);
    statuses.add(wifi.status);
  }
  assert.deepEqual([...statuses].sort(), [200, 404]);
});

test("release details and analytics report recorded values", async () => {
  const project = await s.createProject(alice, "Numbers");
  const opts = { token: alice, projectId: project.id };
  const { updateId } = await (await s.publish(alice, project, "12345")).json();
  await s.checkForUpdate(project.id, { "eas-client-id": "one" });
  await s.checkForUpdate(project.id, { "eas-client-id": "one" });
  await s.checkForUpdate(project.id, { "eas-client-id": "two", "expo-runtime-version": "9.9.9" });

  const release = await (await s.api(`/api/releases/${updateId}`, opts)).json();
  assert.equal(release.sizeBytes, 5);
  assert.equal(release.bundleHash, sha256("12345"));
  assert.equal((await s.api("/api/releases/nope", opts)).status, 404);
  assert.equal((await s.api(`/api/releases/${updateId}`, { token: bob, projectId: projectB.id })).status, 404);

  assert.deepEqual(await (await s.api("/api/analytics", opts)).json(), {
    mauCount: 2, totalChecks: 3, servedChecks30d: 2, bypassedChecks30d: 1,
  });
  const overview = await (await s.api("/api/analytics/dashboard", opts)).json();
  assert.equal(overview.updateChecks, 3);
  assert.equal(overview.dailyChecks[0].count, 3);
  const devices = await (await s.api("/api/devices", opts)).json();
  assert.deepEqual([devices.platforms.ios, devices.servedChecks, devices.totalChecks], [3, 2, 3]);
});

test("rollback publishes a new release from the old bundle", async () => {
  const project = await s.createProject(alice, "Rollback");
  const opts = { token: alice, projectId: project.id };
  const v1 = (await (await s.publish(alice, project, "good")).json()).updateId;
  await s.publish(alice, project, "bad");
  const { id } = await (await s.api(`/api/releases/${v1}/rollback`, { ...opts, method: "POST" })).json();
  const manifest = await (await s.checkForUpdate(project.id)).text();
  assert.match(manifest, new RegExp(id));
  assert.match(manifest, new RegExp(sha256("good")));
});

test("a password-reset code cannot be used to sign in", async () => {
  const setup = await (await s.api("/api/auth/mfa/setup", { method: "POST", token: alice })).json();
  assert.equal((await s.api("/api/auth/mfa/verify", { method: "POST", token: alice, body: { code: totp(setup.secret) } })).status, 200);

  const login = (body) => s.api("/api/auth/login", { method: "POST", body: { email: aliceEmail, ...body } });
  assert.equal((await login({ password: "Password-123" })).status, 403);

  await s.api("/api/auth/forgot-password", { method: "POST", body: { email: aliceEmail } });
  const code = s.lastCode(aliceEmail);
  assert.equal((await s.api("/api/auth/verify-otp", { method: "POST", body: { email: aliceEmail, code } })).status, 400);

  const reset = await s.api("/api/auth/reset-password", { method: "POST", body: { email: aliceEmail, code, newPassword: "New-password-1" } });
  assert.equal(reset.status, 200);
  assert.equal((await login({ password: "New-password-1" })).status, 403);
  const ok = await login({ password: "New-password-1", recoveryCode: setup.recoveryCodes[0] });
  assert.equal(ok.status, 200);
  alice = (await ok.json()).token;
  assert.equal((await login({ password: "New-password-1", recoveryCode: setup.recoveryCodes[0] })).status, 401);
});

test("the admin password is never logged", () => {
  assert.doesNotMatch(s.output(), /test-only-admin-password/);
});

test("production refuses to start when Postgres is unreachable", { skip: Boolean(process.env.TEST_DATABASE_URL) }, async () => {
  await assert.rejects(
    startServer({ env: { NODE_ENV: "production", DATABASE_URL: "postgres://x:x@127.0.0.1:1/x" } }),
    /Refusing to start on local SQLite/
  );
});

test("the Pro trial works once per project", async () => {
  const frank = await s.signup(`frank-${uid}@test.local`);
  const project = await s.createProject(frank, "Trial");
  const opts = { token: frank, projectId: project.id };
  const status = async () => (await s.api("/api/billing/status", opts)).json();
  const start = async () => (await s.api("/api/billing/upgrade", { ...opts, method: "POST" })).status;

  const free = await status();
  assert.deepEqual([free.plan, free.mauLimit, free.trialUsed], ["free", 10000, false]);
  assert.equal(await start(), 200);
  const { trialEndsAt } = await status();
  assert.equal(await start(), 409);
  assert.equal((await status()).trialEndsAt, trialEndsAt);

  await s.query("UPDATE projects SET trial_ends_at = ? WHERE id = ?", ["2020-01-01T00:00:00.000Z", project.id]);
  assert.equal((await status()).plan, "free");
  assert.equal(await start(), 409);
  const after = await status();
  assert.deepEqual([after.plan, after.mauLimit, after.trialUsed], ["free", 10000, true]);
});

const NEEDED = "a".repeat(64);
const UNUSED = "b".repeat(64);
/** A data folder with one SQLite release, the file it needs, and an unused file. */
function twoOldFiles(dir) {
  const db = new Database(path.join(dir, "updates.db"));
  db.exec("CREATE TABLE updates (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'default-project', created_at TEXT NOT NULL, runtime_version TEXT NOT NULL, channel TEXT NOT NULL, bundle_hash TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'all', metadata TEXT)");
  db.prepare("INSERT INTO updates VALUES ('r', 'p', '2026-01-01', '1.0', 'production', ?, 'all', '{}')").run(NEEDED);
  db.close();
  fs.mkdirSync(path.join(dir, "uploads"));
  const old = new Date(Date.now() - 2 * 864e5);
  for (const name of [NEEDED, UNUSED]) {
    fs.writeFileSync(path.join(dir, "uploads", name), "old");
    fs.utimesSync(path.join(dir, "uploads", name), old, old);
  }
}

test("cleanup keeps files that a release in the SQLite file needs, also on Postgres", async () => {
  const server = await startServer({ prepare: twoOldFiles });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(server.uploads(), [NEEDED]);
  } finally {
    await server.stop();
  }
});

test("on the SQLite fallback nothing is cleaned up", { skip: Boolean(process.env.TEST_DATABASE_URL) }, async () => {
  const env = { NODE_ENV: "production", ALLOW_SQLITE_FALLBACK: "1", DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" };
  const server = await startServer({ prepare: twoOldFiles, env });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(server.uploads().length, 2);
  } finally {
    await server.stop();
  }
});

test("an existing database upgrades: history kept, invented rows skipped, old IPs removed", { skip: Boolean(process.env.TEST_DATABASE_URL) }, async () => {
  let db;
  const old = new Date(Date.now() - 60 * 864e5).toISOString();
  const server = await startServer({
    prepare(dir) {
      db = path.join(dir, "updates.db");
      const d = new Database(db);
      d.exec(`CREATE TABLE sync_logs (id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT NOT NULL, runtime_version TEXT NOT NULL, channel TEXT NOT NULL, platform TEXT NOT NULL, ip TEXT, status TEXT, update_id TEXT);
        CREATE TABLE otps (id TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);`);
      const add = d.prepare("INSERT INTO sync_logs VALUES (?,?,?,'1.0','production','ios','1.2.3.4',?,?)");
      add.run("real", "p1", old, "Success", "u1");
      add.run("blocked", "p1", old, "Bypassed (No Release Available)", null);
      add.run("invented", "default-project", old, "Success", null);
      d.close();
      const uploads = path.join(dir, "uploads");
      fs.mkdirSync(uploads);
      const file = path.join(uploads, "f".repeat(64));
      fs.writeFileSync(file, "old bundle");
      fs.utimesSync(file, new Date(old), new Date(old));
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const d = new Database(db, { readonly: true });
    assert.deepEqual(d.prepare("SELECT project_id, status, count FROM sync_daily ORDER BY status").all(), [
      { project_id: "p1", status: "Bypassed", count: 1 },
      { project_id: "p1", status: "Success", count: 1 },
    ]);
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sync_logs").get().n, 0);
    d.close();
    assert.equal(server.uploads().length, 1, "files are kept while the releases table is empty");
  } finally {
    await server.stop();
  }
});
