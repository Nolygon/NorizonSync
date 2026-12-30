# Norizon Sync Relay

A zero-knowledge sync backend for Norizon Browser on Cloudflare Workers and D1.
The browser encrypts and authenticates each vault before upload and decrypts it
after download. The relay stores one opaque envelope per vault. It never needs
plaintext vault data or encryption keys.

## Local quickstart

Use Node.js 24.2+ with built-in SQLite. No package install is needed.

```sh
node --test tests/worker.test.mjs
node src/local-server.mjs
```

Wait for `NORIZON_SYNC_READY http://127.0.0.1:8787`. Set `HOST` and `PORT`
to override the defaults. Local data lives in memory and disappears on exit.
Keep the HTTP server on loopback.

## Deploy

Sign in to Cloudflare with Wrangler, then run these commands from the repository root.

```sh
npm ci
npm run typecheck
npx wrangler d1 create norizon-sync
```

Add the returned `database_id = "..."` under `[[d1_databases]]` in
`wrangler.toml`, keeping the binding named `DB`.

```sh
npx wrangler d1 migrations apply norizon-sync --remote
npx wrangler deploy
```

**Storage limit** The relay rejects requests and serialized envelopes over
4 MiB (4,194,304 bytes). [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
each row to 2,000,000 bytes, including metadata. Larger writes can pass local
validation and fail in production with HTTP 500. Supporting the full 4 MiB
requires a different storage layout.

## Protocol

All responses are JSON with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. Timestamps are Unix milliseconds.

- `GET /v1/health` returns `{"ok":true,"service":"norizon-sync","version":"0.0.1"}` without authentication.
- Vault requests use `/v1/vault/<id>` and `Authorization: Bearer <token>`.
  Use independent random 64-character lowercase hexadecimal values for both.
- `GET` returns `{rev, envelope, updated_at}`.
- `PUT` accepts the JSON structure below and returns `{rev, updated_at}`.
  Send `base_rev: 0` to create revision 1. For updates, send the last server
  revision. Each successful write increments it atomically.
- `DELETE` removes the vault and returns `{"deleted":true}`. It requires no revision.

```json
{
  "base_rev": 0,
  "envelope": { "v": 1, "rev": 1, "nonce": "<nonce>", "ct": "<ciphertext>" }
}
```

Both input revisions must be nonnegative safe integers. The envelope revision
belongs to the client and is independent of the server revision. The nonce
must be a nonempty string of at most 64 characters. Ciphertext must be a
nonempty string. Only the four listed envelope fields are stored.

A stale write returns HTTP 409 with `{error: "conflict", rev, envelope}`.
Reconcile the returned envelope locally before retrying against that revision.
For an absent vault the revision is zero and the envelope is null.

Other errors use `{"error":"<code>"}`. Codes include 400 invalid_vault_id or
invalid_body, 401 missing_or_invalid_auth, 403 forbidden, 404 not_found,
405 method_not_allowed, 413 payload_too_large and 500 internal_error.

## Security model

The first successful writer claims a vault. The relay hashes the UTF-8 token
string with SHA-256 and stores only the digest alongside the vault ID,
envelope, revision, byte count and timestamp. Use HTTPS in production and
keep bearer tokens separate from encryption keys. Anyone with the token can
read, replace or delete the encrypted data. A deleted ID can be claimed again.

The relay sees metadata and cannot verify that clients actually encrypted
their input. Clients must verify envelope integrity and handle rollback.
The application does not log headers, tokens or envelopes. Keep request
capture disabled in any surrounding infrastructure.
