description: The sync server's documentation says that setting an S3 bucket turns on cloud backups, but the server never reads the setting, so an operator who follows it has no backups and no warning. Correct the documentation for this release.
files:
  - packages/sync-coordinator/README.md                               # "S3 Durable Storage (Optional)", with its "Local Testing with MinIO" example
  - packages/sync-coordinator/src/service/s3-config.ts                # parseS3ConfigFromEnv: exported, called only by tests
  - packages/sync-coordinator/src/service/coordinator-service.ts      # takes s3Config
difficulty: easy
repro: verified
severity: corruption
likelihood: normal-use
----
# `S3_BUCKET` has no effect on the stock sync server

The README of `packages/sync-coordinator` lists `S3_BUCKET` as "required to enable" durable storage and shows a command line with it. `parseS3ConfigFromEnv` reads those variables, but nothing outside the tests calls it, and `createCoordinatorServer` never passes `s3Config` to `CoordinatorService`.

Checked 2026-12-24 on commits 0bf6ea84c and d6b5a3aa7 and tag v6.4.0: with the `S3_*` variables pointing at a local stand-in for S3, the stock server sent it no request while devices synced, and disk eviction stayed off.

## Scope

This ticket corrects the documentation only. It does not connect the settings to the stock server. Doing that would expose every operator who sets `S3_BUCKET` to two open bugs in restore: `bug-coordinator-stale-snapshot-blocks-store-open` and `bug-restored-sync-server-skips-the-too-old-check`. (A third, the deletion of local copies that were not backed up, was fixed on 2026-12-30.)

## Edge cases & interactions

- A host that builds `CoordinatorService` itself can already use S3, by passing `s3Config`. The README should keep that route and show it, for example with `parseS3ConfigFromEnv()`.
- The `DISK_EVICTION_*` rows and the paragraph on deleting local directories apply only to that route too.
- The MinIO example runs the stock `npx sync-coordinator`, so it cannot work as written.

No test is owed. Verify by reading the README against `createCoordinatorServer` and `CoordinatorService`.

## TODO

- Say at the top of the README's S3 section that the stock server does not read these variables and keeps its data only on local disk, so operators need their own backups.
- Rewrite the section, its table and its MinIO example for a host that constructs `CoordinatorService` with `s3Config`.
- Check the rest of the README and `docs/` for other statements that the stock server backs up to S3.
- Add a `NOTE:` at `parseS3ConfigFromEnv` that it is deliberately not connected to the stock server until the two bugs above are fixed.
