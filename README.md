<p align="center">
  <a href="https://ota.renbo.dev">
    <img src="assets/banner-hero.png" alt="EdgeOTA — Zero-SDK OTA Engine for Expo" width="100%">
  </a>
</p>

<h1 align="center">EdgeOTA</h1>

<p align="center">
  <strong>Zero-SDK, serverless, self-hostable OTA update engine for Expo & React Native</strong><br>
  Publish signed JS bundles to the hosted service, your own Docker server, or Cloudflare Workers.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@renbostudios/edge-ota"><img src="https://img.shields.io/npm/v/@renbostudios/edge-ota?style=flat-square&color=000000&labelColor=161616" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@renbostudios/edge-ota"><img src="https://img.shields.io/npm/dm/@renbostudios/edge-ota?style=flat-square&color=000000&labelColor=161616" alt="npm downloads"></a>
  <a href="https://github.com/renbostudios/edge-ota/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-000000?style=flat-square&labelColor=161616" alt="license"></a>
  <a href="https://docs.expo.dev/technical-specs/expo-updates-0/"><img src="https://img.shields.io/badge/Protocol-Expo_v1-000000?style=flat-square&labelColor=161616&logo=expo&logoColor=white" alt="Expo Protocol v1"></a>
  <a href="https://developers.cloudflare.com/r2/"><img src="https://img.shields.io/badge/Storage-Cloudflare_R2_(Zero_Egress)-000000?style=flat-square&labelColor=161616&logo=cloudflare&logoColor=white" alt="Cloudflare R2"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-Strict_ESM-000000?style=flat-square&labelColor=161616&logo=typescript&logoColor=white" alt="TypeScript"></a>
</p>

<p align="center">
  <a href="https://ota.renbo.dev"><strong>Cloud Console</strong></a> · 
  <a href="https://ota.renbo.dev/docs"><strong>Documentation</strong></a> · 
  <a href="#video-walkthrough"><strong>Video Walkthrough</strong></a> · 
  <a href="https://www.npmjs.com/package/@renbostudios/edge-ota"><strong>npm Package</strong></a> · 
  <a href="https://github.com/renbostudios/edge-ota/issues"><strong>Report Issue</strong></a>
</p>

---

## Highlights

