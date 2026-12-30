description: The sync server's documentation said that setting an S3 bucket turns on cloud backups, but the server never reads the setting. The documentation now says so, tells operators to make their own backups, and shows how to build a server that does use S3.
files:
  - packages/sync-coordinator/README.md                               # "S3 Durable Storage (Optional)"
  - packages/sync-coordinator/src/service/s3-config.ts                # NOTE at parseS3ConfigFromEnv
  - docs/sync-coordinator.md                                          # § Cloud Storage and Local Copies
  - docs/sync.md                                                      # § Snapshot wire-format version, operator note
  - packages/sync-coordinator/src/server/server.ts                    # createCoordinatorServer: unchanged, the example host mirrors it
difficulty: easy
repro: verified
severity: corruption
likelihood: normal-use
----
# What changed

Documentation and one code comment. The stock server behaves as before: it does not use S3.

- **README, S3 section.** It opens with a warning that `npx sync-coordinator` and `createCoordinatorServer` ignore the variables, keep data only on local disk, and need the operator's own backups. The heading is unchanged because `docs/sync.md` links to it.
- **README, "A Host with S3".** A new complete example, `sync-host.mjs`, constructs `CoordinatorService` with `parseS3ConfigFromEnv()` and stops if `S3_BUCKET` is missing. The variable table, the `DISK_EVICTION_*` rows, the local-copy paragraphs and the MinIO example now refer to such a host.
- **README, open faults.** The section names the two open restore bugs in plain words, since they affect these hosts today, and says that `DISK_EVICTION_ENABLED=false` makes restores rarer.
- **`docs/sync-coordinator.md` and `docs/sync.md`.** Each states that its S3 text applies only to a host with `s3Config`. The other S3 mentions in `docs/` (`sync-protocol.md`, `sync-transactions.md`, `sync-unknown-tables.md`) are conditional or describe a restore, and were left alone.
- **`NOTE:` at `parseS3ConfigFromEnv`.** It says why the function is not connected to the stock server, and when to revisit.

# Checked

- The example was extracted from the README and run against a small local HTTP stand-in for S3, with one change posted over HTTP. The host uploaded one batch and one snapshot. The stock CLI with the same variables accepted the change and sent S3 no request. The host without `S3_BUCKET` exited with the error.
- `sync-coordinator` typecheck and build are clean; its 166 tests pass. `yarn docs:check` passes.

No test was added; the ticket owes none.

# Gaps

- Not run: a real MinIO or AWS bucket, the `npm install` line in an empty project, the example's WebSocket route, and its signal handler.
- The example repeats the setup of `createCoordinatorServer`, because that function has no `s3Config` option. A change to the setup there has to be copied to the README.
- The backup advice (stop the server, copy `SYNC_DATA_DIR`) comes from how the data is stored; no backup was restored to test it.
- The stock server still prints no warning when `S3_BUCKET` is set. The ticket limited the work to documentation.
- No ticket exists for connecting the settings once both bugs are fixed; only the `NOTE:` records it.
