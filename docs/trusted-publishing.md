# Trusted npm Releases

The maintained npm package is `adb-bridge`, from `TmRxJD/adb-bridge`.
`tracker-bridge`, `local-adb-bridge` and `cifi-bridge` remain compatibility shims;
this release does not publish or rename them.

## Validate Before Publishing

Run **Release** (`.github/workflows/release.yml`) with the exact manifest version
and leave **Publish to npm** unchecked. The hosted workflow validates the package,
installs its exact archive, verifies the uploader and audits production dependencies.
It uploads `verified-bridge-package` and reports its SHA-512 integrity.

Deliberate npm publication uses the same workflow with **Publish to npm** checked,
from `main` only, with the exact manifest version. The separate `npm-publish` job
uses the `npm-publish` environment, hosted Ubuntu, Node 22 and npm 11.15.0. Only
that job receives `id-token: write`; it rejects npm write-token environment
variables. It publishes the validated archive without running scripts again and
checks both registry metadata and freshly downloaded bytes. An existing identical
version is verified, never overwritten.

## Owner Setup

Configure only the approved direct-and-staged npm Trusted Publisher for package `adb-bridge`,
GitHub owner `TmRxJD`, repository `adb-bridge`, workflow `release.yml`, environment
`npm-publish`. Do this only after the hosted dry-run is green and a real release
is ready. A newly configured publisher must be used within npm's activation window.

The owner approved direct and staged publishing for this exact identity. A future
CLI trust configuration must explicitly include `--allow-publish` and
`--allow-stage-publish`; verify both stored permissions before publication. Do not
grant dist-tag administration. Do not change old tokens, unrelated
publishers, permanent two-factor authentication, or repository visibility.

The named GitHub environment alone does not prove required-reviewer enforcement.
Check the actual environment controls before relying on them as an approval gate.
This document does not configure trust or grant permissions.

## Installer Releases

The `v<version>` tag continues to build Windows, macOS and Linux installers and
attach the existing stable download filenames. A tag does **not** publish to npm;
run the deliberate manual npm publication first and verify its registry bytes,
then create the matching installer tag under the normal release approval.
The special frozen `v0.7.1` artifact promotion remains unchanged.

Version 0.7.2 changes release documentation and validation only. Bridge protocol,
runtime source, dependency versions, installer sources, update behavior and
compatibility-shim ranges are unchanged.
