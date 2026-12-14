# Latest official Tower export

This function is additive: it uses only the new
`cloud-saves/tracker_latest_export` collection. Never run a database reset,
collection replacement, migration, purge or historical cleanup for this feature.

## Retention and access

* Explicit `fullExportBackup: true` is required in the uploader; default is false.
* Authenticated function `tower-latest-export` resolves the caller with the
  platform-injected JWT. It ignores any client-supplied user/document ID.
* One document ID equals the authenticated tracker user ID, across devices.
* Collection permissions are empty; document security is enabled. The document
  grants only `read("user:OWNER")`. Clients cannot create extra slots or write.
* The function uses transactions with a read in that transaction, conflict
  retries and an export timestamp comparison. Failed commits preserve the prior
  export. Retries with identical bytes do not rewrite it; older exports are skipped.
* Original bytes are gzip/base64 encoded without reserializing JSON. SHA-256,
  byte length, export timestamp, game build and upload time accompany the payload.
* No Storage bucket or export history is created. Turning the switch off stops
  further uploads; it does not delete the retained copy.

## Deployed schema (2026-12-10)

Database: existing `cloud-saves`; new collection: `tracker_latest_export`.
Document security true, permissions `[]`, enabled true.
Required attributes: payload string(1000000), sha256 string(64),
exportedAt string(32), uploadedAt string(32), bytes integer, gameVersion integer.
Appwrite automatically stores the large string as an appropriate text column.

New function `tower-latest-export`, execute `["users"]`, timeout 60 seconds,
scopes `["documents.read", "documents.write"]`. No schedule/events, no static API
key or secret variables. Verified Appwrite 1.9.5 transaction support.
The server exposes Node 16 only, so this function uses built-in verified HTTPS,
crypto and zlib, with no external runtime dependencies.

Deploy only `index.mjs`, `retention.mjs`, `appwrite-rest.mjs`, and `package.json`.
Entrypoint `index.mjs`, build `echo No build required`. Do not deploy node_modules
or local receipts. A future deployment must preserve the fixed collection and
transaction semantics. Test against the installed server, not SDK assumptions.

## Local operation

For unattended Macs, a dedicated application launcher can retain the macOS
Full Disk Access grant across bridge process restarts. See
[`../../installer/macos-export-bridge/README.md`](../../installer/macos-export-bridge/README.md).
`ADB_BRIDGE_TOWER_EXPORT_PATH` can pin a user-verified official export location
without broad container discovery. Never copy account sessions into source,
logs or another computer.

Polling defaults to 1800 seconds. Native directory writes do not trigger extra
uploads between polls. Upload now remains immediate. It only reads the official
export the game already wrote; it does not force the game to create an export.
Report filters and tournament replacement remain user preferences. All existing
tracker collections remain intact.

Download the retained export using this computer's own linked tracker account:

    node scripts/download-latest-tower-export.mjs /absolute/new/file.json

It checks the recorded size and SHA-256 before writing, and refuses to overwrite
an existing local file. For another host, use its own authorized tracker session;
do not transfer the Mac's bridge session or Appwrite administrator credentials.

## Verification

    node --test test/latest-export.test.mjs test/plugin-settings.test.mjs test/save-watcher.test.mjs test/tower-export-only.test.mjs test/run-history-pagination.test.mjs
    npm run lint
    npm run lint:syntax

Local private receipts are under `~/.adb-bridge/`, outside this repository.
