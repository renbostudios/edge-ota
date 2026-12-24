import express from "express";
import multer from "multer";
import Database from "better-sqlite3";
import pg from "pg";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { generateExpoManifest, createExpoHeaders, verifyPayload } from "@renbostudios/edge-ota-core";
import {
  sendOtpEmail,
  sendPasswordResetOtpEmail,
  sendPasswordChangedEmail,
  sendWelcomeEmail,
  sendInviteEmail,
  sendInviteAcceptedEmail,
  sendMemberRemovedEmail,
  sendProTrialActivatedEmail,
  sendProTrialExpiredEmail,
  sendApiKeyAlertEmail,
  sendPublicKeyUpdatedEmail,
  sendProductionDeployEmail,
  sendFatalCrashAlertEmail,
} from "./emails.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Set DATA_DIR to keep the database and files elsewhere. Our own deployment mounts the default paths.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, ".."));
const SQLITE_PATH = path.join(DATA_DIR, "updates.db");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Database Connection & Engine Setup
const DATABASE_URL = process.env.DATABASE_URL || "";
const isPostgres = DATABASE_URL.startsWith("postgres://") || DATABASE_URL.startsWith("postgresql://");

let pgPool: pg.Pool | null = null;
let sqliteDb: Database.Database | null = null;
let usePostgres = isPostgres;

if (isPostgres) {
  const host = new URL(DATABASE_URL).host;
  console.log(`[Database] Connecting to Postgres host: ${host} (Treating as PRODUCTION/LIVE)`);
  const pool = new pg.Pool({
    connectionString: DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl: DATABASE_URL.includes("sslmode=require") ? { rejectUnauthorized: false } : false
  });

  // An idle connection dropped by the database emits "error" on the pool.
  // Without a listener Node treats it as fatal and kills the process.
  pool.on("error", (err) => console.error(`[Database] Idle Postgres connection error: ${err.message}`));

  let connectError: any = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const client = await pool.connect();
      client.release();
      connectError = null;
      break;
    } catch (err: any) {
      connectError = err;
      console.warn(`[Database] Postgres connection attempt ${attempt}/5 failed: ${err.message}`);
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }

  if (!connectError) {
    pgPool = pool;
  } else if (process.env.NODE_ENV === "production" && process.env.ALLOW_SQLITE_FALLBACK !== "1") {
    // Silently serving a different, mostly empty database looks like data loss
    // to customers. Exit instead; the container restarts and tries again.
    console.error("[Database] Postgres is configured but unreachable. Refusing to start on local SQLite.");
    process.exit(1);
  } else {
    console.warn(`[Database] Falling back to local SQLite database (updates.db)`);
    await pool.end().catch(() => {});
    sqliteDb = new Database(SQLITE_PATH);
    usePostgres = false;
  }
} else {
  console.log(`[Database] Connecting to local SQLite database (updates.db)`);
  sqliteDb = new Database(SQLITE_PATH);
}

async function queryOne(sql: string, params: any[] = []): Promise<any> {
  if (usePostgres) {
    let index = 1;
    const pgSql = sql.replace(/\?/g, () => `$${index++}`);
    const res = await pgPool!.query(pgSql, params);
    return res.rows[0];
  } else {
    return sqliteDb!.prepare(sql).get(...params);
  }
}

async function queryAll(sql: string, params: any[] = []): Promise<any[]> {
  if (usePostgres) {
    let index = 1;
    const pgSql = sql.replace(/\?/g, () => `$${index++}`);
    const res = await pgPool!.query(pgSql, params);
    return res.rows;
  } else {
    return sqliteDb!.prepare(sql).all(...params) as any[];
  }
}

async function runCommand(sql: string, params: any[] = []): Promise<void> {
  if (usePostgres) {
    let index = 1;
    const pgSql = sql.replace(/\?/g, () => `$${index++}`);
    await pgPool!.query(pgSql, params);
  } else {
    sqliteDb!.prepare(sql).run(...params);
  }
}

async function execBatch(sql: string): Promise<void> {
  if (usePostgres) {
    const statements = sql.split(';').map(s => s.trim()).filter(s => s.length > 0);
    for (const stmt of statements) {
      try {
        await pgPool!.query(stmt);
      } catch (err: any) {
        console.warn(`[Database] Statement failed (non-fatal): ${err.message}`);
      }
    }
  } else {
    sqliteDb!.exec(sql);
  }
}

// Create Schema Tables
await execBatch(`
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    public_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    plan TEXT DEFAULT 'free',
    trial_ends_at TEXT
  );

  CREATE TABLE IF NOT EXISTS updates (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    created_at TEXT NOT NULL,
    runtime_version TEXT NOT NULL,
    channel TEXT NOT NULL,
    bundle_hash TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'all',
    metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_updates_runtime_channel ON updates (project_id, runtime_version, channel, created_at DESC);

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    created_at TEXT NOT NULL,
    runtime_version TEXT NOT NULL,
    channel TEXT NOT NULL,
    platform TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channels (
    id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'default-project',
    env TEXT NOT NULL,
    status TEXT NOT NULL,
    rollout INTEGER NOT NULL DEFAULT 100,
    runtime TEXT NOT NULL DEFAULT '',
    active_release_id TEXT,
    target_platform TEXT NOT NULL DEFAULT 'all',
    created_at TEXT NOT NULL,
    PRIMARY KEY (id, project_id)
  );

  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    label TEXT NOT NULL,
    prefix TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// Safe migrations to add columns to sync_logs and updates/channels
try {
  await runCommand("ALTER TABLE sync_logs ADD COLUMN ip TEXT");
} catch (e) {
  // Ignored if column already exists
}
try {
  await runCommand("ALTER TABLE sync_logs ADD COLUMN status TEXT");
} catch (e) {
  // Ignored if column already exists
}
try {
  await runCommand("ALTER TABLE sync_logs ADD COLUMN update_id TEXT");
} catch (e) {
  // Ignored if column already exists
}
try {
  await runCommand("ALTER TABLE updates ADD COLUMN project_id TEXT");
} catch (e) {}
try {
  await runCommand("ALTER TABLE updates ADD COLUMN platform TEXT DEFAULT 'all'");
} catch (e) {}
try {
  await runCommand("ALTER TABLE channels ADD COLUMN project_id TEXT DEFAULT 'default-project'");
} catch (e) {}
try {
  await runCommand("ALTER TABLE sync_logs ADD COLUMN project_id TEXT");
} catch (e) {}

// OTP email verification migrations
try {
  await runCommand("ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0");
} catch (e) {}
try {
  await runCommand("ALTER TABLE users ADD COLUMN mfa_enabled INTEGER DEFAULT 0");
} catch (e) {}
try {
  await runCommand("ALTER TABLE users ADD COLUMN mfa_secret TEXT");
} catch (e) {}
try {
  await runCommand("ALTER TABLE users ADD COLUMN mfa_recovery_codes TEXT");
} catch (e) {}
try {
  await runCommand("ALTER TABLE users ADD COLUMN mfa_last_used_step INTEGER");
} catch (e) {}

try {
  await runCommand("ALTER TABLE sync_logs ADD COLUMN client_id TEXT");
} catch (e) {}
try {
  await runCommand("ALTER TABLE channels ADD COLUMN pinned INTEGER DEFAULT 0");
} catch (e) {}

await execBatch(`
  CREATE TABLE IF NOT EXISTS sync_daily (
    project_id TEXT NOT NULL,
    day TEXT NOT NULL,
    channel TEXT NOT NULL,
    runtime_version TEXT NOT NULL,
    platform TEXT NOT NULL,
    status TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, day, channel, runtime_version, platform, status)
  );

  CREATE TABLE IF NOT EXISTS otps (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'verify',
    code TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS team_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'developer',
    status TEXT NOT NULL DEFAULT 'pending',
    invite_token TEXT,
    invited_at TEXT NOT NULL,
    accepted_at TEXT
  );
