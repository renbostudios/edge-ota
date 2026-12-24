---
"@renbostudios/edge-ota": minor
---

Safer publishing, and login for accounts with two-factor authentication.

- `login` asks for an authenticator or recovery code when the account needs one
- `push` stops when an asset fails to upload, instead of publishing a release with missing files
- `push` uploads assets in batches, so apps with more than 500 assets work
- `push` tells you when the channel is pinned and devices will not get the release
- `init` keeps the signing key of an existing project; use `--rotate-key` to replace it. The old key is backed up
- The saved login is only sent to the server it was created on
- Pasting a password with a trailing newline no longer hangs the prompt
