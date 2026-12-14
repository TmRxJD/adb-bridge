# December Mac bridge review

Review-only integration candidate based on `793e6006f16a0dda491471295575b273657a4197`.
No version bump, release, cloud deployment or live service changes accompany this branch.

## Scope

- Poll official exports every 1800 seconds by default, including native saves;
  frequent file writes do not override that cadence. Retry unsuccessful uploads.
- Translate legacy filter patches before merging modern defaults, preserving
  the user's farming threshold and the tournament exception. No global 1000-wave
  default is imposed: filtering remains the user's saved preference.
- Read all existing report pages and all canonical dedup aliases, including
  tombstones, before writing; abort if any page fails.
- Default-off full official export backup, scoped to the linked account. A
  separate authenticated Appwrite function retains one owner-readable slot per
  person transactionally and rejects stale replacements. Original bytes remain
  lossless; account switching clears consent. No existing report data cleanup.
- Optional explicit official-export path and source-only macOS application
  launcher recipe. Launcher source generalizes the original fixed local entry
  path; no private paths, local settings, sessions, saves or binaries are included.

The running Mac uses the original modified checkout, not this review worktree.
Copied runtime changes match that checkout; backend docs were sanitized and the
launcher is a portable recipe rather than an installer. Windows routing and any
joint release/version/package work remain integration responsibilities.

## Verification

- Focused regressions: **55/55 pass** (export filtering, settings migration,
  tournament selection, report pagination, latest-export retention, watcher and
  official-export-only handling).
- Full suite: **164/169 pass**. The same five failures reproduce on the unchanged
  upstream base: two ADB isolation tests discover the host's installed ADB; three
  native discovery tests compare `/var` fixture paths with `/private/var` realpaths.
  These failures were not suppressed or patched in this scoped candidate.
- ESLint and syntax/import checks pass.
- Portable launcher compiles with warnings treated as errors; child exit status
  and SIGTERM forwarding verified using synthetic executables only.
- Previously deployed local launcher retained Full Disk Access across process
  restarts and read/uploaded official exports. No reboot test was performed.

Synthetic tests use installed dependencies; no account session, game process,
production API or cloud database is needed for these checks. The review branch
contains backend source/schema documentation only; it must not auto-deploy or
reprovision the already-existing collection during integration.
