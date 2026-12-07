---
description: Deleted the leftover marker on table schemas that recorded whether a table's primary key was written by the author or filled in by the engine; nothing reads it any more.
files:
  - packages/quereus/src/schema/table.ts (`TableSchema` — field removed after `primaryKeyDefaultConflict`; `findPKDefinition` — return type, both return sites, `@returns` doc, fallback comment)
  - packages/quereus/src/schema/manager.ts (`buildColumnSchemas` return type/value; `buildTableSchemaFromAST` and `buildLogicalTableSchema` destructure + object literal)
  - ../sitecad/lamina/packages/lamina-quereus/src/engine-schema-slot-guard.ts (`TABLE_SLOT_ALLOWLIST` entry for the field — Lamina's side, out of this repo, now stale but harmless)
---

# Review: delete `TableSchema.synthesizedPrimaryKey`

Decided Nathan Allan, 2026-12-06: done — Lamina (`789fdef54`) no longer reads the field; its only remaining mention is a stale-but-harmless `TABLE_SLOT_ALLOWLIST` entry.

## What changed

A pure deletion; no behaviour changes.

- `TableSchema.synthesizedPrimaryKey` and its doc block (including the `NOTE:` naming the Lamina consumer and the pointer to the old `tickets/blocked/` copy of this ticket) are gone.
- `findPKDefinition` no longer returns `synthesized`. Its `@returns` doc now says that with no declared key the list covers every column in declaration order — the same key as writing that clause out — and that `defaultConflict` is undefined in that case too. The comment above the fallback return now says nothing records that the key was filled in rather than declared (canonical DDL names it, and it rehydrates as declared). The all-columns fallback itself, and its `warnLog`, are unchanged.
- `buildColumnSchemas` no longer returns `synthesizedPk`; both callers stopped destructuring it and stopped writing `synthesizedPrimaryKey:` onto the schema.
- `TableSchema.primaryKeyDefinition`'s own doc never described the distinction, so it was left as is.

Before deleting, confirmed by repo-wide grep that `findPKDefinition`'s only reader of `synthesized` was `buildColumnSchemas`, and that `synthesizedPrimaryKey` / `synthesizedPk` appeared nowhere else (no docs, no other packages, no tests). The other `findPKDefinition` caller (`test/view-mv-ddl-persistence.spec.ts:612`) destructures only `pkDef`.

## Validation

- `yarn build` — clean.
- `yarn test` — all workspaces green (quereus: 11257 passing, 23 pending; no failures anywhere).
- `yarn lint` — clean (quereus's eslint + test-file `tsc` pass included).

## Tests

None added: this removes a field and a return member, and the type checker already fails any leftover reader. Existing no-PK coverage (`test/no-pk-nullability.spec.ts`, `test/table-ddl-round-trip.spec.ts`, `test/logic/43.3-nullable-primary-key.sqllogic`) exercises the fallback key path that remains.

## For the reviewer

- Lamina's `engine-schema-slot-guard.ts` still lists the field in `TABLE_SLOT_ALLOWLIST`. It permits a key rather than requiring one, so it is harmless, but Lamina may want to drop the line on its next pass; that is outside this repo.
- Unrelated stale reference noticed: `tickets/backlog/debt-oversized-source-files.md` lists a function `isSynthesizedAllColumnsKey` in `table.ts` that does not exist in the tree. Not touched here.
- `buildColumnSchemas`' return type still spells two types with inline `import('...')` type expressions (pre-existing, against the repo's "no inline `import()`" rule). Left alone to keep this diff a deletion; easy to tidy if the reviewer wants it.
