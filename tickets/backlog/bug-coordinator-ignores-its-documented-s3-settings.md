description: The sync server's documentation says that setting an S3 bucket turns on cloud backups, but the server never reads the setting, so an operator who follows it has no backups and no warning.
files:
  - packages/sync-coordinator/README.md                               # "S3 Durable Storage (Optional)"
  - packages/sync-coordinator/src/service/s3-config.ts                # parseS3ConfigFromEnv: exported, called only by tests
  - packages/sync-coordinator/src/service/coordinator-service.ts      # takes s3Config
difficulty: easy
repro: verified
severity: corruption
likelihood: normal-use
tradeoffs: Turning the feature on in the stock server exposes its users to the open restore and eviction bugs, so correcting the README may be the better first step.
----
# `S3_BUCKET` has no effect on the stock sync server

The README of `packages/sync-coordinator` lists `S3_BUCKET` as "required to enable" durable storage and shows a command line with it. `parseS3ConfigFromEnv` reads those variables, but nothing outside the tests calls it, and `createCoordinatorServer` never passes `s3Config` to `CoordinatorService`.

Checked 2026-12-24 on commits 0bf6ea84c and d6b5a3aa7 and tag v6.4.0: with the `S3_*` variables pointing at a local stand-in for S3, the stock server sent it no request while devices synced, and disk eviction stayed off.

## Expected

Setting `S3_BUCKET` enables backups as documented, or the README says that only a host which constructs `CoordinatorService` itself can use them.

If it is turned on, three other tickets start to affect stock servers and should be fixed first: `bug-coordinator-stale-snapshot-blocks-store-open`, `bug-coordinator-deletes-changes-it-never-backed-up` and `bug-restored-sync-server-skips-the-too-old-check`.
