import { generateExpoManifest, createExpoHeaders, buildMultipartManifestBody, verifyPayload, signPayload, sha256Hex } from "@renbostudios/edge-ota-core";

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** ECDSA P-256 PEM public key — used to verify CLI upload signatures */
  PUBLIC_KEY: string;
  /** ECDSA P-256 PEM private key — used to sign manifests served to devices */
  PRIVATE_KEY: string;
  /** Shared secret the CLI sends as EDGE_OTA_TOKEN. Uploads are refused without it. */
  UPLOAD_TOKEN: string;
}

interface AssetEntry {
  hash: string;
  key?: string;
  fileExtension?: string;
  contentType?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // ── CORS preflight ───────────────────────────────────────────────────────
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, expo-platform, expo-runtime-version, expo-channel-name, expo-expect-signature"
        }
      });
    }

    // One worker serves one app, so the project id in the CLI's URL is accepted
    // but not used to look anything up.
    const isUpdates = url.pathname === "/api/updates" || /^\/api\/projects\/[^/]+\/updates$/.test(url.pathname);

    if (isUpdates && request.method === "GET") {
      return handleGetManifest(request, env);
    }

    if (isUpdates && request.method === "POST") {
      return (await denyUpload(request, env)) ?? handlePostUpdate(request, env);
    }

    if (url.pathname === "/api/assets/upload" && request.method === "POST") {
      return (await denyUpload(request, env)) ?? handleUploadAssets(request, env);
    }

    if (url.pathname.startsWith("/api/assets/")) {
      return handleGetAsset(request, env);
    }

    return new Response("Not Found", { status: 404 });
  }
};

/** Returns an error response unless the request carries UPLOAD_TOKEN. */
async function denyUpload(request: Request, env: Env): Promise<Response | null> {
  if (!env.UPLOAD_TOKEN) {
    return new Response("Uploads are disabled: UPLOAD_TOKEN is not configured", { status: 503 });
  }
  const given = request.headers.get("authorization")?.replace(/^Bearer /, "") || "";
  // Compare fixed-length hashes so timing reveals nothing about the token.
  const [a, b] = await Promise.all([sha256(given), sha256(env.UPLOAD_TOKEN)]);
  return a === b ? null : new Response("Unauthorized", { status: 401 });
}

async function sha256(data: string | ArrayBuffer): Promise<string> {
  return sha256Hex(typeof data === "string" ? (new TextEncoder().encode(data).buffer as ArrayBuffer) : data);
}