- **Zero-SDK Footprint**: Powered natively by the official `expo-updates` library already inside your Expo app. No proprietary runtime agents, binary bloat, or invasive hooks.
- **No Per-Gigabyte Charges**: Flat hosted plans. Self-host on Cloudflare Workers and files are served from R2, which has no egress fees.
- **Signed Releases**: Every release is signed locally using ECDSA P-256 (`prime256v1`). Your private key is stored securely in `~/.config/edge-ota/keys/` and never leaves your machine.
- **Multi-Runtime Matrix Updates**: Target multiple native app versions simultaneously in a single command (`--runtime 1.0.0,1.0.1,1.0.2`).
- **Expo Updates Protocol v1**: Produces the multipart/mixed manifests the official Expo client expects.
- **True Open-Core & Self-Hostable**: Deploy on your own Cloudflare account (`apps/worker-oss`) or Docker VPS (`apps/server-node`), or connect directly to the hosted cloud at [ota.renbo.dev](https://ota.renbo.dev).

---

## Why EdgeOTA?

| Feature | EdgeOTA | Expo EAS Update | DIY Custom Server |
| :--- | :--- | :--- | :--- |
| **SDK Dependency** | **Zero SDK** (Native `expo-updates`) | Standard `expo-updates` | Standard `expo-updates` |
| **Bandwidth / Egress Cost** | **No per-GB charge** | Metered per MAU / overages | VPS bandwidth bills |
| **Cryptographic Signing** | **Local ECDSA P-256** (Air-gapped) | Managed cloud keys | Manual script implementation |
| **Multi-Runtime Matrix** | **Built-in** (`--runtime 1.0,1.1`) | Per-branch / single runtime | Must build custom orchestration |
| **Setup Time** | **< 60 Seconds** (`edge-ota init`) | 10–15 Minutes | 2–3 Weeks of DevOps |
| **Self-Hosting Options** | **Cloudflare Worker + Docker** | None (Proprietary SaaS) | 100% DIY maintenance |

---

## Video Walkthrough

Watch the 45-second terminal walkthrough demonstrating `edge-ota init`, project registration, and publishing an instant OTA hotfix:

<p align="center">
  <video src="https://github.com/user-attachments/assets/476fd099-6834-45a5-b11b-130b3b8fab02" autoplay loop muted playsinline controls width="100%" style="max-width: 720px; border-radius: 8px; border: 1px solid #333333;">
  </video>
</p>

### Live Terminal Flow

<p align="center">
  <img src="assets/demo.gif" alt="EdgeOTA Live Terminal Demo" width="100%" style="max-width: 720px; border-radius: 8px; border: 1px solid #27272a;">
</p>

---

## 60-Second Quick Start

### 1. Install the CLI

Install the official EdgeOTA CLI globally:

```bash
npm install -g @renbostudios/edge-ota
```

### 2. Authenticate

Log in to your account (or specify your self-hosted server via `--server`):

```bash
edge-ota login
```

### 3. Initialize Your Project

From the root of your Expo React Native project, run:

```bash
edge-ota init
```

`edge-ota init` automatically:
1. Generates a local cryptographic **ECDSA P-256** key pair.
2. Registers your project and securely records the public key with the backend.
3. Automatically patches `app.json` with the manifest endpoint and security metadata.

### 4. Rebuild Native Binary (Required Once)

The `expo-updates` native client embeds the update server URL into your native binary at compile time:

```bash
# Clean prebuild and compile locally
npx expo prebuild --clean
npx expo run:ios
npx expo run:android

# Or build in the cloud with EAS
eas build --profile production
```

> [!IMPORTANT]
> Whenever `expo.updates.url` or `runtimeVersion` changes, you must run `prebuild` or generate a new native build so native code knows where to fetch manifests.

### 5. Publish an OTA Update

Push your updated JavaScript code and assets live:

```bash
edge-ota push --channel production
```

Your app silently downloads the update in the background and applies it seamlessly on the next cold launch.

---

## CLI Command Reference

```bash
edge-ota <command> [options]
```

| Command | Description | Common Flags |
| :--- | :--- | :--- |
| `edge-ota login` | Authenticate and save credentials globally | `--server <url>` |
| `edge-ota logout` | Clear stored authentication session | — |
| `edge-ota init` | Register project, generate keys, & configure `app.json` | `--server <url>`, `--rotate-key` |
| `edge-ota push` | Export Hermes bundle, sign locally, and publish | `--channel <name>`, `--runtime <ver>`, `--platform <p>`, `--dry-run` |
| `edge-ota status` | Inspect recent releases, channels, and deployments | `--limit <n>` |
| `edge-ota keygen` | Generate a standalone ECDSA P-256 key pair to stdout | — |

### Advanced Workflows

#### Multi-Runtime Matrix Deployment
Deploy a single JS patch simultaneously across multiple released versions of your native app:

```bash
edge-ota push --runtime 1.0.0,1.0.1,1.0.2 --channel production
```

#### Platform Targeting
Deploy an update exclusively to iOS or Android devices:

```bash
edge-ota push --platform ios --channel production
```

#### Dry Run & CI/CD Pipelines
Export and sign the bundle without uploading to test your pipeline:

```bash
# Validate export and ECDSA signature locally
edge-ota push --dry-run

# Upload pre-exported ./dist bundle from previous CI build step
edge-ota push --skip-export --channel production
```

---

## Architecture & Data Flow

```
 Developer Workstation               EdgeOTA Backend                   User Device
 ─────────────────────               ───────────────                   ───────────

  edge-ota push ────────────────►   POST /api/updates
                                     (ECDSA verified)
                                     (stores bundle & assets)
                                                     ◄─────────────── GET /api/updates
                                                                       (expo-updates client)
                                                     ────────────────► Multipart Manifest
                                                     ◄─────────────── GET /api/assets/:hash
                                                                       (downloads bundle)
                                                                       (applied on next launch)
```

1. **Local Compilation & Signing**: `edge-ota push` runs `expo export` to produce Hermes bytecode bundles, hashes static assets with SHA-256, and signs the release locally with your private ECDSA P-256 key.
2. **Verification on Publish**: The server checks the signature against the registered public key, checks the bundle's hash, and refuses a release whose assets were not all uploaded.
3. **Multipart Manifest Protocol**: When client devices check for updates, the EdgeOTA backend generates an official Expo Updates Protocol v1 `multipart/mixed` response.
4. **Delivery**: The client downloads the files it does not have yet, checks each one against its SHA-256 hash, and applies the update on next launch.

---

## Configuration (`app.json`)

`edge-ota init` populates your `app.json` with standard Expo configuration:

```json
{
  "expo": {
    "updates": {
      "url": "https://api.ota.renbo.dev/api/projects/<projectId>/updates",
      "checkAutomatically": "ON_LOAD",
      "fallbackToCacheTimeout": 30000,
      "requestHeaders": {
        "expo-channel-name": "production"
      }
    },
    "runtimeVersion": "1.0.0",
    "extra": {
      "edgeOtaServer": "https://api.ota.renbo.dev",
      "edgeOtaPublicKey": "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE...\n-----END PUBLIC KEY-----"
    }
  }
}
```

---

## Self-Hosting Options

EdgeOTA is 100% open-core. You can host the entire platform on your own cloud infrastructure:

### Option 1: Cloudflare Worker + D1 + R2

One worker serves one app. It has no dashboard: you publish with the CLI.

```bash
git clone https://github.com/renbostudios/edge-ota.git
cd edge-ota && pnpm install && pnpm --filter @renbostudios/edge-ota-core build
cd apps/worker-oss

# Create the database and storage, then put the database id in wrangler.toml
npx wrangler d1 create edge-ota-db
npx wrangler r2 bucket create edge-ota-assets
npx wrangler d1 execute edge-ota-db --remote --file=schema.sql

# Create a signing key pair and a long random upload token, then store them
edge-ota keygen
npx wrangler secret put PUBLIC_KEY
npx wrangler secret put UPLOAD_TOKEN

npx wrangler deploy
```

In your app, set `expo.updates.url` to `https://<your-worker>/api/projects/<any-name>/updates` and save
the private key as `~/.config/edge-ota/keys/<any-name>.key`. Then publish:

```bash
EDGE_OTA_TOKEN="<your upload token>" edge-ota push
```

To pin a channel to one release, set `active_release_id` and `pinned = 1` on its row in the `channels` table.
Databases created before `pinned` existed need `ALTER TABLE channels ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`.

### Option 2: Docker (Node.js + SQLite / Postgres)

Runs many projects, users and teams. Data lives in one volume:

```bash
git clone https://github.com/renbostudios/edge-ota.git
cd edge-ota
docker build -t edge-ota .
docker run -d -p 3020:3000 -v edge-ota-data:/data -e DATA_DIR=/data \
  -e ADMIN_EMAIL=you@example.com -e ADMIN_PASSWORD="<at least 16 characters>" edge-ota

edge-ota login --server http://localhost:3020
```

It uses SQLite unless you set `DATABASE_URL` to a Postgres address. If that database cannot be reached the
server stops instead of starting with an empty one; set `ALLOW_SQLITE_FALLBACK=1` to change that.

---

## Security Model

- **Signed Releases (ECDSA P-256)**: The server refuses any release that was not signed with your project's private key. A stolen password or API key is not enough to publish.
- **What Devices Check**: Devices download over HTTPS and check each file against its SHA-256 hash. They do not check the publisher's signature themselves, so they trust the update server.
- **Local Key Storage**: Private keys are stored on your local disk at `~/.config/edge-ota/keys/<projectId>.key` with restrictive `0600` file permissions. Private keys are never uploaded to EdgeOTA servers.

---

## Troubleshooting

<details>
<summary><strong>"Failed to check for update" on app launch</strong></summary>

<br>

The `expo-updates` native module cannot contact your update server because the server URL was not embedded in the native binary.

Run a clean native build:
```bash
npx expo prebuild --clean
npx expo run:ios
npx expo run:android
```
</details>

<details>
<summary><strong>Updates apply on iOS but not on Android</strong></summary>

<br>

Ensure `android/app/src/main/AndroidManifest.xml` contains the `EXPO_UPDATE_URL` meta-data entry. If testing against a local dev server, allow cleartext HTTP traffic:

```xml
android:usesCleartextTraffic="true"
```
And forward the port over ADB:
```bash
adb reverse tcp:3020 tcp:3020
```
</details>

<details>
<summary><strong>"No signing key found for project" during push</strong></summary>

<br>

Run `edge-ota init` in your project root to generate and register a key pair, or run `edge-ota keygen` to generate a key manually.
</details>

<details>
<summary><strong>Switching between Cloud and Self-Hosted</strong></summary>

<br>

Because EdgeOTA uses the standard Expo Updates Protocol v1, there is zero vendor lock-in. To migrate between EdgeOTA Cloud, self-hosted Cloudflare Workers, or custom servers, simply update `expo.updates.url` in `app.json` and run `npx expo prebuild --clean`.
</details>

---

## Monorepo Topology

```
edge-ota/
├── apps/
│   ├── cli/            → @renbostudios/edge-ota CLI (npm distribution)
│   ├── server-node/    → Self-hosted Express + SQLite/Postgres API
│   └── worker-oss/     → Serverless Cloudflare Worker + D1 + R2 engine
├── packages/
│   └── core/           → ECDSA P-256 crypto & Expo Updates Protocol v1 manifests
└── assets/             → Banners, terminal demos, and walkthrough previews
```

---

<p align="center">
  Built with care by <a href="https://renbostudios.com">Renbo Studios</a> & open-source contributors.<br>
  <sub>MIT License · Open Source</sub>
</p>
