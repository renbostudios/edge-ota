import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { generateECDSAKeyPair, signPayload } from "@renbostudios/edge-ota-core";
import worker from "../src/index.ts";

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const keys = await generateECDSAKeyPair();
const TOKEN = "test-upload-token";

/** D1 is SQLite, so the real schema runs here; R2 is a Map. */
function createEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const files = new Map();
  return {
    db, files, PUBLIC_KEY: keys.publicKey, PRIVATE_KEY: keys.privateKey, UPLOAD_TOKEN: TOKEN,
    DB: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => db.prepare(sql).get(...args) ?? null,
          run: async () => db.prepare(sql).run(...args),
        }),
      }),
    },
    BUCKET: {
      head: async (key) => files.get(key) ?? null,
      put: async (key, body, options) => void files.set(key, { body, options }),
      get: async (key) => {
        const file = files.get(key);
        return file && {
          body: file.body, httpEtag: '"etag"',
          writeHttpMetadata: (headers) => headers.set("content-type", file.options.httpMetadata.contentType),
        };
      },
    },
  };
}

const call = (env, route, options) => worker.fetch(new Request(`https://ota.test${route}`, options), env);
const auth = { authorization: `Bearer ${TOKEN}` };

async function publish(env, content, { headers = auth, ...payload } = {}) {
  const text = JSON.stringify({
    channel: "production", runtimeVersion: "1.0.0", platform: "all",
    bundleHash: sha256(content), timestamp: Date.now(), ...payload,
  });
  const form = new FormData();
  form.append("bundle", new Blob([content]), "bundle.hbc");
  form.append("payload", text);
  form.append("signature", await signPayload(text, keys.privateKey));
  await new Promise((resolve) => setTimeout(resolve, 2)); // distinct created_at
  return call(env, "/api/projects/my-app/updates", { method: "POST", headers, body: form });
}

const check = (env, headers = {}) =>
  call(env, "/api/projects/my-app/updates", {
    headers: { "expo-platform": "ios", "expo-runtime-version": "1.0.0", ...headers },
  });

test("the CLI's upload flow publishes a release with its assets", async () => {
  const env = createEnv();
  const image = "png bytes";
  const form = new FormData();
  form.append("assets", new Blob([image], { type: "image/png" }), "logo.png");
  const uploaded = await call(env, "/api/assets/upload", { method: "POST", headers: auth, body: form });
  assert.deepEqual((await uploaded.json()).hashes, [sha256(image)]);

  const res = await publish(env, "bundle", {
    runtimeVersion: "1.0.0,1.1.0",
    assets: [{ hash: sha256(image), key: "logo", fileExtension: ".png", contentType: "image/png" }],
    extra: { expoClient: { name: "My App" } },
  });
  assert.equal(res.status, 200);

  for (const runtime of ["1.0.0", "1.1.0"]) {
    const manifest = await (await check(env, { "expo-runtime-version": runtime })).json();
    assert.equal(manifest.runtimeVersion, runtime);
    assert.equal(manifest.extra.expoClient.name, "My App");
    const asset = await call(env, new URL(manifest.assets[0].url).pathname);
    assert.equal(asset.headers.get("content-type"), "image/png");
    assert.equal(await asset.text(), image);
  }
});

test("uploads need the token, and are off when no token is configured", async () => {
  const env = createEnv();
  assert.equal((await publish(env, "x", { headers: {} })).status, 401);
  assert.equal((await publish({ ...env, UPLOAD_TOKEN: undefined }, "x")).status, 503);
  assert.equal((await call(env, "/api/assets/upload", { method: "POST" })).status, 401);
  assert.equal(env.files.size, 0);
});

test("a release with missing assets is refused", async () => {
  const env = createEnv();
  assert.equal((await publish(env, "x", { assets: [{ hash: sha256("never uploaded") }] })).status, 409);
  assert.equal((await check(env)).status, 204);
});

test("a pin survives a push; without a pin the newest release is served", async () => {
  const env = createEnv();
  const first = await (await publish(env, "one")).json();
  const second = await (await publish(env, "two")).json();
  assert.equal((await (await check(env)).json()).id, second.updateId);

  env.db.prepare("UPDATE channels SET pinned = 1, active_release_id = ? WHERE id = 'production'").run(first.updateId);
  await publish(env, "three");
  assert.equal((await (await check(env)).json()).id, first.updateId);
});

test("rollout follows the device, not its IP address", async () => {
  const env = createEnv();
  await publish(env, "one");
  env.db.exec("UPDATE channels SET rollout = 50 WHERE id = 'production'");
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const id = `device-${i}`;
    const results = await Promise.all(["1.1.1.1", "2.2.2.2", "3.3.3.3"].map(
      async (ip) => (await check(env, { "eas-client-id": id, "cf-connecting-ip": ip })).status
    ));
    assert.equal(new Set(results).size, 1);
    seen.add(results[0]);
  }
  assert.deepEqual([...seen].sort(), [200, 204]);
});