async function handleUploadAssets(request: Request, env: Env): Promise<Response> {
  const files = ((await request.formData()).getAll("assets") as unknown[]).filter(
    (f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f
  );
  if (files.length === 0) return new Response("No asset files provided", { status: 400 });

  const hashes: string[] = [];
  for (const file of files) {
    const data = await file.arrayBuffer();
    const hash = await sha256(data);
    await env.BUCKET.put(`assets/${hash}`, data, {
      httpMetadata: { contentType: file.type || "application/octet-stream" }
    });
    hashes.push(hash);
  }
  return Response.json({ uploaded: hashes.length, hashes });
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 2 & 3: Client Handshake + Manifest Response
// ─────────────────────────────────────────────────────────────────────────────
//
// The Expo SDK sends:
//   GET /api/updates
//   expo-platform: ios | android
//   expo-runtime-version: <semver>     ← must match a stored update
//   expo-channel-name: production      ← selects the deployment channel
//   expo-expect-signature: true        ← client wants a signed manifest
//
// We respond with the Expo Updates v1 manifest, signed with our ECDSA
// private key if the client has code-signing enabled.
// ─────────────────────────────────────────────────────────────────────────────
async function handleGetManifest(request: Request, env: Env): Promise<Response> {
  const platform       = request.headers.get("expo-platform");
  const runtimeVersion = request.headers.get("expo-runtime-version");
  const channel        = request.headers.get("expo-channel-name") || "production";

  if (!platform || !runtimeVersion) {
    return new Response(
      JSON.stringify({ error: "Missing required Expo headers: expo-platform, expo-runtime-version" }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }

  // ── 1. Resolve channel config ─────────────────────────────────────────────
  const channelRow = await env.DB.prepare(
    "SELECT * FROM channels WHERE id = ?"
  ).bind(channel).first<{
    id: string;
    runtime: string;
    rollout: number;
    active_release_id: string;
    /** Missing on databases created before pins existed: treated as not pinned. */
    pinned?: number;
    target_platform: string;
    status: string;
  }>();

  // Progressive rollout check — the same device always lands in the same bucket
  if (channelRow && channelRow.rollout < 100) {
    // Stable per install; an IP address changes when a phone leaves Wi-Fi.
    const device = request.headers.get("eas-client-id") || request.headers.get("cf-connecting-ip") || "0.0.0.0";
    const bucket = djb2Bucket(device);
    if (bucket >= channelRow.rollout) {
      return new Response(null, { status: 204 });
    }
  }

  // ── 2. Fetch the update record ────────────────────────────────────────────
  let update: {
    id: string;
    created_at: string;
    runtime_version: string;
    bundle_hash: string;
    platform: string;
    metadata: string;
  } | null = null;

  if (channelRow?.pinned && channelRow.active_release_id) {
    // Channel pinned to a specific release
    update = await env.DB.prepare(
      "SELECT * FROM updates WHERE id = ?"
    ).bind(channelRow.active_release_id).first();
    // Fallback if platform or runtime mismatch
    if (update && (update.platform !== "all" && update.platform !== platform.toLowerCase() || update.runtime_version !== runtimeVersion)) {
      update = await env.DB.prepare(
        "SELECT * FROM updates WHERE runtime_version = ? AND channel = ? AND (platform = ? OR platform = 'all') ORDER BY created_at DESC LIMIT 1"
      ).bind(runtimeVersion, channel, platform.toLowerCase()).first();
    }
  } else {
    // Latest matching runtime
    update = await env.DB.prepare(
      "SELECT * FROM updates WHERE runtime_version = ? AND channel = ? AND (platform = ? OR platform = 'all') ORDER BY created_at DESC LIMIT 1"
    ).bind(runtimeVersion, channel, platform.toLowerCase()).first();
  }

  if (!update) {
    return new Response(null, { status: 204 });
  }

  // ── 3. Runtime version guard ──────────────────────────────────────────────
  // Hard requirement from the Expo protocol: the runtimeVersion in the
  // manifest must EXACTLY match the one the client sent. If it doesn't, the
  // SDK will discard the update silently (or throw in strict mode).
  if (update.runtime_version !== runtimeVersion) {
    return new Response(null, { status: 204 });
  }

  // ── 4. Build the manifest ─────────────────────────────────────────────────
  const origin = new URL(request.url).origin;
  const metadata = JSON.parse(update.metadata || "{}");
  const assets = (Array.isArray(metadata.assets) ? metadata.assets : []).map((a: AssetEntry) => ({
    hash:          a.hash,
    key:           a.key || a.hash,
    fileExtension: a.fileExtension || "",
    contentType:   a.contentType || "application/octet-stream",
    url:           `${origin}/api/assets/${a.hash}${a.fileExtension || ""}`
  }));
  const manifest = generateExpoManifest({
    updateId:       update.id,
    createdAt:      update.created_at,
    runtimeVersion: update.runtime_version,
    bundleUrl:      `${origin}/api/assets/${update.bundle_hash}`,
    bundleHash:     update.bundle_hash,
    assets,
    metadata:       { deployedBy: metadata.deployedBy || "CLI", platform: update.platform },
    extra:          metadata.extra || {}
  });

  // ── 5. Sign the manifest ──────────────────────────────────────────────────
  let manifestSignature: string | undefined;
  const wantsSignature = request.headers.get("expo-expect-signature") === "true";

  if (env.PRIVATE_KEY && wantsSignature) {
    try {
      const manifestJson = JSON.stringify(manifest);
      manifestSignature = await signPayload(manifestJson, env.PRIVATE_KEY);
    } catch (err) {
      console.error("[Worker] Manifest signing failed:", err);
    }
  }

  const headers = createExpoHeaders(manifestSignature);

  // ── 6. Multipart or plain JSON response ──────────────────────────────────
  const acceptHeader = request.headers.get("accept") || "";
  if (acceptHeader.includes("multipart/mixed")) {
    const { body, boundary } = buildMultipartManifestBody(manifest, manifestSignature);
    return new Response(body, {
      headers: {
        ...headers,
        "content-type": `multipart/mixed; boundary="${boundary}"`,
        "access-control-allow-origin": "*"
      }
    });
  }

  return new Response(JSON.stringify(manifest), {
    headers: {
      ...headers,
      "access-control-allow-origin": "*"
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 1: CLI Upload Handler
// ─────────────────────────────────────────────────────────────────────────────
async function handlePostUpdate(request: Request, env: Env): Promise<Response> {
  try {
    // Bound the request before buffering it in memory.
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > 512 * 1024 * 1024) {
      return new Response("Payload too large (max 512 MB)", { status: 413 });
    }

    // Uploads are signed, not anonymous. Without a configured public key
    // there is no way to authenticate a publisher, so fail closed.
    if (!env.PUBLIC_KEY) {
      return new Response("Uploads are disabled: PUBLIC_KEY is not configured", { status: 503 });
    }

    const formData = await request.formData();
    const bundleFile    = formData.get("bundle")    as File | null;
    const payloadString = formData.get("payload")   as string | null;
    const signature     = formData.get("signature") as string | null;
    const platform      = formData.get("platform")  as string | null;

    if (!bundleFile || !payloadString || !signature) {
      return new Response(
        "Missing parameters: bundle, payload, and signature are required",
        { status: 400 }
      );
    }

    // ── Verify ECDSA signature ─────────────────────────────────────────────
    const isValid = await verifyPayload(payloadString, signature, env.PUBLIC_KEY);
    if (!isValid) {
      return new Response("Invalid signature — ECDSA verification failed", { status: 401 });
    }

    const payload = JSON.parse(payloadString) as {
      channel:        string;
      runtimeVersion: string;
      platform?:      string;
      bundleHash:     string;
      timestamp:      number;
      assets?:        AssetEntry[];
      extra?:         Record<string, unknown>;
    };

    const runtimes = String(payload.runtimeVersion || "").split(",").map((v) => v.trim()).filter(Boolean);
    if (runtimes.length === 0 || runtimes.some((v) => !/^[a-zA-Z0-9._-]{1,32}$/.test(v))) {
      return new Response("Invalid runtimeVersion. Please upgrade your CLI to the latest version of @renbostudios/edge-ota.", { status: 400 });
    }
    if (typeof payload.channel !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(payload.channel)) {
      return new Response("Invalid channel", { status: 400 });
    }
    if (typeof payload.bundleHash !== "string" || !/^[a-f0-9]{64}$/i.test(payload.bundleHash)) {
      return new Response("Invalid bundleHash: expected a 64-character SHA-256 hex digest", { status: 400 });
    }

    const updatePlatform = ["ios", "android", "all", "web"].includes(String(platform || payload.platform || "all").toLowerCase())
      ? String(platform || payload.platform || "all").toLowerCase()
      : "all";
    const bundleHash = payload.bundleHash.toLowerCase();

    // ── The uploaded file must match the signed payload ────────────────────
    const bundleArrayBuffer = await bundleFile.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bundleArrayBuffer);
    const actualHash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (actualHash !== bundleHash) {
      return new Response("Bundle hash mismatch: file content does not match the signed payload", { status: 400 });
    }

    // Refuse a release that would point devices at files that do not exist.
    const assets = (Array.isArray(payload.assets) ? payload.assets : []).filter(
      (a) => a && typeof a.hash === "string" && /^[a-f0-9]{64}$/i.test(a.hash)
    );
    const stored = await Promise.all(assets.map((a) => env.BUCKET.head(`assets/${a.hash.toLowerCase()}`)));
    const missing = stored.filter((object) => !object).length;
    if (missing > 0) {
      return new Response(`${missing} asset file(s) were not uploaded. Run the push again.`, { status: 409 });
    }

    // ── Store bundle in R2 (content-addressed) ─────────────────────────────
    const r2Key = `assets/${bundleHash}`;

    // Only store if not already present (deduplication)
    const existing = await env.BUCKET.head(r2Key);
    if (!existing) {
      await env.BUCKET.put(r2Key, bundleArrayBuffer, {
        httpMetadata: {
          contentType:  "application/javascript",
          cacheControl: "public, max-age=31536000, immutable"
        },
        customMetadata: {
          channel:        payload.channel,
          runtimeVersion: payload.runtimeVersion,
          platform:       updatePlatform,
          uploadedAt:     new Date().toISOString()
        }
      });
    }

    // ── Insert one update per runtime into D1 ──────────────────────────────
    const createdAt = new Date().toISOString();
    const updateIds: string[] = [];

    for (const runtime of runtimes) {
      const updateId = crypto.randomUUID();
      updateIds.push(updateId);

      await env.DB.prepare(
        "INSERT INTO updates (id, created_at, runtime_version, channel, bundle_hash, platform, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(
        updateId, createdAt, runtime, payload.channel, bundleHash, updatePlatform,
        JSON.stringify({
          deployedBy: "CLI",
          platform:   updatePlatform,
          assets,
          assetCount: assets.length,
          uploadedAt: createdAt,
          extra:      payload.extra || {}
        })
      ).run();

      // ── Create the channel on first use; never touch a pin ──────────────────────────────
      const envLabel =
        payload.channel === "production" ? "Production" :
        payload.channel === "staging"    ? "Staging" :
        "Development";
      await env.DB.prepare(
        `INSERT INTO channels (id, env, status, rollout, runtime, active_release_id, target_platform, created_at)
         VALUES (?, ?, 'Active', 100, ?, NULL, 'all', ?)
         ON CONFLICT (id) DO UPDATE SET runtime = excluded.runtime`
      ).bind(payload.channel, envLabel, runtime, createdAt).run();
    }

    return Response.json({
      updateId: updateIds[0], updateIds, channel: payload.channel,
      runtimeVersion: runtimes[0], runtimeVersions: runtimes, bundleHash, createdAt
    });
  } catch (error) {
    console.error("[Worker] Upload error:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Asset Delivery — serves bundles from R2
// ─────────────────────────────────────────────────────────────────────────────
async function handleGetAsset(request: Request, env: Env): Promise<Response> {
  const url  = new URL(request.url);
  // Expo asks for assets with their extension, e.g. /api/assets/<hash>.png
  const hash = url.pathname.split("/").pop()?.split(".")[0].toLowerCase();

  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
    return new Response("Invalid asset hash", { status: 400 });
  }

  const object = await env.BUCKET.get(`assets/${hash}`);
  if (!object) {
    return new Response("Asset not found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag",          object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("access-control-allow-origin", "*");
  // An uploaded SVG or HTML file must never run as a page on this origin.
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "default-src 'none'; sandbox");

  return new Response(object.body, { headers });
}

// ─────────────────────────────────────────────────────────────────────────────
// djb2 hash → 0-99 bucket (deterministic rollout without MD5)
// ─────────────────────────────────────────────────────────────────────────────
function djb2Bucket(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash) ^ input.charCodeAt(i);
    hash = hash >>> 0; // keep unsigned 32-bit
  }
  return hash % 100;
}
