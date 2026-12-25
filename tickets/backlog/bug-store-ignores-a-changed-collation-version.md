description: When an app changes how a custom sort order or function works and raises its version number as documented, stored tables keep their old index entries, so searches miss existing rows and duplicates are accepted without any warning.
architecture: docs/usage.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts        # rehydrateCatalog
  - packages/quereus-store/src/common/store-module-catalog.ts            # catalog entry: does not record versions
  - docs/usage.md                                                        # the `version` option of collations and functions
difficulty: medium
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: Few apps change a collation after shipping data that depends on it, and other databases leave re-indexing after a collation change to the operator.
----
# A new collation version is not compared with the one the stored keys were built with

`docs/usage.md` tells hosts to change `version` whenever a collation's comparator or normalizer, or a function's output, changes. The store builds primary keys and index entries from a collation's normalizer, but it neither saves the version nor compares it at reopen.

## Reproduction (2026-12-24, in-memory provider, commits 0bf6ea84c and f3ed2e78f, and tag v6.4.0)

Store a table whose key and UNIQUE column use a custom collation at version 1. Reopen with a changed normalizer at version 2. `rehydrateCatalog` reports no error and no warning. A lookup by key misses a row that a scan finds, and a duplicate key and a duplicate UNIQUE value are both accepted. With version 1 registered again, the same steps are correct.

The registered version is also not compared for functions used in stored views, partial indexes or generated columns. That was read, not run.

## Expected

At reopen, a stored structure built with a different version is rebuilt, or the table is refused with an error that names the collation. If two existing rows become equal under the new version, the user has to be told, since neither can be dropped silently. If the decision is that hosts must rebuild themselves, `docs/usage.md` should say so where it describes `version`.
