import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import pg from "pg";
import { generateECDSAKeyPair, signPayload } from "@renbostudios/edge-ota-core";

const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));

export const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

async function freePort() {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Starts the built server on a throwaway data folder, with a local stand-in for the mail API. */
export async function startServer({ prepare, env = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-ota-test-"));
  prepare?.(dataDir);

  const mails = [];
  const mail = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      mails.push(JSON.parse(body));
      res.end("{}");
    });
  });
  mail.listen(0, "127.0.0.1");
  await new Promise((resolve) => mail.once("listening", resolve));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: process.env.TEST_DATABASE_URL || "",
      DATA_DIR: dataDir,
      PORT: String(port),
      ADMIN_EMAIL: "admin@test.local",
      ADMIN_PASSWORD: "test-only-admin-password",
      CONDUIT_API_KEY: "test",
      CONDUIT_API_BASE: `http://127.0.0.1:${mail.address().port}`,
      ...env,
    },
  });
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    mail.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  let health;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 150) {
      await stop();
      throw new Error(`server did not start:\n${output}`);
    }
    health = await fetch(`${base}/health`).then((r) => (r.ok ? r.json() : null), () => null);
    if (health) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Without this, a wrong TEST_DATABASE_URL would silently test SQLite instead.
  if (process.env.TEST_DATABASE_URL && health.database !== "postgres") {
    await stop();
    throw new Error(`server did not use TEST_DATABASE_URL:\n${output}`);
  }

  const api = (route, { method = "GET", token, projectId, body, headers = {} } = {}) =>
    fetch(base + route, {
      method,
      headers: {
        ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(projectId ? { "x-project-id": projectId } : {}),
        ...headers,
      },
      body: body instanceof FormData ? body : body && JSON.stringify(body),
    });

  const lastCode = (to) => {
    const message = mails.findLast((m) => m.to === to && /\b\d{6}\b/.test(textOf(m)));
    return textOf(message).match(/\b\d{6}\b/)[0];
  };

  async function signup(email, password = "Password-123") {
    await api("/api/auth/signup", { method: "POST", body: { email, password } });
    const res = await api("/api/auth/verify-otp", { method: "POST", body: { email, code: lastCode(email) } });
    return (await res.json()).token;
  }

  async function createProject(token, name = "App") {
    const keys = await generateECDSAKeyPair();
    const res = await api("/api/projects", { method: "POST", token, body: { name, publicKey: keys.publicKey } });
    return { ...(await res.json()), keys };
  }

  async function publish(token, project, content, { signWith = project.keys, ...payload } = {}) {
    const text = JSON.stringify({
      channel: "production", runtimeVersion: "1.0.0", platform: "all",
      bundleHash: sha256(content), timestamp: Date.now(), ...payload,
    });
    const form = new FormData();
    form.append("bundle", new Blob([content]), "bundle.hbc");
    form.append("payload", text);
    form.append("signature", await signPayload(text, signWith.privateKey));
    return api(`/api/projects/${project.id}/updates`, { method: "POST", token, body: form });
  }

  const uploadAsset = async (token, content) => {
    const form = new FormData();
    form.append("assets", new Blob([content]), "image.png");
    return (await (await api("/api/assets/upload", { method: "POST", token, body: form })).json()).hashes[0];
  };

  const checkForUpdate = (projectId, headers = {}) =>
    api(`/api/projects/${projectId}/updates`, {
      headers: { "expo-platform": "ios", "expo-runtime-version": "1.0.0", "expo-protocol-version": "1", ...headers },
    });

  /** Runs one statement directly on the server's database. */
  async function query(sql, params) {
    if (process.env.TEST_DATABASE_URL) {
      const client = new pg.Client(process.env.TEST_DATABASE_URL);
      await client.connect();
      let i = 1;
      await client.query(sql.replace(/\?/g, () => `$${i++}`), params);
      return client.end();
    }
    const db = new Database(path.join(dataDir, "updates.db"));
    db.prepare(sql).run(...params);
    db.close();
  }

  return {
    query, base, api, signup, createProject, publish, uploadAsset, checkForUpdate, lastCode, stop, dataDir,
    uploads: () => fs.readdirSync(path.join(dataDir, "uploads")),
    output: () => output,
    alive: () => child.exitCode === null,
  };
}

const textOf = (mail) =>
  `${mail.subject} ${mail.message}`.replace(/<style[\s\S]*?<\/style>/g, "").replace(/#[0-9a-f]{6}\b/gi, "");

export function totp(secret) {
  let bits = "";
  for (const c of secret) bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const mac = crypto.createHmac("sha1", key).update(step).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}
