description: The sync server's documentation said that setting an S3 bucket turns on cloud backups, but the server never reads the setting. The documentation now says so, tells operators to make their own backups, and shows how to build a server that does use S3.
files:
  - packages/sync-coordinator/README.md                               # "S3 Durable Storage (Optional)"
  - packages/sync-coordinator/src/service/s3-config.ts                # NOTE at parseS3ConfigFromEnv
  - docs/sync-coordinator.md                                          # § Cloud Storage and Local Copies
  - docs/sync.md                                                      # § Snapshot wire-format version, operator note
difficulty: easy
repro: verified
severity: corruption
likelihood: normal-use
----
# What changed

Documentation and one code comment; the stock server behaves as before and does not use S3.

- The README's S3 section opens with a warning that `npx sync-coordinator` and `createCoordinatorServer` ignore the variables and need the operator's own backups. It names the two open restore faults and gives a complete example host, `sync-host.mjs`, that passes `s3Config` to `CoordinatorService`. The table and the MinIO example refer to that host.
- `docs/sync-coordinator.md` and `docs/sync.md` say that their S3 text applies only to such a host.
- A `NOTE:` at `parseS3ConfigFromEnv` says why it is not connected to the stock server, and when to revisit.

## Review findings

**Checked**

- Read the implement diff against `createCoordinatorServer`, the command-line entry point, `CoordinatorService`, `StoreManager` and the package exports. The statements about the variables, their defaults and disk eviction match the code. `DISK_EVICTION_ENABLED=true` without `s3Config` deletes nothing, because no eviction callback is set.
- Ran the README example, extracted from the file, against a local HTTP stand-in for S3. This covered two gaps in the handoff: a WebSocket handshake is acknowledged (after the host looks for the database in the bucket), and `SIGTERM` with that client connected closes the socket and ends the process with code 0. The signal was raised inside the process, since Windows cannot deliver it from outside.
- `sync-coordinator` build and typecheck are clean, its 166 tests pass, and `yarn lint` and `yarn docs:check` pass.
- Searched `docs/` and the package READMEs for other uses of the S3 settings; none claims that the stock server uses S3.

**Found and fixed (minor)**

- Nothing told whoever fixes the two restore bugs that the README's fault list and the `NOTE:` depend on them. Both `bug-coordinator-stale-snapshot-blocks-store-open` and `bug-restored-sync-server-skips-the-too-old-check` now have a closing section that says so.

**Major findings / new tickets**: none. The change has no behaviour, and the restore faults already have tickets.

**Tripwires**: the existing `NOTE:` at `parseS3ConfigFromEnv` (connect the settings once both bugs are fixed). No new one.

**Left as is**

- The stock server prints nothing when `S3_BUCKET` is set. The original ticket limited the work to documentation, and the README says "without a warning".
- The example repeats the setup of `createCoordinatorServer`, which has no `s3Config` option. Adding one would be the connection that was deliberately postponed.
- No test was added: there is no new behaviour to pin.

**Not verified**: a real MinIO or AWS bucket, `npm install` in an empty project, and restoring from a copied `SYNC_DATA_DIR`.
