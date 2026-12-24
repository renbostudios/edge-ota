// Runs the built CLI against the real server (build apps/server-node first).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startServer, sha256, totp } from "../../server-node/test/helpers.mjs";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let server, base, home, app, token, project;

const configDir = () => path.join(home, ".config", "edge-ota");
const keyFile = () => path.join(configDir(), "keys", `${project.id}.key`);

/** `answers` maps a prompt to what the user types when it appears. */
function cli(args, { answers = {}, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: app,
      env: { PATH: process.env.PATH, HOME: home, EDGE_OTA_UPDATING: "true", ...env },
    });
    let output = "";
    const pending = Object.entries(answers);
    const onData = (chunk) => {
      output += chunk;
      if (pending.length && output.includes(pending[0][0])) child.stdin.write(pending.shift()[1] + "\n");
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => child.kill(), 15000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

function saveLogin(serverUrl) {
  fs.mkdirSync(path.join(configDir(), "keys"), { recursive: true });
  fs.writeFileSync(path.join(configDir(), "config.json"), JSON.stringify({ token, email: "dev@test.local", serverUrl }));
}

function writeApp(serverUrl) {
  fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({
    expo: { name: "App", runtimeVersion: "1.0.0", updates: { url: `${serverUrl}/api/projects/${project.id}/updates` } },
  }));
}

before(async () => {
  server = await startServer();
  base = server.base;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "edge-ota-cli-home-"));
  app = fs.mkdtempSync(path.join(os.tmpdir(), "edge-ota-cli-app-"));
  token = await server.signup("dev@test.local");
  project = await server.createProject(token);
  saveLogin(base);
  fs.writeFileSync(keyFile(), project.keys.privateKey);
  writeApp(base);

  const js = path.join(app, "dist", "_expo", "static", "js", "ios");
  fs.mkdirSync(js, { recursive: true });
  fs.writeFileSync(path.join(js, "entry-abc.hbc"), "bundle");
  fs.mkdirSync(path.join(app, "dist", "assets"));
  for (let i = 0; i < 230; i++) fs.writeFileSync(path.join(app, "dist", "assets", `image-${i}.png`), `image ${i}`);
});

after(async () => {
  await server.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(app, { recursive: true, force: true });
});

test("push uploads every asset, in batches, and the release serves them", async () => {
  const { code, output } = await cli(["push", "--skip-export", "-p", "ios"]);
  assert.equal(code, 0, output);
  const manifest = await (await server.checkForUpdate(project.id, { accept: "application/json" })).text();
  assert.equal(manifest.match(/\/api\/assets\/[0-9a-f]{64}\.png/g).length, 230);
  assert.ok(server.uploads().some((f) => f.startsWith(sha256("image 229"))));
});

test("status lists the release", async () => {
  const { code, output } = await cli(["status"]);
  assert.equal(code, 0, output);
  assert.match(output, /production.*1\.0\.0.*ios/);
});

test("the saved login is never sent to another server", async () => {
  let received = 0;
  const { createServer } = await import("node:http");
  const other = createServer((req, res) => { received++; res.end("{}"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => other.once("listening", resolve));
  writeApp(`http://127.0.0.1:${other.address().port}`);
  try {
    for (const args of [["push", "--skip-export"], ["status"]]) {
      const { code, output } = await cli(args);
      assert.equal(code, 1);
      assert.match(output, /different server/);
    }
    assert.equal(received, 0);
  } finally {
    writeApp(base);
    other.close();
  }
});

test("a wrong key is reported as a key problem, not an expired login", async () => {
  const { generateECDSAKeyPair } = await import("@renbostudios/edge-ota-core");
  fs.writeFileSync(keyFile(), (await generateECDSAKeyPair()).privateKey);
  const { code, output } = await cli(["push", "--skip-export", "-p", "ios"]);
  assert.equal(code, 1);
  assert.match(output, /Signature rejected/);
});

const publicKey = async () =>
  (await (await server.api("/api/projects", { token })).json()).find((p) => p.id === project.id).public_key;

test("init keeps a project's key unless told to replace it, and backs up the old one", async () => {
  // The previous test left a key here that the project does not trust.
  const original = await publicKey();
  const pick = { answers: { "Select a project": "1" } };
  const refused = await cli(["init"], pick);
  assert.equal(refused.code, 1, refused.output);
  assert.equal(await publicKey(), original);

  fs.writeFileSync(keyFile(), project.keys.privateKey);
  const kept = await cli(["init"], pick);
  assert.equal(kept.code, 0, kept.output);
  assert.equal(await publicKey(), original);
  assert.equal(fs.readFileSync(keyFile(), "utf8"), project.keys.privateKey);

  const rotated = await cli(["init", "--rotate-key"], pick);
  assert.equal(rotated.code, 0, rotated.output);
  assert.notEqual(await publicKey(), original);
  const backup = fs.readdirSync(path.dirname(keyFile())).find((f) => f.endsWith(".bak"));
  assert.equal(fs.readFileSync(path.join(path.dirname(keyFile()), backup), "utf8"), project.keys.privateKey);
});

test("login asks for an authenticator code when the account has MFA", async () => {
  const setup = await (await server.api("/api/auth/mfa/setup", { method: "POST", token, body: { password: "Password-123" } })).json();
  const enabled = await server.api("/api/auth/mfa/verify", { method: "POST", token, body: { code: totp(setup.secret) } });
  assert.equal(enabled.status, 200);

  const answer = (code) => ({ answers: { "email:": "dev@test.local", "password:": "Password-123", "recovery code:": code } });
  const wrong = await cli(["login", "-s", base], answer("000000"));
  assert.equal(wrong.code, 1);
  assert.match(wrong.output, /Invalid authenticator/);
  const right = await cli(["login", "-s", base], answer(setup.recoveryCodes[0]));
  assert.equal(right.code, 0, right.output);
  assert.match(right.output, /Logged in as/);
});
