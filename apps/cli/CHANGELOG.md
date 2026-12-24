# @renbostudios/edge-ota

## 0.6.0

### Minor Changes

- 8beece7: Safer publishing, and login for accounts with two-factor authentication.
  
  - `login` asks for an authenticator or recovery code when the account needs one
  - `push` stops when an asset fails to upload, instead of publishing a release with missing files
  - `push` uploads assets in batches, so apps with more than 500 assets work
  - `push` tells you when the channel is pinned and devices will not get the release
  - `init` keeps the signing key of an existing project; use `--rotate-key` to replace it. The old key is backed up
  - The saved login is only sent to the server it was created on
  - Pasting a password with a trailing newline no longer hangs the prompt

## 0.5.0

### Minor Changes

- a41e79a: Point the CLI at the new `api.ota.renbo.dev` API and add a domain-migration notice.
  
  - Default server is now `https://api.ota.renbo.dev` (was `https://api.ota.renbo.site`)
  - Prints a migration notice when the saved config still targets the legacy host, and a
    once-per-day informational notice otherwise
  - Warns during `edge-ota push` when `app.json` still uses the legacy server URL
  - The legacy `api.ota.renbo.site` endpoint remains supported and keeps receiving updates

## 0.4.3

### Patch Changes

- a46c96e: Update package repository URLs to renbostudios/edge-ota, overhaul README documentation, and refresh branding assets.

## 0.4.2

### Patch Changes

- 7e027db: feat: add automated static asset synchronization, multi-runtime matrix support, 3-part diagnostic error logs, network fault detection, and rich --help documentation across all commands

## 0.4.1

### Patch Changes

- 0ae1042: feat: initialize automated npm release pipeline with Changesets and GitHub Actions
  feat: enhance CLI with 3-part diagnostic error logs, network fault detection, and rich --help documentation across all commands
  feat: support multi-runtime matrix deployments (--runtime 1.0.0,1.0.1,2.0.0) and automated static asset synchronization
- Updated dependencies [0ae1042]
  - @renbostudios/edge-ota-core@0.1.1