`);

try {
  await runCommand("ALTER TABLE otps ADD COLUMN purpose TEXT DEFAULT 'verify'");
} catch (e) {}

// Safe migration to upgrade SQLite channels table to composite primary key (id, project_id)
if (!usePostgres) {
  try {
    const tableInfo = await queryAll("PRAGMA table_info(channels)");
    const pkColumns = tableInfo.filter(c => c.pk > 0);
    if (pkColumns.length === 1 && pkColumns[0].name === "id") {
      console.log("[Migration] Upgrading SQLite 'channels' table to composite primary key (id, project_id)...");
      await runCommand("ALTER TABLE channels RENAME TO channels_old");
      await runCommand(`
        CREATE TABLE channels (
          id TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT 'default-project',
          env TEXT NOT NULL,
          status TEXT NOT NULL,
          rollout INTEGER NOT NULL DEFAULT 100,
          runtime TEXT NOT NULL DEFAULT '',
          active_release_id TEXT,
          target_platform TEXT NOT NULL DEFAULT 'all',
          created_at TEXT NOT NULL,
          PRIMARY KEY (id, project_id)
        )
      `);
      await runCommand(`
        INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at)
        SELECT id, COALESCE(project_id, 'default-project'), env, status, rollout, runtime, active_release_id, target_platform, created_at
        FROM channels_old
      `);
      await runCommand("DROP TABLE channels_old");
      console.log("[Migration] Upgrading SQLite 'channels' table completed successfully.");
    }
  } catch (err) {
    console.error("[Migration] SQLite channels table composite PK migration failed:", err);
  }
} else {
  try {
    const pkRes = await queryAll(`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      WHERE tc.table_name = 'channels' AND tc.constraint_type = 'PRIMARY KEY'
    `);
    const pkCols = pkRes.map((r: any) => r.column_name);
    if (pkCols.length === 1 && pkCols[0] === 'id') {
      console.log("[Migration] Upgrading Postgres 'channels' table to composite primary key (id, project_id)...");
      await runCommand("ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_pkey");
      await runCommand("ALTER TABLE channels ADD PRIMARY KEY (id, project_id)");
    }
  } catch (err) {
    console.warn("[Migration] Postgres channels composite PK check:", err);
  }
}

// Add performance indexes
try {
  await execBatch(`
    CREATE INDEX IF NOT EXISTS idx_sync_logs_project_created ON sync_logs (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sync_logs_created ON sync_logs (created_at);
    CREATE INDEX IF NOT EXISTS idx_api_keys_secret_hash ON api_keys (secret_hash);
    CREATE INDEX IF NOT EXISTS idx_team_members_project_email ON team_members (project_id, email);
    CREATE INDEX IF NOT EXISTS idx_updates_proj_chan_plat ON updates (project_id, channel, platform, created_at DESC);
  `);
} catch (e: any) {
  console.warn("[Database] Index creation warning:", e.message);
}

// Add plan and trial_ends_at columns to projects table if they do not exist
try {
  await runCommand("ALTER TABLE projects ADD COLUMN plan TEXT DEFAULT 'free'");
} catch (_) {}
try {
  await runCommand("ALTER TABLE projects ADD COLUMN trial_ends_at TEXT");
} catch (_) {}

// Secure password hashing using scrypt with random salt
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  // Handle legacy unsalted SHA-256 hashes
  if (stored.length === 64 && !stored.includes(":")) {
    const computed = crypto.createHash("sha256").update(password).digest("hex");
    const storedBuf = Buffer.from(stored, "hex");
    const computedBuf = Buffer.from(computed, "hex");
    if (storedBuf.length !== computedBuf.length) return false;
    return crypto.timingSafeEqual(storedBuf, computedBuf);
  }
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const computed = crypto.scryptSync(password, salt, 64).toString("hex");
  const storedBuf = Buffer.from(hash, "hex");
  const computedBuf = Buffer.from(computed, "hex");
  if (storedBuf.length !== computedBuf.length) return false;
  return crypto.timingSafeEqual(storedBuf, computedBuf);
}

// OTP Generation & Conduit Email Functions
function generateOtp(): string {
  return crypto.randomInt(100000, 999999).toString();
}

// A code only works for the flow it was issued for. Otherwise a password-reset
// code could be redeemed at /verify-otp for a session, skipping the password
// and the authenticator.
type OtpPurpose = "verify" | "reset";

async function storeOtp(email: string, code: string, purpose: OtpPurpose): Promise<void> {
  await runCommand("DELETE FROM otps WHERE email = ? AND purpose = ?", [email, purpose]);
  const otpId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString(); // 10 minutes
  await runCommand(
    "INSERT INTO otps (id, email, purpose, code, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [otpId, email, purpose, hashPassword(code), expiresAt, now.toISOString()]
  );
}

async function verifyOtp(email: string, code: string, purpose: OtpPurpose): Promise<boolean> {
  const otp = await queryOne("SELECT * FROM otps WHERE email = ? AND purpose = ?", [email, purpose]);
  if (!otp) return false;
  const expiresAt = new Date(otp.expires_at).getTime();
  if (Date.now() > expiresAt) {
    await runCommand("DELETE FROM otps WHERE id = ?", [otp.id]);
    return false;
  }
  if (!verifyPassword(code, String(otp.code))) return false;

  // One-time use: burn the code after a successful verification.
  await runCommand("DELETE FROM otps WHERE id = ?", [otp.id]);
  return true;
}

async function getProjectRecipients(projectId: string): Promise<{ ownerEmail: string; projectName: string; teamCc: string[] }> {
  try {
    const project = await queryOne("SELECT name, user_id FROM projects WHERE id = ?", [projectId]);
    const owner = project?.user_id ? await queryOne("SELECT email FROM users WHERE id = ?", [project.user_id]) : null;
    const members = await queryAll(
      "SELECT email FROM team_members WHERE project_id = ? AND status = 'accepted'",
      [projectId]
    );
    const ownerEmail = owner?.email || "";
    const teamCc = members.map((m: any) => m.email).filter((e: string) => e && e !== ownerEmail);
    return {
      ownerEmail,
      projectName: project?.name || "Default Project",
      teamCc,
    };
  } catch {
    return { ownerEmail: "", projectName: "Default Project", teamCc: [] };
  }
}

// Simple in-memory rate limiter
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, maxAttempts: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateLimitStore.get(key);
  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxAttempts) return false;
  entry.count++;
  return true;
}

/** Coarse network bucket so rotating addresses inside one allocation is capped. */
function getRateLimitSubnet(ip: string): string {
  const normalized = ip.replace(/^::ffff:/, '');
  if (normalized.includes(':')) {
    return normalized.split(':').slice(0, 4).join(':') + '::/64';
  }
  const parts = normalized.split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  return normalized;
}

// Periodic cleanup to prevent unbounded memory growth
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore) {
    if (now > entry.resetAt) rateLimitStore.delete(key);
  }
  for (const [key, entry] of uploadedBytes) {
    if (now > entry.resetAt) uploadedBytes.delete(key);
  }
}, 60_000);

function isValidEmail(email: string): boolean {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

// Seed admin user — always mark as verified so admin can log in
const adminEmail = process.env.ADMIN_EMAIL || "admin@edge-ota.local";
const adminPassword = process.env.ADMIN_PASSWORD;
if (!adminPassword || adminPassword.length < 16) {
  console.error(
    "[Security] ADMIN_PASSWORD must be set to at least 16 characters. " +
      "Refusing to start with a default or weak admin password."
  );
  process.exit(1);
}
const adminPasswordHash = hashPassword(adminPassword);

let adminUserId = crypto.randomUUID();
const existingUser = await queryOne("SELECT * FROM users WHERE email = ?", [adminEmail]);
if (!existingUser) {
  await runCommand("INSERT INTO users (id, email, password_hash, email_verified) VALUES (?, ?, ?, 1)", [adminUserId, adminEmail, adminPasswordHash]);
  console.log(`[Seed] Created admin user: ${adminEmail}`);
} else {
  adminUserId = existingUser.id;
  await runCommand("UPDATE users SET password_hash = ?, email_verified = 1 WHERE email = ?", [adminPasswordHash, adminEmail]);
  // Invalidate all existing sessions for the admin user to prevent stale token abuse
  await runCommand("DELETE FROM sessions WHERE user_id = ?", [adminUserId]);
}

// Seed default project if empty
const defaultProjectId = "default-project";
const existingDefaultProject = await queryOne("SELECT id FROM projects WHERE id = ?", [defaultProjectId]);
const PUBLIC_KEY = process.env.PUBLIC_KEY || "";
if (!existingDefaultProject) {
  await runCommand(
    "INSERT INTO projects (id, user_id, name, public_key, created_at) VALUES (?, ?, ?, ?, ?)",
    [defaultProjectId, adminUserId, "Default Project", PUBLIC_KEY, new Date().toISOString()]
  );
  console.log(`[Seed] Created default project: ${defaultProjectId}`);
}

// Migrate existing null/empty project_ids to default-project
await runCommand("UPDATE updates SET project_id = ? WHERE project_id IS NULL OR project_id = ''", [defaultProjectId]);
await runCommand("UPDATE channels SET project_id = ? WHERE project_id IS NULL OR project_id = ''", [defaultProjectId]);
await runCommand("UPDATE sync_logs SET project_id = ? WHERE project_id IS NULL OR project_id = ''", [defaultProjectId]);

// Seed default channels if empty
const channelsCountRow = await queryOne("SELECT COUNT(*) as count FROM channels");
const channelsCount = channelsCountRow ? parseInt(channelsCountRow.count) : 0;
if (channelsCount === 0) {
  console.log("[Seed] Seeding default channels...");
  const now = new Date().toISOString();
  await runCommand(
    "INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ["production", defaultProjectId, "Production", "Active", 100, "3.2.0", "", "all", now]
  );
  await runCommand(
    "INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ["staging", defaultProjectId, "Staging", "Active", 100, "3.2.0", "", "all", now]
  );
  await runCommand(
    "INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ["experimental", defaultProjectId, "Staging", "Testing", 10, "3.1.0", "", "all", now]
  );
  console.log("[Seed] Completed channels seeding.");
}

// Seed default key if empty
const keysCountRow = await queryOne("SELECT COUNT(*) as count FROM api_keys");
const keysCount = keysCountRow ? parseInt(keysCountRow.count) : 0;
if (keysCount === 0) {
  console.log("[Seed] Seeding default API deploy key...");
  const keyId = crypto.randomUUID();
  const token = "eota_prod_" + crypto.randomBytes(16).toString("hex");
  const secretHash = crypto.createHash("sha256").update(token).digest("hex");
  await runCommand(
    "INSERT INTO api_keys (id, user_id, label, prefix, secret_hash, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [keyId, adminUserId, "Primary CLI Token", token.substring(0, 14) + "...", secretHash, "push_updates", new Date().toISOString()]
  );
  console.log("[Seed] Completed API key seeding.");
}

// ── Sync counters ────────────────────────────────────────────────────────────
// Raw sync_logs rows hold IP addresses and grow with every device check, so
// they are kept for 30 days only. Long-term numbers live in sync_daily.
const SYNC_LOG_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// One-time backfill. Older servers inserted invented "historical" rows into
// the default project; those are Success rows with no update_id, so skip them.
const dailyExists = await queryOne("SELECT 1 AS present FROM sync_daily LIMIT 1");
if (!dailyExists) {
  await runCommand(
    `INSERT INTO sync_daily (project_id, day, channel, runtime_version, platform, status, count)
     SELECT project_id, SUBSTR(created_at, 1, 10), channel, runtime_version, LOWER(platform),
            CASE WHEN status LIKE 'Success%' THEN 'Success' ELSE 'Bypassed' END, COUNT(*)
     FROM sync_logs
     WHERE project_id IS NOT NULL
       AND NOT (project_id = ? AND update_id IS NULL AND status LIKE 'Success%')
     GROUP BY 1, 2, 3, 4, 5, 6`,
    [defaultProjectId]
  );
}

async function recordSync(entry: {
  projectId: string; runtimeVersion: string; channel: string; platform: string;
  ip: string; clientId: string | null; status: string; updateId: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  await runCommand(
    "INSERT INTO sync_logs (id, project_id, created_at, runtime_version, channel, platform, ip, client_id, status, update_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [crypto.randomUUID(), entry.projectId, now, entry.runtimeVersion, entry.channel, entry.platform, entry.ip, entry.clientId, entry.status, entry.updateId]
  );
  await runCommand(
    `INSERT INTO sync_daily (project_id, day, channel, runtime_version, platform, status, count)
     VALUES (?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT (project_id, day, channel, runtime_version, platform, status)
     DO UPDATE SET count = sync_daily.count + 1`,
    [entry.projectId, now.slice(0, 10), entry.channel, entry.runtimeVersion, entry.platform.toLowerCase(), entry.status === "Success" ? "Success" : "Bypassed"]
  );
}

async function pruneSyncLogs(): Promise<void> {
  try {
    await runCommand("DELETE FROM sync_logs WHERE created_at < ?", [
      new Date(Date.now() - SYNC_LOG_RETENTION_DAYS * DAY_MS).toISOString(),
    ]);
  } catch (err: any) {
    console.error("[GC] Failed to prune sync logs:", err.message);
  }
}

const app = express();
// nginx terminates TLS and forwards the real client address. Trust only the
// loopback/docker ranges so X-Forwarded-For cannot be spoofed by clients.
app.set("trust proxy", ["loopback", "linklocal", "uniquelocal"]);
app.disable("x-powered-by");

// Express 4 ignores rejected promises, and Node exits on an unhandled one. Send
// every async handler's failure to the error middleware at the end of the file.
for (const method of ["get", "post", "put", "delete"] as const) {
  const register = (app[method] as any).bind(app);
  (app as any)[method] = (route: any, ...handlers: any[]) =>
    register(
      route,
      ...handlers.map((handler) =>
        typeof handler === "function"
          ? (req: express.Request, res: express.Response, next: express.NextFunction) =>
              Promise.resolve(handler(req, res, next)).catch(next)
          : handler
      )
    );
}
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  // Cap the entire multipart body, not just each file: an authenticated
  // account must not be able to fill the disk with one request.
  const contentLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(contentLength) && contentLength > 512 * 1024 * 1024) {
    res.status(413).send("Payload too large (max 512 MB per request)");
    return;
  }
  next();
});

// CORS config middleware — exact origins only. Matching on suffix
// (".renbo.dev") would trust any subdomain, including a compromised one.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const configuredOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
    : [];

  const productionOrigins = [
    "https://ota.renbo.dev",
    "https://www.ota.renbo.dev",
    "https://ota.renbo.site",
    "https://www.ota.renbo.site",
  ];

  const isLocalDevOrigin =
    process.env.NODE_ENV !== "production" &&
    typeof origin === "string" &&
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

  if (origin && (configuredOrigins.includes(origin) || productionOrigins.includes(origin) || isLocalDevOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, expo-platform, expo-runtime-version, expo-channel-name, x-project-id");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") {
    res.sendStatus(200);
    return;
  }
  next();
});

const upload = multer({
  dest: UPLOADS_DIR,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB per file
    files: 500,
    fields: 20,
    fieldSize: 5 * 1024 * 1024,
  },
});

// Runs before multer, so a refused upload never reaches the disk.
const DAILY_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB per account
const uploadedBytes = new Map<string, { bytes: number; resetAt: number }>();

function guardUpload(bucket: string, maxPerMinute: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const userId = (req as any).user.id as string;
    if (!checkRateLimit(`${bucket}:${userId}`, maxPerMinute, 60 * 1000)) {
      res.status(429).send("Too many uploads. Please try again in a minute.");
      return;
    }

    const length = Number(req.headers["content-length"]);
    if (!Number.isFinite(length) || length <= 0) {
      res.status(411).send("Content-Length is required for uploads");
      return;
    }

    const now = Date.now();
    const usage = uploadedBytes.get(userId);
    const current = usage && usage.resetAt > now ? usage : { bytes: 0, resetAt: now + DAY_MS };
    if (current.bytes + length > DAILY_UPLOAD_BYTES) {
      res.status(429).send("Daily upload limit reached (5 GB)");
      return;
    }
    current.bytes += length;
    uploadedBytes.set(userId, current);
    next();
  };
}

async function requirePublishAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
  const requested =
    req.params.projectId || (req.headers["x-project-id"] as string) || (req.query.projectId as string) || null;
  const projectId = requested || (await getValidatedProjectId(req));
  const project = await queryOne("SELECT * FROM projects WHERE id = ?", [projectId]);
  if (!project) {
    res.status(404).send("Project not found");
    return;
  }
  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: you do not have permission to push updates to this project");
    return;
  }
  (req as any).project = project;
  next();
}

/** Deletes whatever multer left behind; files already moved into place are gone. */
function removeTempUploads(files: Express.Multer.File[]) {
  for (const file of files) fs.rmSync(file.path, { force: true });
}

const SHA256_HEX = /^[a-f0-9]{64}$/i;

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

/** Moves an upload to its content-addressed path. Refreshes mtime so the file GC sees it as new. */
function storeUpload(tempPath: string, hash: string) {
  const target = path.join(UPLOADS_DIR, hash);
  if (!fs.existsSync(target)) fs.renameSync(tempPath, target);
  const now = new Date();
  fs.utimesSync(target, now, now);
}

function bundleSize(hash: string): number | null {
  try {
    return fs.statSync(path.join(UPLOADS_DIR, hash)).size;
  } catch {
    return null;
  }
}

// Middleware to authenticate sessions
async function authenticateSession(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).send("Unauthorized: Missing or invalid token format");
    return;
  }

  const token = authHeader.substring(7);
  try {
    // API keys are a separate trust chain — they skip email_verified check
    if (token.startsWith("eota_prod_")) {
      const secretHash = crypto.createHash("sha256").update(token).digest("hex");
      const keyRow = await queryOne("SELECT * FROM api_keys WHERE secret_hash = ?", [secretHash]);
      if (!keyRow) {
        res.status(401).send("Unauthorized: Invalid deploy key");
        return;
      }

      const keyScope = keyRow.scope || "push_updates";
      if (!["push_updates", "deploy"].includes(keyScope)) {
        res.status(403).send("Forbidden: this API key cannot publish updates");
        return;
      }

      // Deploy keys must not be usable as console sessions. They may read
      // project metadata and publish updates/assets, nothing else.
      const requestPath = req.path;
      const keyAllowed =
        (req.method === "GET" &&
          (["/api/projects", "/api/releases", "/api/channels", "/api/auth/me"].includes(requestPath) ||
            /^\/api\/releases\/[^/]+$/.test(requestPath))) ||
        (req.method === "POST" &&
          (requestPath === "/api/updates" ||
            requestPath === "/api/assets/upload" ||
            /^\/api\/projects\/[^/]+\/updates$/.test(requestPath)));

      if (!keyAllowed) {
        res.status(403).send("Forbidden: API keys can only publish updates");
        return;
      }

      (req as any).user = { id: keyRow.user_id };
      (req as any).auth = { type: "api_key", scope: keyScope, keyId: keyRow.id };
      return next();
    }

    const session = await queryOne("SELECT * FROM sessions WHERE token = ?", [hashSessionToken(token)]);
    if (!session) {
      res.status(401).send("Unauthorized: Invalid session");
      return;
    }

    const expiresAt = new Date(session.expires_at).getTime();
    if (Date.now() > expiresAt) {
      await runCommand("DELETE FROM sessions WHERE token = ?", [session.token]);
      res.status(401).send("Unauthorized: Session expired");
      return;
    }

    // Verify the user's email is verified
    const user = await queryOne("SELECT email_verified FROM users WHERE id = ?", [session.user_id]);
    if (!user || user.email_verified === 0) {
      res.status(403).json({ error: "Email not verified", requiresVerification: true });
      return;
    }

    (req as any).user = { id: session.user_id };
    (req as any).auth = { type: "session" };
    next();
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
}

// Helper to validate and fetch correct projectId for authenticated sessions (owner or team member)
async function getValidatedProjectId(req: express.Request): Promise<string> {
  const projectIdHeader = (req.headers["x-project-id"] as string) || (req.query.projectId as string);
  const userId = (req as any).user?.id;
  
  if (projectIdHeader) {
    const user = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
    const userEmail = user?.email || "";
    const proj = await queryOne(
      `SELECT p.id FROM projects p 
       LEFT JOIN team_members tm ON tm.project_id = p.id 
       WHERE p.id = ? AND (p.user_id = ? OR (tm.email = ? AND tm.status = 'accepted'))
       LIMIT 1`,
      [projectIdHeader, userId, userEmail]
    );
    if (proj) {
      return proj.id;
    }

    // Explicit project the caller cannot access: never silently fall back to
    // another project — that would act on the wrong tenant.
    return "00000000-0000-0000-0000-000000000000";
  }
  
  const user = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
  const userEmail = user?.email || "";
  const firstProj = await queryOne(
    `SELECT p.id FROM projects p 
     LEFT JOIN team_members tm ON tm.project_id = p.id 
     WHERE p.user_id = ? OR (tm.email = ? AND tm.status = 'accepted')
     ORDER BY p.created_at ASC LIMIT 1`,
    [userId, userEmail]
  );
  if (firstProj) {
    return firstProj.id;
  }
  
  return "00000000-0000-0000-0000-000000000000";
}

// True when the caller may mutate a project: the owner, or an accepted
// team member with the developer/owner role. Viewers are read-only.
async function canWriteProject(req: express.Request, projectId: string): Promise<boolean> {
  const userId = (req as any).user?.id;
  if (
    !userId ||
    !projectId ||
    projectId === "00000000-0000-0000-0000-000000000000"
  ) {
    return false;
  }

  const project = await queryOne("SELECT user_id FROM projects WHERE id = ?", [projectId]);
  if (!project) return false;
  if (project.user_id === userId) return true;

  const user = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
  const member = await queryOne(
    "SELECT id FROM team_members WHERE project_id = ? AND email = ? AND status = 'accepted' AND role IN ('developer', 'owner')",
    [projectId, user?.email || ""]
  );
  return Boolean(member);
}

// Session TTL: 30 days
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Only a hash of the session token is stored, so a database leak cannot be
// replayed as a live console session.
function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const TOTP_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encodeBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += TOTP_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += TOTP_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = TOTP_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(secretBase32: string, step: number): string {
  const key = decodeBase32(secretBase32);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

function verifyEdgeTotp(secretBase32: string, code: string, lastUsedStep?: number | null): number | null {
  const clean = (code || "").trim();
  if (!/^\d{6}$/.test(clean)) return null;
  const currentStep = Math.floor(Date.now() / 1000 / 30);
  const candidateBuf = Buffer.from(clean, "utf8");
  for (let delta = -1; delta <= 1; delta++) {
    const step = currentStep + delta;
    if (lastUsedStep !== null && lastUsedStep !== undefined && step <= lastUsedStep) continue;
    const expected = Buffer.from(generateTotp(secretBase32, step), "utf8");
    if (crypto.timingSafeEqual(candidateBuf, expected)) return step;
  }
  return null;
}

function hashEdgeRecoveryCode(code: string): string {
  return crypto.createHash("sha256").update(code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");
}

/** Returns null when the second factor passes (or is off), else the error to send. */
async function checkMfa(
  user: any,
  totpCode?: unknown,
  recoveryCode?: unknown
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (user.mfa_enabled !== 1) return null;

  if (totpCode) {
    const matchedStep = user.mfa_secret ? verifyEdgeTotp(user.mfa_secret, String(totpCode), user.mfa_last_used_step) : null;
    if (matchedStep === null) {
      return { status: 401, body: { error: "Invalid or replayed authenticator code" } };
    }
    await runCommand("UPDATE users SET mfa_last_used_step = ? WHERE id = ?", [matchedStep, user.id]);
    return null;
  }

  if (recoveryCode) {
    const hashes: string[] = user.mfa_recovery_codes ? JSON.parse(user.mfa_recovery_codes) : [];
    const used = hashEdgeRecoveryCode(String(recoveryCode));
    if (!hashes.includes(used)) {
      return { status: 401, body: { error: "Invalid recovery code" } };
    }
    await runCommand("UPDATE users SET mfa_recovery_codes = ? WHERE id = ?", [
      JSON.stringify(hashes.filter((h) => h !== used)),
      user.id,
    ]);
    return null;
  }

  return { status: 403, body: { error: "MFA verification required", mfaRequired: true } };
}

// Authentication API Endpoints
app.post("/api/auth/signup", async (req, res) => {
  const { email, password } = req.body;

  // Honeypot: a real client never fills this hidden field.
  if (typeof req.body.website === "string" && req.body.website.trim().length > 0) {
    res.json({ message: "Verification code sent to your email", email, requiresVerification: true });
    return;
  }

  if (!email || !password) {
    res.status(400).send("Email and password are required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  if (typeof password !== "string" || password.length < 8) {
    res.status(400).send("Password must be at least 8 characters");
    return;
  }

  // Rate limit: 5 signups per IP per 10 minutes
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (!checkRateLimit(`signup:${ip}`, 5, 10 * 60 * 1000)) {
    res.status(429).send("Too many signup attempts. Please try again later.");
    return;
  }
  if (!checkRateLimit(`signup-net:${getRateLimitSubnet(ip)}`, 10, 10 * 60 * 1000)) {
    res.status(429).send("Too many signup attempts from this network. Please try again later.");
    return;
  }

  try {
    const existingUser = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    if (existingUser) {
      res.status(400).send("Email is already registered");
      return;
    }

    const userId = crypto.randomUUID();
    const passwordHash = hashPassword(password);
    await runCommand("INSERT INTO users (id, email, password_hash, email_verified) VALUES (?, ?, ?, 0)", [userId, email, passwordHash]);

    // Generate and send OTP
    const otpCode = generateOtp();
    await storeOtp(email, otpCode, "verify");
    const sent = await sendOtpEmail(email, otpCode);

    if (!sent) {
      console.warn(`[Auth] OTP email failed to send for ${email} — continuing anyway (check server logs)`);
    }

    res.json({ message: "Verification code sent to your email", email, requiresVerification: true });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password, totpCode, recoveryCode } = req.body;
  if (!email || !password) {
    res.status(400).send("Email and password are required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  // Rate limit: 10 login attempts per IP per 10 minutes
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (!checkRateLimit(`login:${ip}`, 10, 10 * 60 * 1000)) {
    res.status(429).send("Too many login attempts. Please try again later.");
    return;
  }

  // Per-email rate limit: 5 failed attempts per 10 minutes
  if (!checkRateLimit(`login:${email}`, 5, 10 * 60 * 1000)) {
    res.status(429).send("Too many login attempts for this email. Please try again later.");
    return;
  }

  try {
    const user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    if (!user || !verifyPassword(password, user.password_hash)) {
      res.status(401).send("Invalid credentials");
      return;
    }

    // Upgrade legacy unsalted SHA-256 hashes to scrypt on successful login.
    if (typeof user.password_hash === "string" && user.password_hash.length === 64 && !user.password_hash.includes(":")) {
      await runCommand("UPDATE users SET password_hash = ? WHERE id = ?", [hashPassword(password), user.id]);
    }

    // Check if email is verified
    if (user.email_verified === 0) {
      // Rate limit OTP resends: 1 per email per 2 minutes
      if (!checkRateLimit(`otp:${email}`, 1, 2 * 60 * 1000)) {
        res.status(403).json({ error: "Email not verified", requiresVerification: true, email, otpSent: false });
        return;
      }
      const otpCode = generateOtp();
      await storeOtp(email, otpCode, "verify");
      await sendOtpEmail(email, otpCode);
      res.status(403).json({ error: "Email not verified", requiresVerification: true, email, otpSent: true });
      return;
    }

    const mfaFailure = await checkMfa(user, totpCode, recoveryCode);
    if (mfaFailure) {
      res.status(mfaFailure.status).json(mfaFailure.body);
      return;
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

    await runCommand("INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [hashSessionToken(token), user.id, new Date().toISOString(), expiresAt]);

    res.json({ token, email: user.email });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/logout", async (req, res) => {
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    await runCommand("DELETE FROM sessions WHERE token = ?", [hashSessionToken(token)]);
  }
  res.status(200).send("Logged out");
});

app.post("/api/auth/verify-otp", async (req, res) => {
  const { email, code } = req.body;
  if (!email || !code) {
    res.status(400).send("Email and verification code are required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    res.status(400).send("Invalid verification code format");
    return;
  }

  // Rate limit: 10 verify attempts per email per 10 minutes
  if (!checkRateLimit(`verify:${email}`, 10, 10 * 60 * 1000)) {
    res.status(429).send("Too many verification attempts. Please request a new code.");
    return;
  }

  try {
    // Only accounts that are still unverified may use this route. Verified
    // accounts must sign in with their password (and authenticator).
    const user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    const wasUnverified = Boolean(user) && user.email_verified !== 1;
    const valid = wasUnverified && (await verifyOtp(email, code, "verify"));
    if (!valid) {
      res.status(400).send("Invalid or expired verification code");
      return;
    }

    // Mark email as verified
    await runCommand("UPDATE users SET email_verified = 1 WHERE email = ?", [email]);

    if (wasUnverified) {
      sendWelcomeEmail(user.email).catch(err => console.error("[Email] Welcome email failed:", err));
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    await runCommand("INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [hashSessionToken(token), user.id, new Date().toISOString(), expiresAt]);

    res.json({ token, email: user.email, verified: true });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/resend-otp", async (req, res) => {
  const { email } = req.body;
  if (!email) {
    res.status(400).send("Email is required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  // Rate limit: 1 resend per email per 2 minutes
  if (!checkRateLimit(`otp:${email}`, 1, 2 * 60 * 1000)) {
    res.status(429).send("Please wait before requesting a new code.");
    return;
  }

  try {
    const user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    if (!user) {
      res.status(404).send("No account found with this email");
      return;
    }
    if (user.email_verified === 1) {
      res.status(400).send("Email is already verified");
      return;
    }

    const otpCode = generateOtp();
    await storeOtp(email, otpCode, "verify");
    const sent = await sendOtpEmail(email, otpCode);

    if (!sent) {
      res.status(500).send("Failed to send verification email");
      return;
    }

    res.json({ message: "Verification code resent" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const { email } = req.body;
  if (!email || !isValidEmail(email)) {
    res.status(400).send("Valid email address is required");
    return;
  }

  const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";
  if (!checkRateLimit(`forgot-pwd-ip:${ip}`, 10, 15 * 60 * 1000) || !checkRateLimit(`forgot-pwd:${email}`, 3, 10 * 60 * 1000)) {
    res.status(429).send("Too many password reset requests. Please wait a few minutes.");
    return;
  }

  try {
    const user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    // Always return 200 to prevent account enumeration, but only send OTP if account exists
    if (user) {
      const otpCode = generateOtp();
      await storeOtp(email, otpCode, "reset");
      await sendPasswordResetOtpEmail(email, otpCode);
    }
    res.json({ message: "If an account exists with this email, a 6-digit recovery code has been dispatched." });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  const { email, code, newPassword } = req.body;
  if (!email || !code || !newPassword) {
    res.status(400).send("Email, recovery code, and new password are required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    res.status(400).send("Invalid 6-digit recovery code");
    return;
  }

  if (typeof newPassword !== "string" || newPassword.length < 8) {
    res.status(400).send("New password must be at least 8 characters");
    return;
  }

  if (!checkRateLimit(`reset-pwd:${email}`, 10, 10 * 60 * 1000)) {
    res.status(429).send("Too many reset attempts. Please request a new code.");
    return;
  }

  try {
    const valid = await verifyOtp(email, code, "reset");
    if (!valid) {
      res.status(400).send("Invalid or expired recovery code");
      return;
    }

    const user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    if (!user) {
      res.status(404).send("Account not found");
      return;
    }

    const passwordHash = hashPassword(newPassword);
    await runCommand("UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?", [passwordHash, user.id]);
    // Revoke all previous sessions for security
    await runCommand("DELETE FROM sessions WHERE user_id = ?", [user.id]);

    sendPasswordChangedEmail(email).catch(err => console.error("[Email] Password changed alert failed:", err));

    res.json({ message: "Password updated successfully. You may now sign in." });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.get("/api/auth/me", authenticateSession, async (req, res) => {
  try {
    const user = await queryOne("SELECT email, email_verified, mfa_enabled FROM users WHERE id = ?", [(req as any).user.id]);
    if (!user) {
      res.status(404).send("User not found");
      return;
    }
    res.json({
      email: user.email,
      emailVerified: user.email_verified === 1,
      mfaEnabled: user.mfa_enabled === 1,
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/auth/mfa/setup", authenticateSession, async (req, res) => {
  try {
    const userId = (req as any).user.id;
    const user = await queryOne("SELECT email, mfa_enabled FROM users WHERE id = ?", [userId]);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    if (user.mfa_enabled === 1) {
      res.status(400).json({ error: "MFA is already enabled" });
      return;
    }

    const secret = encodeBase32(crypto.randomBytes(20));
    const recoveryCodes = Array.from({ length: 10 }, () => {
      const hex = crypto.randomBytes(5).toString("hex").toUpperCase();
      return `${hex.slice(0, 5)}-${hex.slice(5)}`;
    });
    const hashedCodes = recoveryCodes.map(hashEdgeRecoveryCode);

    await runCommand("UPDATE users SET mfa_secret = ?, mfa_recovery_codes = ? WHERE id = ?", [
      secret,
      JSON.stringify(hashedCodes),
      userId,
    ]);

    const otpauthUri = `otpauth://totp/${encodeURIComponent(`EdgeOTA:${user.email}`)}?secret=${secret}&issuer=EdgeOTA&algorithm=SHA1&digits=6&period=30`;
    res.json({ secret, otpauthUri, recoveryCodes });
  } catch (err) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/api/auth/mfa/verify", authenticateSession, async (req, res) => {
  try {
    const userId = (req as any).user.id;
    const { code } = req.body || {};
    const user = await queryOne("SELECT mfa_secret, mfa_last_used_step FROM users WHERE id = ?", [userId]);
    if (!user?.mfa_secret) {
      res.status(400).json({ error: "Run MFA setup first" });
      return;
    }

    const step = verifyEdgeTotp(user.mfa_secret, String(code || ""), user.mfa_last_used_step);
    if (step === null) {
      res.status(401).json({ error: "Invalid authenticator code" });
      return;
    }

    await runCommand("UPDATE users SET mfa_enabled = 1, mfa_last_used_step = ? WHERE id = ?", [step, userId]);
    res.json({ success: true, mfaEnabled: true });
  } catch (err) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/api/auth/mfa/disable", authenticateSession, async (req, res) => {
  try {
    const userId = (req as any).user.id;
    const { password, code } = req.body || {};
    const user = await queryOne("SELECT password_hash, mfa_enabled, mfa_secret, mfa_last_used_step FROM users WHERE id = ?", [userId]);
    if (!user || user.mfa_enabled !== 1) {
      res.status(400).json({ error: "MFA is not enabled" });
      return;
    }
    if (!password || !verifyPassword(String(password), user.password_hash)) {
      res.status(401).json({ error: "Invalid password" });
      return;
    }
    const step = user.mfa_secret ? verifyEdgeTotp(user.mfa_secret, String(code || ""), user.mfa_last_used_step) : null;
    if (step === null) {
      res.status(401).json({ error: "Invalid authenticator code" });
      return;
    }
    await runCommand("UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, mfa_recovery_codes = NULL, mfa_last_used_step = NULL WHERE id = ?", [userId]);
    res.json({ success: true, mfaEnabled: false });
  } catch (err) {
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Projects API Endpoints
app.get("/api/projects", authenticateSession, async (req, res) => {
  try {
    const userId = (req as any).user.id;
    const user = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
    const userEmail = user?.email || "";
    const projects = await queryAll(
      `SELECT DISTINCT p.id, p.name, p.public_key, p.created_at, p.plan, p.trial_ends_at
       FROM projects p
       LEFT JOIN team_members tm ON tm.project_id = p.id
       WHERE p.user_id = ? OR (tm.email = ? AND tm.status = 'accepted')
       ORDER BY p.created_at DESC`,
      [userId, userEmail]
    );
    res.json(projects);
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Billing Status & 30-Day Free Upgrade
app.get("/api/billing/status", authenticateSession, async (req, res) => {
  try {
    const projectId = await getValidatedProjectId(req);
    const project = await queryOne("SELECT id, name, plan, trial_ends_at FROM projects WHERE id = ?", [projectId]);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    let plan = project.plan || "free";
    let isTrial = false;
    let daysRemaining = 0;
    const trialEndsAt = project.trial_ends_at || null;

    if (plan === "pro" && trialEndsAt) {
      const endsTime = new Date(trialEndsAt).getTime();
      const now = Date.now();
      if (endsTime < now) {
        // Expired trial, revert to free
        // trial_ends_at stays: it records that this project has used its trial.
        plan = "free";
        await runCommand("UPDATE projects SET plan = 'free' WHERE id = ?", [projectId]);
        getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
          if (ownerEmail) {
            sendProTrialExpiredEmail(ownerEmail, projectName, teamCc).catch(err => console.error("[Email] Trial expired email failed:", err));
          }
        }).catch(() => {});
      } else {
        isTrial = true;
        daysRemaining = Math.max(1, Math.ceil((endsTime - now) / (1000 * 60 * 60 * 24)));
      }
    }

    res.json({
      plan,
      isTrial,
      daysRemaining,
      trialEndsAt,
      trialUsed: Boolean(trialEndsAt),
      mauLimit: plan === "pro" ? 250000 : 10000,
      bandwidthLimit: plan === "pro" ? 10000 : 200
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/billing/upgrade", authenticateSession, async (req, res) => {
  try {
    const projectId = await getValidatedProjectId(req);
    const project = await queryOne("SELECT id, name, user_id, plan, trial_ends_at FROM projects WHERE id = ?", [projectId]);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    if (project.user_id !== (req as any).user.id) {
      res.status(403).json({ error: "Only the project owner can change the plan" });
      return;
    }

    if (project.plan === "pro" || project.trial_ends_at) {
      res.status(409).json({ error: project.plan === "pro" ? "This project is already on Pro" : "This project has already used its 30-day Pro trial" });
      return;
    }

    const thirtyDaysFromNow = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await runCommand(
      "UPDATE projects SET plan = 'pro', trial_ends_at = ? WHERE id = ?",
      [thirtyDaysFromNow, projectId]
    );

    getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
      if (ownerEmail) {
        sendProTrialActivatedEmail(ownerEmail, projectName, thirtyDaysFromNow, teamCc).catch(err => console.error("[Email] Pro trial activated email failed:", err));
      }
    }).catch(() => {});

    res.json({
      success: true,
      plan: "pro",
      isTrial: true,
      daysRemaining: 30,
      trialEndsAt: thirtyDaysFromNow,
      message: "Pro plan upgraded successfully! 30-day complimentary access activated."
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/projects", authenticateSession, async (req, res) => {
  const { name, publicKey } = req.body;
  if (!name || typeof name !== "string" || name.length > 100) {
    res.status(400).send("Project name is required (max 100 characters)");
    return;
  }
  if (publicKey !== undefined && (typeof publicKey !== "string" || publicKey.length > 4096)) {
    res.status(400).send("Invalid public key");
    return;
  }
  if (!checkRateLimit(`project-create:${(req as any).user.id}`, 5, 60 * 60 * 1000)) {
    res.status(429).send("Too many projects created. Please try again later.");
    return;
  }

  try {
    const owned = await queryOne("SELECT COUNT(*) as count FROM projects WHERE user_id = ?", [(req as any).user.id]);
    if (owned && parseInt(owned.count) >= 20) {
      res.status(400).send("Project limit reached");
      return;
    }

    const projectId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await runCommand(
      "INSERT INTO projects (id, user_id, name, public_key, created_at) VALUES (?, ?, ?, ?, ?)",
      [projectId, (req as any).user.id, name, publicKey || "", createdAt]
    );
    res.status(201).json({ id: projectId, name, publicKey: publicKey || "", created_at: createdAt });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.put("/api/projects/:id", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const { name, publicKey } = req.body;
  if (!name) {
    res.status(400).send("Project name is required");
    return;
  }

  try {
    const existing = await queryOne("SELECT id, name, public_key FROM projects WHERE id = ? AND user_id = ?", [id, (req as any).user.id]);
    if (!existing) {
      res.status(404).send("Project not found or unauthorized");
      return;
    }

    const nextPublicKey = publicKey || "";
    const keyChanged = (existing.public_key || "") !== nextPublicKey;

    await runCommand(
      "UPDATE projects SET name = ?, public_key = ? WHERE id = ?",
      [name, nextPublicKey, id]
    );

    if (keyChanged) {
      getProjectRecipients(id).then(({ ownerEmail, teamCc }) => {
        if (ownerEmail) {
          sendPublicKeyUpdatedEmail(ownerEmail, name, teamCc).catch(err => console.error("[Email] Public key updated alert failed:", err));
        }
      }).catch(() => {});
    }

    res.json({ message: "Project updated successfully" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Releases API Endpoints
function parseMetadata(raw: unknown): any {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw || "{}")) || {};
  } catch {
    return {};
  }
}

/** Ids of the releases devices currently receive: newest per target, or the pin. */
function findActiveReleases(rows: any[], channels: any[]): Set<string> {
  const target = (r: any) => `${r.channel}|${r.runtime_version}|${r.platform || "all"}`;
  const active = new Map<string, string>();
  for (const row of rows) {
    if (!active.has(target(row))) active.set(target(row), row.id); // rows are newest first
  }
  for (const channel of channels) {
    const pinned = channel.pinned === 1 && rows.find((r) => r.id === channel.active_release_id);
    if (pinned) active.set(target(pinned), pinned.id);
  }
  return new Set(active.values());
}

function toReleaseSummary(row: any, activeIds: Set<string>) {
  const metadata = parseMetadata(row.metadata);
  return {
    id: row.id,
    runtime: row.runtime_version,
    platform: row.platform || "all",
    sizeBytes: bundleSize(row.bundle_hash),
    created_at: row.created_at,
    channel: row.channel,
    publisher: metadata.deployedBy || "CLI",
    rolledBackFrom: metadata.rolledBackFrom || null,
    status: activeIds.has(row.id) ? "Active" : "Inactive",
  };
}

app.get("/api/releases", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  const [rows, channels] = await Promise.all([
    queryAll("SELECT * FROM updates WHERE project_id = ? ORDER BY created_at DESC", [projectId]),
    queryAll("SELECT id, pinned, active_release_id FROM channels WHERE project_id = ?", [projectId]),
  ]);
  const activeIds = findActiveReleases(rows, channels);
  res.json(rows.map((row) => toReleaseSummary(row, activeIds)));
});

app.get("/api/releases/:id", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  const [rows, channels] = await Promise.all([
    queryAll("SELECT * FROM updates WHERE project_id = ? ORDER BY created_at DESC", [projectId]),
    queryAll("SELECT id, pinned, active_release_id FROM channels WHERE project_id = ?", [projectId]),
  ]);
  const row = rows.find((r) => r.id === req.params.id);
  if (!row) {
    res.status(404).send("Release not found");
    return;
  }
  const assets = parseMetadata(row.metadata).assets;
  res.json({
    ...toReleaseSummary(row, findActiveReleases(rows, channels)),
    bundleHash: row.bundle_hash,
    assets: (Array.isArray(assets) ? assets : []).map((a: any) => ({
      hash: a.hash,
      fileExtension: a.fileExtension || "",
      contentType: a.contentType || "application/octet-stream",
      sizeBytes: bundleSize(a.hash),
    })),
  });
});

app.post("/api/releases/:id/rollback", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const projectId = await getValidatedProjectId(req);

  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: view-only team members cannot roll back releases");
    return;
  }

  try {
    const target = await queryOne("SELECT * FROM updates WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!target) {
      res.status(404).send("Release not found");
      return;
    }
 
    const nextId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const targetMetadata = typeof target.metadata === "string" ? JSON.parse(target.metadata || "{}") : (target.metadata || {});

    await runCommand(
      "INSERT INTO updates (id, project_id, created_at, runtime_version, channel, bundle_hash, platform, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        nextId,
        projectId,
        createdAt,
        target.runtime_version,
        target.channel,
        target.bundle_hash,
        target.platform || "all",
        JSON.stringify({
          deployedBy: "Console Rollback",
          rolledBackFrom: id,
          platform: target.platform || "all",
          assets: targetMetadata.assets || [],
          extra: targetMetadata.extra || (targetMetadata.expoClient ? { expoClient: targetMetadata.expoClient } : {})
        })
      ]
    );

    // A pin for another runtime or platform stays. A pin for this one moves to
    // the new release, or the rollback would never reach a device.
    const pin = await queryOne(
      "SELECT u.runtime_version, u.platform FROM channels c JOIN updates u ON u.id = c.active_release_id AND u.project_id = c.project_id WHERE c.id = ? AND c.project_id = ? AND c.pinned = 1",
      [target.channel, projectId]
    );
    const platforms = [pin?.platform || "all", target.platform || "all"];
    const sameTarget = pin?.runtime_version === target.runtime_version && (platforms.includes("all") || platforms[0] === platforms[1]);
    if (!pin || sameTarget) {
      await runCommand(
        "UPDATE channels SET active_release_id = ? WHERE id = ? AND project_id = ?",
        [nextId, target.channel, projectId]
      );
    }

    getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
      if (ownerEmail) {
        sendProductionDeployEmail(ownerEmail, projectName, {
          releaseId: nextId,
          channel: target.channel || "production",
          runtimes: [target.runtime_version],
          platform: target.platform || "all",
          bundleHash: target.bundle_hash,
          isRollback: true,
          rolledBackFrom: id,
        }, teamCc).catch(err => console.error("[Email] Rollback alert failed:", err));
      }
    }).catch(() => {});

    res.json({ id: nextId, status: "success" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});
 
app.get("/api/analytics/dashboard", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  const since = new Date(Date.now() - 167 * DAY_MS).toISOString().slice(0, 10);
  const [total, days] = await Promise.all([
    queryOne("SELECT SUM(count) as count FROM sync_daily WHERE project_id = ?", [projectId]),
    queryAll("SELECT day, SUM(count) as count FROM sync_daily WHERE project_id = ? AND day >= ? GROUP BY day ORDER BY day", [projectId, since]),
  ]);
  res.json({
    updateChecks: Number(total?.count || 0),
    dailyChecks: days.map((d) => ({ day: d.day, count: Number(d.count) })),
  });
});

// Channels API Endpoints
app.get("/api/channels", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  const [channels, latest, checks] = await Promise.all([
    queryAll("SELECT * FROM channels WHERE project_id = ? ORDER BY id ASC", [projectId]),
    queryAll("SELECT id, channel, runtime_version FROM updates WHERE project_id = ? ORDER BY created_at DESC", [projectId]),
    queryAll("SELECT channel, SUM(count) as count FROM sync_daily WHERE project_id = ? GROUP BY channel", [projectId]),
  ]);
  res.json(
    channels.map((c) => {
      const newest = latest.find((u) => u.channel === c.id);
      return {
        id: c.id,
        env: c.env,
        rollout: c.rollout,
        status: c.status,
        pinned: c.pinned === 1,
        activeRelease: c.active_release_id || newest?.id || null,
        runtime: c.runtime || newest?.runtime_version || null,
        updateChecks: Number(checks.find((row) => row.channel === c.id)?.count || 0),
      };
    })
  );
});

app.post("/api/channels", authenticateSession, async (req, res) => {
  const { id, env } = req.body;
  const projectId = await getValidatedProjectId(req);
  if (!id || !env) {
    res.status(400).send("Channel ID and environment type are required");
    return;
  }

  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: view-only team members cannot create channels");
    return;
  }

  if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
    res.status(400).send("Invalid channel ID");
    return;
  }

  const channelId = id.toLowerCase().replace(/\s+/g, "-");

  try {
    const existing = await queryOne("SELECT id FROM channels WHERE id = ? AND project_id = ?", [channelId, projectId]);
    if (existing) {
      res.status(400).send("Channel already exists");
      return;
    }

    await runCommand(
      "INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [channelId, projectId, env, "Draft", 100, "", "", "all", new Date().toISOString()]
    );

    res.status(201).json({ id: channelId, env, status: "Draft", rollout: 100 });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.get("/api/channels/:id", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const projectId = await getValidatedProjectId(req);
  try {
    const channel = await queryOne("SELECT * FROM channels WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!channel) {
      res.status(404).send("Channel not found");
      return;
    }
    res.json({ ...channel, pinned: channel.pinned === 1 });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.put("/api/channels/:id", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const { rollout, runtime, active_release_id, target_platform, status, env } = req.body;
  const projectId = await getValidatedProjectId(req);

  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: view-only team members cannot change channels");
    return;
  }

  try {
    const channel = await queryOne("SELECT id FROM channels WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!channel) {
      res.status(404).send("Channel not found");
      return;
    }

    const rolloutNum = rollout !== undefined ? Number(rollout) : 100;
    if (!Number.isFinite(rolloutNum) || rolloutNum < 0 || rolloutNum > 100) {
      res.status(400).send("Invalid rollout percentage");
      return;
    }

    const platformValue = target_platform !== undefined ? String(target_platform).toLowerCase() : "all";
    if (!["all", "ios", "android", "web"].includes(platformValue)) {
      res.status(400).send("Invalid target_platform");
      return;
    }

    if (active_release_id) {
      const release = await queryOne("SELECT id FROM updates WHERE id = ? AND project_id = ?", [active_release_id, projectId]);
      if (!release) {
        res.status(400).send("active_release_id does not belong to this project");
        return;
      }
    }

    await runCommand(
      "UPDATE channels SET rollout = ?, runtime = ?, active_release_id = ?, pinned = ?, target_platform = ?, status = ?, env = ? WHERE id = ? AND project_id = ?",
      [
        rolloutNum,
        runtime !== undefined ? String(runtime).slice(0, 64) : "",
        active_release_id || "",
        // Choosing a release pins the channel; clearing it follows the latest push.
        active_release_id ? 1 : 0,
        platformValue,
        status !== undefined ? String(status).slice(0, 32) : "Active",
        env !== undefined ? String(env).slice(0, 64) : "Production",
        id,
        projectId
      ]
    );

    res.json({ message: "Channel updated successfully" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Devices API Endpoint
app.get("/api/devices", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  try {
    // Recent 50 client logs
    const logs = await queryAll(
      "SELECT * FROM sync_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50",
      [projectId]
    );

    const formattedLogs = logs.map(log => ({
      ip: log.ip || "",
      platform: log.platform === "ios" ? "iOS" : log.platform === "android" ? "Android" : log.platform,
      runtime: log.runtime_version,
      channel: log.channel,
      updateId: log.update_id || null,
      status: log.status && log.status.startsWith("Success") ? "Success" : log.status || "Bypassed",
      created_at: log.created_at,
    }));

    const groups = (await queryAll(
      "SELECT platform, runtime_version, status, SUM(count) as count FROM sync_daily WHERE project_id = ? GROUP BY platform, runtime_version, status",
      [projectId]
    )).map((row) => ({ ...row, count: Number(row.count) }));
    const sum = (match: (row: any) => boolean) => groups.filter(match).reduce((acc, row) => acc + row.count, 0);
    const total = sum(() => true);

    const versions = Array.from(new Set(groups.map((row) => row.runtime_version)));
    const runtimes = versions
      .map((version) => ({ version, count: sum((row) => row.runtime_version === version) }))
      .sort((a, b) => b.count - a.count)
      .map((row) => ({ ...row, percent: Math.round((row.count / total) * 100) }));

    res.json({
      platforms: { ios: sum((row) => row.platform === "ios"), android: sum((row) => row.platform === "android") },
      runtimes,
      totalChecks: total,
      servedChecks: sum((row) => row.status === "Success"),
      clientLog: formattedLogs
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Keys API Endpoints
app.get("/api/keys", authenticateSession, async (req, res) => {
  try {
    const keys = await queryAll("SELECT id, label, prefix, scope, created_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC", [(req as any).user.id]);
    res.json(keys);
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/keys", authenticateSession, async (req, res) => {
  const { label, scope } = req.body;
  if (!label || typeof label !== "string" || label.length > 100) {
    res.status(400).send("Key label is required (max 100 characters)");
    return;
  }

  const keyScope = ["push_updates", "deploy"].includes(scope) ? scope : "push_updates";

  try {
    const userId = (req as any).user.id;
    const keyId = crypto.randomUUID();
    const token = "eota_prod_" + crypto.randomBytes(16).toString("hex");
    const secretHash = crypto.createHash("sha256").update(token).digest("hex");
    const prefix = token.substring(0, 14) + "...";
    const createdAt = new Date().toISOString();

    await runCommand(
      "INSERT INTO api_keys (id, user_id, label, prefix, secret_hash, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [keyId, userId, label, prefix, secretHash, keyScope, createdAt]
    );

    queryOne("SELECT email FROM users WHERE id = ?", [userId]).then(user => {
      if (user?.email) {
        sendApiKeyAlertEmail(user.email, "created", label, prefix, keyScope).catch(err => console.error("[Email] API key created alert failed:", err));
      }
    }).catch(() => {});

    res.status(201).json({
      id: keyId,
      label,
      prefix,
      scope: keyScope,
      created_at: createdAt,
      key: token
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.delete("/api/keys/:id", authenticateSession, async (req, res) => {
  const { id } = req.params;
  try {
    const userId = (req as any).user.id;
    const key = await queryOne("SELECT * FROM api_keys WHERE id = ? AND user_id = ?", [id, userId]);
    if (!key) {
      res.status(404).send("API key not found");
      return;
    }

    await runCommand("DELETE FROM api_keys WHERE id = ?", [id]);

    queryOne("SELECT email FROM users WHERE id = ?", [userId]).then(user => {
      if (user?.email) {
        sendApiKeyAlertEmail(user.email, "revoked", key.label, key.prefix, key.scope || "push_updates").catch(err => console.error("[Email] API key revoked alert failed:", err));
      }
    }).catch(() => {});

    res.json({ message: "API key revoked successfully" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Team Members API Endpoints
app.get("/api/team/members", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  try {
    const project = await queryOne("SELECT user_id FROM projects WHERE id = ?", [projectId]);
    const owner = project ? await queryOne("SELECT email FROM users WHERE id = ?", [project.user_id]) : null;
    const members = await queryAll(
      "SELECT id, email, role, status, invited_at, accepted_at FROM team_members WHERE project_id = ? ORDER BY invited_at DESC",
      [projectId]
    );
    const result = [
      { id: "owner", email: owner?.email || "", role: "Owner", status: "Active", invited_at: null, accepted_at: null },
      ...members
    ];
    res.json(result);
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/team/invite", authenticateSession, async (req, res) => {
  const { email, role } = req.body;
  if (!email || !email.includes("@")) {
    res.status(400).send("Valid email address is required");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  const projectId = await getValidatedProjectId(req);
  const userId = (req as any).user.id;

  // Rate limit: 10 invites per user per hour
  if (!checkRateLimit(`invite:${userId}`, 10, 60 * 60 * 1000)) {
    res.status(429).send("Too many invites. Please try again later.");
    return;
  }

  try {
    const project = await queryOne("SELECT user_id FROM projects WHERE id = ?", [projectId]);
    const isOwner = project?.user_id === userId;
    if (!isOwner) {
      const inviter = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
      const membership = await queryOne(
        "SELECT id FROM team_members WHERE project_id = ? AND email = ? AND status = 'accepted' AND role IN ('developer', 'owner')",
        [projectId, inviter?.email || ""]
      );
      if (!membership) {
        res.status(403).send("Forbidden: only the project owner or a developer can invite");
        return;
      }
    }

    const { ownerEmail, projectName, teamCc } = await getProjectRecipients(projectId);
    if (ownerEmail && email.toLowerCase() === ownerEmail.toLowerCase()) {
      res.status(400).send("This user is already the project owner");
      return;
    }

    // Check if already invited
    const existing = await queryOne(
      "SELECT id FROM team_members WHERE project_id = ? AND email = ? AND status = 'pending'",
      [projectId, email]
    );
    if (existing) {
      res.status(400).send("This email has already been invited");
      return;
    }

    // Check if already an accepted member
    const alreadyMember = await queryOne(
      "SELECT id FROM team_members WHERE project_id = ? AND email = ? AND status = 'accepted'",
      [projectId, email]
    );
    if (alreadyMember) {
      res.status(400).send("This user is already a team member");
      return;
    }

    // Clean up old pending invite for this email if any
    await runCommand(
      "DELETE FROM team_members WHERE project_id = ? AND email = ? AND status = 'pending'",
      [projectId, email]
    );

    const memberId = crypto.randomUUID();
    const inviteToken = crypto.randomBytes(32).toString("hex");
    const now = new Date().toISOString();
    const assignedRole = role === "viewer" ? "viewer" : "developer";

    await runCommand(
      "INSERT INTO team_members (id, project_id, owner_user_id, email, role, status, invite_token, invited_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      [memberId, projectId, userId, email, assignedRole, inviteToken, now]
    );

    const inviter = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
    const inviterEmail = inviter?.email || ownerEmail || "a team member";
    const ccRecipients = Array.from(new Set([ownerEmail, ...teamCc].filter(Boolean)));

    const sent = await sendInviteEmail(email, inviterEmail, projectName, assignedRole, inviteToken, ccRecipients);

    if (!sent) {
      console.warn(`[Invite] Email failed to send to ${email} — invite created but email not delivered`);
    }

    res.status(201).json({ id: memberId, email, role: assignedRole, status: "pending", invited_at: now, emailSent: sent });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.get("/api/team/invite-info", async (req, res) => {
  const token = req.query.token as string;
  const email = req.query.email as string;

  if (!token || !email || typeof token !== "string" || token.length !== 64 || !isValidEmail(email)) {
    res.status(400).send("Invalid invitation link parameters");
    return;
  }

  try {
    const invite = await queryOne(
      "SELECT * FROM team_members WHERE invite_token = ? AND email = ? AND status = 'pending'",
      [token, email]
    );
    if (!invite) {
      res.status(404).send("Invitation not found or already accepted");
      return;
    }

    const invitedAt = new Date(invite.invited_at).getTime();
    if (Date.now() > invitedAt + 7 * 24 * 60 * 60 * 1000) {
      await runCommand("DELETE FROM team_members WHERE id = ?", [invite.id]);
      res.status(400).send("This invitation has expired");
      return;
    }

    const project = await queryOne("SELECT name FROM projects WHERE id = ?", [invite.project_id]);
    const inviter = await queryOne("SELECT email FROM users WHERE id = ?", [invite.owner_user_id]);
    const existingUser = await queryOne("SELECT id FROM users WHERE email = ?", [email]);

    res.json({
      email: invite.email,
      role: invite.role,
      projectId: invite.project_id,
      projectName: project?.name || "EdgeOTA Project",
      inviterEmail: inviter?.email || "Project Owner",
      existingAccount: Boolean(existingUser),
      invitedAt: invite.invited_at,
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/team/accept-invite", async (req, res) => {
  const { token, email, password, totpCode, recoveryCode } = req.body;
  if (!token || !email || !password) {
    res.status(400).send("Token, email, and password are required");
    return;
  }

  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (!checkRateLimit(`accept-invite:${ip}`, 10, 10 * 60 * 1000) || !checkRateLimit(`login:${email}`, 5, 10 * 60 * 1000)) {
    res.status(429).send("Too many attempts. Please try again later.");
    return;
  }

  if (!isValidEmail(email)) {
    res.status(400).send("Invalid email format");
    return;
  }

  if (typeof token !== "string" || token.length !== 64) {
    res.status(400).send("Invalid invitation token");
    return;
  }

  if (typeof password !== "string" || password.length < 8) {
    res.status(400).send("Password must be at least 8 characters");
    return;
  }

  try {
    const invite = await queryOne(
      "SELECT * FROM team_members WHERE invite_token = ? AND email = ? AND status = 'pending'",
      [token, email]
    );
    if (!invite) {
      res.status(404).send("Invalid or expired invitation");
      return;
    }

    // Check if invitation expired (7 days)
    const invitedAt = new Date(invite.invited_at).getTime();
    if (Date.now() > invitedAt + 7 * 24 * 60 * 60 * 1000) {
      await runCommand("DELETE FROM team_members WHERE id = ?", [invite.id]);
      res.status(400).send("This invitation has expired");
      return;
    }

    // Check if user exists, if not create account
    let user = await queryOne("SELECT * FROM users WHERE email = ?", [email]);
    let isNewUser = false;
    if (!user) {
      isNewUser = true;
      const userId = crypto.randomUUID();
      const passwordHash = hashPassword(password);
      await runCommand("INSERT INTO users (id, email, password_hash, email_verified) VALUES (?, ?, ?, 1)", [userId, email, passwordHash]);
      user = { id: userId, email, email_verified: 1 };
    } else {
      // Verify password
      if (!verifyPassword(password, user.password_hash)) {
        res.status(401).send("Invalid password for existing account");
        return;
      }
      const mfaFailure = await checkMfa(user, totpCode, recoveryCode);
      if (mfaFailure) {
        res.status(mfaFailure.status).json(mfaFailure.body);
        return;
      }
      if (typeof user.password_hash === "string" && user.password_hash.length === 64 && !user.password_hash.includes(":")) {
        await runCommand("UPDATE users SET password_hash = ? WHERE id = ?", [hashPassword(password), user.id]);
      }
      if (user.email_verified === 0) {
        await runCommand("UPDATE users SET email_verified = 1 WHERE id = ?", [user.id]);
      }
    }

    // Mark invite as accepted
    await runCommand(
      "UPDATE team_members SET status = 'accepted', accepted_at = ? WHERE id = ?",
      [new Date().toISOString(), invite.id]
    );

    // Issue session token so invited user lands directly in the console
    const sessionToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    await runCommand(
      "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      [hashSessionToken(sessionToken), user.id, new Date().toISOString(), expiresAt]
    );

    const { ownerEmail, projectName, teamCc } = await getProjectRecipients(invite.project_id);
    if (ownerEmail) {
      sendInviteAcceptedEmail(
        ownerEmail,
        email,
        projectName,
        invite.role,
        teamCc.filter(cc => cc.toLowerCase() !== email.toLowerCase())
      ).catch(err => console.error("[Email] Invite accepted alert failed:", err));
    }
    if (isNewUser) {
      sendWelcomeEmail(email).catch(err => console.error("[Email] Welcome email failed:", err));
    }

    res.json({
      message: "Invitation accepted",
      token: sessionToken,
      email: user.email,
      projectId: invite.project_id,
      projectName
    });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.post("/api/team/members/:id/resend", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const projectId = await getValidatedProjectId(req);
  const userId = (req as any).user.id;

  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: view-only team members cannot manage invitations");
    return;
  }

  if (!checkRateLimit(`invite-resend:${id}`, 1, 2 * 60 * 1000)) {
    res.status(429).send("Please wait 2 minutes before resending this invitation.");
    return;
  }

  try {
    const member = await queryOne(
      "SELECT * FROM team_members WHERE id = ? AND project_id = ? AND status = 'pending'",
      [id, projectId]
    );
    if (!member) {
      res.status(404).send("Pending invitation not found");
      return;
    }

    const inviteToken = crypto.randomBytes(32).toString("hex");
    const now = new Date().toISOString();
    await runCommand(
      "UPDATE team_members SET invite_token = ?, invited_at = ? WHERE id = ?",
      [inviteToken, now, id]
    );

    const { ownerEmail, projectName, teamCc } = await getProjectRecipients(projectId);
    const inviter = await queryOne("SELECT email FROM users WHERE id = ?", [userId]);
    const inviterEmail = inviter?.email || ownerEmail || "a team member";
    const ccRecipients = Array.from(new Set([ownerEmail, ...teamCc].filter(Boolean)));

    const sent = await sendInviteEmail(member.email, inviterEmail, projectName, member.role, inviteToken, ccRecipients);
    if (!sent) {
      res.status(500).send("Failed to resend invitation email");
      return;
    }

    res.json({ message: "Invitation resent successfully", invited_at: now });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

app.delete("/api/team/members/:id", authenticateSession, async (req, res) => {
  const { id } = req.params;
  const projectId = await getValidatedProjectId(req);
  const userId = (req as any).user.id;

  if (!(await canWriteProject(req, projectId))) {
    res.status(403).send("Forbidden: view-only team members cannot manage the team");
    return;
  }

  try {
    const project = await queryOne("SELECT user_id FROM projects WHERE id = ?", [projectId]);
    const member = await queryOne(
      "SELECT * FROM team_members WHERE id = ? AND project_id = ?",
      [id, projectId]
    );
    if (!member || (project?.user_id !== userId && member.owner_user_id !== userId)) {
      res.status(404).send("Team member not found or unauthorized");
      return;
    }
    await runCommand("DELETE FROM team_members WHERE id = ?", [id]);

    getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
      sendMemberRemovedEmail(member.email, projectName, ownerEmail, teamCc).catch(err => console.error("[Email] Member removed email failed:", err));
    }).catch(() => {});

    res.json({ message: "Team member removed" });
  } catch (err) {
    res.status(500).send("Internal Server Error");
  }
});

// Analytics API Endpoint
app.get("/api/analytics", authenticateSession, async (req, res) => {
  const projectId = await getValidatedProjectId(req);
  const since = new Date(Date.now() - 30 * DAY_MS).toISOString();
  const [devices, total, recent] = await Promise.all([
    // expo-updates sends a stable per-install id; older clients fall back to IP.
    queryOne("SELECT COUNT(DISTINCT COALESCE(client_id, ip)) as count FROM sync_logs WHERE project_id = ? AND created_at >= ?", [projectId, since]),
    queryOne("SELECT SUM(count) as count FROM sync_daily WHERE project_id = ?", [projectId]),
    queryAll("SELECT status, SUM(count) as count FROM sync_daily WHERE project_id = ? AND day >= ? GROUP BY status", [projectId, since.slice(0, 10)]),
  ]);
  const byStatus = (status: string) => Number(recent.find((row) => row.status === status)?.count || 0);
  res.json({
    mauCount: Number(devices?.count || 0),
    totalChecks: Number(total?.count || 0),
    servedChecks30d: byStatus("Success"),
    bypassedChecks30d: byStatus("Bypassed"),
  });
});

// Expo Updates endpoints
const handleGetUpdates = async (req: express.Request, res: express.Response) => {
  const projectId = req.params.projectId || (req.headers["x-project-id"] as string) || (req.query.projectId as string) || "default-project";
  const platform = req.headers["expo-platform"] as string;
  const runtimeVersion = req.headers["expo-runtime-version"] as string;
  const channel = (req.headers["expo-channel-name"] as string) || "production";

  if (!platform || !runtimeVersion) {
    res.status(400).send("Missing Expo headers");
    return;
  }

  const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";
  // Stable per install, so a phone keeps its rollout bucket when its IP changes.
  const clientId = String(req.headers["eas-client-id"] || "").slice(0, 64) || null;
  const fatalError = req.headers["expo-fatal-error"] as string;
  const currentUpdateId = req.headers["expo-current-update-id"] as string;
  const embeddedUpdateId = req.headers["expo-embedded-update-id"] as string;

  if (fatalError) {
    console.error(`[OTA Crash Report] Device ${ip} (platform=${platform}) reported fatal error: ${fatalError}`);
    if (projectId !== "default-project" && checkRateLimit(`crash-email:${projectId}`, 1, 10 * 60 * 1000)) {
      getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
        if (ownerEmail) {
          sendFatalCrashAlertEmail(ownerEmail, projectName, {
            channel,
            runtimeVersion,
            platform,
            fatalError,
            currentUpdateId,
          }, teamCc).catch(err => console.error("[Email] Fatal crash alert failed:", err));
        }
      }).catch(() => {});
    }
  }
  console.log(`[OTA Request] project=${projectId} platform=${platform} runtime=${runtimeVersion} channel=${channel} currentUpdate=${currentUpdateId || 'none'} embeddedUpdate=${embeddedUpdateId || 'none'}`);

  try {
    // 1. Fetch channel configuration
    const channelConfig = await queryOne("SELECT * FROM channels WHERE id = ? AND project_id = ?", [channel, projectId]);

    let status = "Success";
    let updateId: string | null = null;
    let row: any = null;

    if (channelConfig) {
      // Check platform constraint
      if (channelConfig.target_platform !== "all" && channelConfig.target_platform !== platform.toLowerCase()) {
        status = `Bypassed (Platform Mismatch: expected ${channelConfig.target_platform}, got ${platform})`;
      }
      // Runtime constraint check removed to support multiple runtimes per channel
      // Check progressive rollout
      else if (channelConfig.rollout < 100) {
        const clientHash = crypto.createHash("md5").update(clientId || ip).digest("hex");
        const clientBucket = parseInt(clientHash.substring(0, 8), 16) % 100;
        if (clientBucket >= channelConfig.rollout) {
          status = `Bypassed (Rollout Blocked: bucket ${clientBucket} >= ${channelConfig.rollout}%)`;
        }
      }

      // If checks passed, select correct update
      if (status === "Success") {
        if (channelConfig.active_release_id) {
          row = await queryOne("SELECT * FROM updates WHERE id = ? AND project_id = ?", [channelConfig.active_release_id, projectId]);
          if (!row || (row.platform !== "all" && row.platform !== platform.toLowerCase()) || row.runtime_version !== runtimeVersion) {
            // Fallback to latest update for this platform and runtime if active release mismatches
            row = await queryOne(
              "SELECT * FROM updates WHERE runtime_version = ? AND channel = ? AND project_id = ? AND (platform = ? OR platform = 'all') ORDER BY created_at DESC LIMIT 1",
              [runtimeVersion, channel, projectId, platform.toLowerCase()]
            );
            if (!row) {
              status = "Bypassed (No Release Available for Platform/Runtime)";
            }
          }
        } else {
          row = await queryOne(
            "SELECT * FROM updates WHERE runtime_version = ? AND channel = ? AND project_id = ? AND (platform = ? OR platform = 'all') ORDER BY created_at DESC LIMIT 1",
            [runtimeVersion, channel, projectId, platform.toLowerCase()]
          );
          if (!row) {
            status = "Bypassed (No Release Available)";
          }
        }
      }
    } else {
      // Default fallback if no channel config
      row = await queryOne(
        "SELECT * FROM updates WHERE runtime_version = ? AND channel = ? AND project_id = ? AND (platform = ? OR platform = 'all') ORDER BY created_at DESC LIMIT 1",
        [runtimeVersion, channel, projectId, platform.toLowerCase()]
      );
      if (!row) {
        status = "Bypassed (No Release Available)";
      }
    }

    // Log the sync request (even if bypassed or failed)
    updateId = row ? row.id : null;
    await recordSync({ projectId, runtimeVersion, channel, platform, ip, clientId, status, updateId });

    if (status !== "Success" || !row) {
      res.status(404).send(status || "No update available");
      return;
    }


    const protocol = (req.headers["x-forwarded-proto"] as string) || (req.secure ? "https" : "http");
    const parsedMetadata = typeof row.metadata === "string" ? JSON.parse(row.metadata || "{}") : (row.metadata || {});
    const rawAssets = Array.isArray(parsedMetadata.assets) ? parsedMetadata.assets : [];
    const formattedAssets = rawAssets.map((a: any) => {
      const ext = a.fileExtension || (a.key ? path.extname(a.key) : "") || "";
      const cleanKey = path.basename(a.key || a.hash, ext);
      return {
        hash: a.hash,
        key: cleanKey,
        fileExtension: ext,
        contentType: a.contentType || "application/octet-stream",
        url: `${protocol}://${req.get("host")}/api/assets/${a.hash}${ext}`
      };
    });

    const extraConfig = parsedMetadata.extra || (parsedMetadata.expoClient ? { expoClient: parsedMetadata.expoClient } : {});

    const manifest = generateExpoManifest({
      updateId: row.id,
      createdAt: row.created_at,
      runtimeVersion: row.runtime_version,
      bundleUrl: `${protocol}://${req.get("host")}/api/assets/${row.bundle_hash}`,
      bundleHash: row.bundle_hash,
      bundleKey: row.bundle_hash.slice(0, 32),
      assets: formattedAssets,
      metadata: parsedMetadata,
      extra: extraConfig
    });

    // ── Manifest signing ────────────────────────────────────────────────────
    let manifestSignature: string | undefined;
    const PRIVATE_KEY = process.env.PRIVATE_KEY || "";
    if (PRIVATE_KEY) {
      try {
        const { signPayload } = await import("@renbostudios/edge-ota-core");
        const manifestJson = JSON.stringify(manifest);
        manifestSignature = await signPayload(manifestJson, PRIVATE_KEY);
      } catch (signErr) {
        console.warn("[OTA] Could not sign manifest:", signErr);
      }
    }

    const headers = createExpoHeaders(manifestSignature);

    // Always serve multipart/mixed — this is the format the expo-updates
    // native client expects when expo-protocol-version: 1 is set.
    const { buildMultipartManifestBody } = await import("@renbostudios/edge-ota-core");
    const { body, contentType } = buildMultipartManifestBody(manifest, manifestSignature);
    res.set({
      ...headers,
      "content-type": contentType,
    });
    res.send(body);
  } catch (err) {
    console.error("Updates endpoint error:", err);
    res.status(500).send("Internal Server Error");
  }
};

async function pruneOldReleases(projectId: string, keepLimit = 10): Promise<void> {
  try {
    // 1. Get all active release IDs in channels (never delete these)
    const activeReleases = await queryAll(
      "SELECT active_release_id FROM channels WHERE project_id = ? AND active_release_id IS NOT NULL",
      [projectId]
    );
    const activeIds = new Set(activeReleases.map(r => r.active_release_id));

    // 2. Get all updates grouped by channel and runtime version to find which ones to delete
    const updates = await queryAll(
      "SELECT id, channel, runtime_version FROM updates WHERE project_id = ? ORDER BY created_at DESC",
      [projectId]
    );

    const groups: Record<string, typeof updates> = {};
    for (const u of updates) {
      const key = `${u.channel}:${u.runtime_version}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(u);
    }

    const idsToDelete: string[] = [];

    for (const key in groups) {
      const group = groups[key];
      if (group.length > keepLimit) {
        const toDelete = group.slice(keepLimit);
        for (const u of toDelete) {
          if (!activeIds.has(u.id)) {
            idsToDelete.push(u.id);
          }
        }
      }
    }

    if (idsToDelete.length > 0) {
      for (const id of idsToDelete) {
        await runCommand("DELETE FROM updates WHERE id = ?", [id]);
      }
      console.log(`[GC] Deleted ${idsToDelete.length} stale update database records for project ${projectId}`);
    }

  } catch (err: any) {
    console.error("[GC] Error pruning releases:", err.message);
  }
}

// Files are shared by every project, and an upload has no release pointing at it
// until its publish finishes. Only delete files that are both unreferenced and
// old, so one customer's publish can never remove another's in-flight upload.
const ORPHAN_FILE_AGE_MS = DAY_MS;

async function removeOrphanedFiles(): Promise<void> {
  // On SQLite only because Postgres is down: SQLite does not know every release.
  if (isPostgres && !usePostgres) return;
  try {
    const cutoff = Date.now() - ORPHAN_FILE_AGE_MS;
    const candidates = fs.readdirSync(UPLOADS_DIR).filter((file) => {
      const stat = fs.statSync(path.join(UPLOADS_DIR, file), { throwIfNoEntry: false });
      return Boolean(stat?.isFile()) && stat!.mtimeMs < cutoff;
    });
    if (candidates.length === 0) return;

    const updates = await queryAll("SELECT bundle_hash, metadata FROM updates");
    // A server that once ran on SQLite may have releases there that still need their files.
    if (usePostgres && fs.statSync(SQLITE_PATH, { throwIfNoEntry: false })?.size) {
      const local = new Database(SQLITE_PATH, { readonly: true });
      try {
        updates.push(...(local.prepare("SELECT bundle_hash, metadata FROM updates").all() as any[]));
      } finally {
        local.close();
      }
    }
    // An empty table next to a full disk means the wrong database, not garbage.
    if (updates.length === 0) {
      console.warn(`[GC] No releases in the database; keeping ${candidates.length} old files`);
      return;
    }
    const referenced = new Set<string>();
    for (const row of updates) {
      referenced.add(row.bundle_hash);
      const assets = parseMetadata(row.metadata).assets;
      if (Array.isArray(assets)) for (const a of assets) if (a?.hash) referenced.add(String(a.hash).toLowerCase());
    }

    let removed = 0;
    for (const file of candidates) {
      const filePath = path.join(UPLOADS_DIR, file);
      // Re-check the age: the file may have been uploaded again meanwhile.
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (referenced.has(file) || !stat || stat.mtimeMs >= cutoff) continue;
      fs.rmSync(filePath, { force: true });
      removed++;
    }
    if (removed > 0) console.log(`[GC] Removed ${removed} orphaned files`);
  } catch (err: any) {
    console.error("[GC] Error removing orphaned files:", err.message);
  }
}

app.get("/api/updates", (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";
  if (!checkRateLimit(`ota:${ip}`, 120, 60 * 1000)) {
    res.status(429).send("Too many requests");
    return;
  }
  return handleGetUpdates(req, res);
});
app.get("/api/projects/:projectId/updates", (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";
  if (!checkRateLimit(`ota:${ip}`, 120, 60 * 1000)) {
    res.status(429).send("Too many requests");
    return;
  }
  return handleGetUpdates(req, res);
});

const handlePostUpdates = async (req: express.Request, res: express.Response) => {
  try {
    const userId = (req as any).user.id as string;
    const auth = (req as any).auth;
    const project = (req as any).project;
    const projectId = project.id as string;
    const isOwner = project.user_id === userId;

    const file = req.file;
    const { payload: payloadString, signature, platform } = req.body;

    if (!file || !payloadString || !signature) {
      res.status(400).send("Missing parameters: bundle, payload, and signature are required");
      return;
    }

    const payload = JSON.parse(payloadString) as {
      channel:          string;
      runtimeVersion?:  string;
      runtimeVersions?: string[];
      platform?:        string;
      bundleHash:       string;
      timestamp:        number;
      assets?:          Array<{ hash: string; key: string; fileExtension: string; contentType: string }>;
      assetCount?:      number;
      publicKey?:       string;
    };

    // ── Validate every value that reaches the filesystem or a DB id ────────
    if (typeof payload.bundleHash !== "string" || !/^[a-f0-9]{64}$/i.test(payload.bundleHash)) {
      res.status(400).send("Invalid bundleHash: expected a 64-character SHA-256 hex digest");
      return;
    }
    if (typeof payload.channel !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(payload.channel)) {
      res.status(400).send("Invalid channel name");
      return;
    }
    if (typeof signature !== "string" || signature.length < 32 || signature.length > 4096) {
      res.status(400).send("Invalid signature");
      return;
    }

    // Multi-Runtime Hotfix Matrix support: handle single or comma-separated or array of runtimes
    const rawRuntime = payload.runtimeVersions || payload.runtimeVersion;
    let runtimes: string[] = [];
    if (Array.isArray(rawRuntime)) {
      runtimes = rawRuntime.map(r => String(r).trim()).filter(Boolean);
    } else if (typeof rawRuntime === "string") {
      runtimes = rawRuntime.split(",").map(r => r.trim()).filter(Boolean);
    }

    if (runtimes.length === 0 || runtimes.some((r) => !/^[a-zA-Z0-9._-]{1,32}$/.test(r))) {
      res.status(400).send("Invalid runtimeVersion: at least one valid runtime version is required.");
      return;
    }

    // ── The uploaded file must match the signed payload ────────────────────
    const bundleHash = payload.bundleHash.toLowerCase();
    const actualHash = await hashFile(file.path);

    if (actualHash !== bundleHash) {
      res.status(400).send("Bundle hash mismatch: file content does not match the signed payload");
      return;
    }

    // ── Signature verification (fail closed) ───────────────────────────────
    let verifyPublicKey = project.public_key || (projectId === "default-project" ? PUBLIC_KEY : "");

    if (!verifyPublicKey) {
      // A deploy key must never be able to register or replace the trust anchor.
      const canRegisterKey =
        isOwner &&
        auth.type === "session" &&
        typeof payload.publicKey === "string" &&
        payload.publicKey.includes("BEGIN PUBLIC KEY") &&
        payload.publicKey.length <= 4096;

      if (!canRegisterKey) {
        res.status(400).send("Project has no signing public key. Add one in project settings before publishing.");
        return;
      }

      await runCommand("UPDATE projects SET public_key = ? WHERE id = ?", [payload.publicKey, projectId]);
      verifyPublicKey = payload.publicKey;
      console.log(`[OTA] Registered ECDSA public key for project "${projectId}"`);
    }

    const isValid = await verifyPayload(payloadString, signature, verifyPublicKey);
    if (!isValid) {
      console.warn("[OTA] Upload rejected: invalid ECDSA signature");
      res.status(401).send("Invalid signature — ECDSA verification failed");
      return;
    }

    const updatePlatform = ["ios", "android", "all", "web"].includes(String(platform || payload.platform || "all").toLowerCase())
      ? String(platform || payload.platform || "all").toLowerCase()
      : "all";

    // Only keep well-formed asset hashes in metadata; they become client URLs.
    if (Array.isArray(payload.assets)) {
      payload.assets = payload.assets.filter(
        (a) => a && typeof a.hash === "string" && SHA256_HEX.test(a.hash)
      );
    }

    // Every asset must already be stored; otherwise devices would download a
    // manifest that points at missing files.
    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    const missing = assets.filter((a) => bundleSize(a.hash.toLowerCase()) === null);
    if (missing.length > 0) {
      res.status(409).send(`${missing.length} asset file(s) were not uploaded. Run the push again.`);
      return;
    }
    const touched = new Date();
    for (const a of assets) fs.utimesSync(path.join(UPLOADS_DIR, a.hash.toLowerCase()), touched, touched);

    storeUpload(file.path, bundleHash);

    // ── Insert updates across all runtimes in the Matrix ──────────────────────
    const createdAt = new Date().toISOString();
    const createdUpdateIds: string[] = [];
    let channelPinned = false;

    const metadataObj = {
      deployedBy: "CLI",
      platform: updatePlatform,
      assets: Array.isArray(payload.assets) ? payload.assets : [],
      assetCount: (payload.assets && payload.assets.length) || payload.assetCount || 0,
      uploadedAt: createdAt,
      extra: (payload as any).extra || {}
    };
    const metadataString = JSON.stringify(metadataObj);

    for (const rt of runtimes) {
      const updateId = crypto.randomUUID();
      createdUpdateIds.push(updateId);

      await runCommand(
        "INSERT INTO updates (id, project_id, created_at, runtime_version, channel, bundle_hash, platform, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          updateId,
          projectId,
          createdAt,
          rt,
          payload.channel,
          bundleHash,
          updatePlatform,
          metadataString
        ]
      );

      // ── Auto-create or update channel ──────────────────────────────────────
      const existingChannel = await queryOne("SELECT id, pinned FROM channels WHERE id = ? AND project_id = ?", [payload.channel, projectId]);
      if (!existingChannel) {
        const envLabel =
          payload.channel === "production" ? "Production" :
          payload.channel === "staging"    ? "Staging" :
          "Development";
        await runCommand(
          "INSERT INTO channels (id, project_id, env, status, rollout, runtime, active_release_id, target_platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            payload.channel,
            projectId,
            envLabel,
            "Active",
            100,
            rt,
            updateId,
            "all",
            createdAt
          ]
        );
        console.log(`[OTA] Auto-created channel "${payload.channel}" in project "${projectId}" → runtime ${rt}`);
      } else if (existingChannel.pinned === 1) {
        // The channel is pinned: keep serving the pinned release.
        channelPinned = true;
      } else {
        await runCommand(
          "UPDATE channels SET active_release_id = ?, runtime = ? WHERE id = ? AND project_id = ?",
          [updateId, rt, payload.channel, projectId]
        );
      }
    }

    console.log(`[OTA] ✅  Update ${createdUpdateIds[0]} published → project=${projectId} channel=${payload.channel} runtimes=[${runtimes.join(", ")}] platform=${updatePlatform}`);

    if (projectId !== "default-project" && payload.channel === "production") {
      getProjectRecipients(projectId).then(({ ownerEmail, projectName, teamCc }) => {
        if (ownerEmail) {
          sendProductionDeployEmail(ownerEmail, projectName, {
            releaseId: createdUpdateIds[0],
            channel: payload.channel,
            runtimes,
            platform: updatePlatform,
            bundleHash,
            isRollback: false,
          }, teamCc).catch(err => console.error("[Email] Production deploy alert failed:", err));
        }
      }).catch(() => {});
    }

    // Run garbage collection asynchronously to prune old releases and clean orphaned files
    pruneOldReleases(projectId).catch(err => console.error("[GC] Error running background prune:", err.message));

    res.status(200).json({
      updateId:        createdUpdateIds[0],
      updateIds:       createdUpdateIds,
      channel:         payload.channel,
      runtimeVersion:  runtimes[0],
      runtimeVersions: runtimes,
      platform:        updatePlatform,
      bundleHash,
      createdAt,
      channelPinned
    });
  } catch (error) {
    console.error("[OTA] Upload error:", error);
    res.status(500).send("Internal Server Error");
  } finally {
    if (req.file) removeTempUploads([req.file]);
  }
};

app.post("/api/updates", authenticateSession, guardUpload("publish", 30), requirePublishAccess, upload.single("bundle"), handlePostUpdates);
app.post("/api/projects/:projectId/updates", authenticateSession, guardUpload("publish", 30), requirePublishAccess, upload.single("bundle"), handlePostUpdates);

// ── Asset Upload Endpoint ───────────────────────────────────────────────────
app.post("/api/assets/upload", authenticateSession, guardUpload("asset-upload", 20), upload.array("assets"), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) || [];
  try {
    if (files.length === 0) {
      res.status(400).send("No asset files provided");
      return;
    }

    const hashes: string[] = [];
    for (const f of files) {
      const hash = await hashFile(f.path);
      storeUpload(f.path, hash);
      hashes.push(hash);
    }
    res.json({ uploaded: hashes.length, hashes });
  } catch (err) {
    console.error("[OTA] Asset upload error:", err);
    res.status(500).send("Failed to upload assets");
  } finally {
    removeTempUploads(files);
  }
});

// ── Secure Asset Delivery ───────────────────────────────────────────────────
app.get("/api/assets/:hash", (req, res) => {
  const rawHash = req.params.hash;
  if (!rawHash || !/^[a-zA-Z0-9_.-]+$/.test(rawHash)) {
    res.status(400).send("Invalid asset hash");
    return;
  }

  // Stored files are named by their SHA-256; clients may append an extension.
  // Resolving only that hash means no other name can reach the filesystem.
  const hash = rawHash.split(".")[0].toLowerCase();
  if (!SHA256_HEX.test(hash)) {
    res.status(404).send("Asset not found");
    return;
  }

  const ext = path.extname(rawHash).toLowerCase();
  const contentType =
    ext === ".png"   ? "image/png" :
    ext === ".jpg"   ? "image/jpeg" :
    ext === ".jpeg"  ? "image/jpeg" :
    ext === ".gif"   ? "image/gif" :
    ext === ".svg"   ? "image/svg+xml" :
    ext === ".ttf"   ? "font/ttf" :
    ext === ".otf"   ? "font/otf" :
    ext === ".woff"  ? "font/woff" :
    ext === ".woff2" ? "font/woff2" :
    ext === ".json"  ? "application/json" :
    "application/javascript";

  res.setHeader("Content-Type", contentType);
  if (ext === ".svg") {
    // An uploaded SVG can execute script; never let it run in the API origin.
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  }
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("ETag", `"${rawHash}"`);
  const stream = fs.createReadStream(path.join(UPLOADS_DIR, hash));
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    for (const name of ["Cache-Control", "ETag", "Content-Type"]) res.removeHeader(name);
    if (err.code !== "ENOENT") console.error("[Assets] Read failed:", err.message);
    res.status(err.code === "ENOENT" ? 404 : 500).send("Asset not found");
  });
  stream.pipe(res);
});

app.get("/health", async (_req, res) => {
  await queryOne("SELECT 1 as ok");
  res.json({ ok: true, database: usePostgres ? "postgres" : "sqlite" });
});

app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof multer.MulterError) {
    res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).send(err.message);
    return;
  }
  const status = Number(err?.status) >= 400 && Number(err?.status) < 500 ? Number(err.status) : 500;
  if (status === 500) console.error("[Server] Unhandled route error:", err);
  res.status(status).send(status === 500 ? "Internal Server Error" : "Bad request");
});

async function runMaintenance() {
  await pruneSyncLogs();
  await removeOrphanedFiles();
}
runMaintenance();
setInterval(runMaintenance, 6 * 60 * 60 * 1000);

const PORT = process.env.PORT || 3000;
const httpServer = app.listen(PORT, () => {
  console.log(`EdgeOTA server-node listening on port ${PORT}`);
});

// In Docker, Node ignores SIGTERM unless it is handled, and is then killed
// after 10 seconds, possibly halfway through a database write.
process.on("SIGTERM", () => {
  const exit = () => {
    sqliteDb?.close();
    process.exit(0);
  };
  httpServer.close(exit);
  setTimeout(exit, 8000).unref();
});
