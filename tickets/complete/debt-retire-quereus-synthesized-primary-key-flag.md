---
description: Deleted the leftover marker on table schemas that recorded whether a table's primary key was written by the author or filled in by the engine; nothing reads it any more.
files:
  - packages/quereus/src/schema/table.ts (`TableSchema` — field removed; `findPKDefinition` — return type, both return sites, `@returns` doc, fallback comment)
  - packages/quereus/src/schema/manager.ts (`buildColumnSchemas` return type/value; `buildTableSchemaFromAST` and `buildLogicalTableSchema` destructure + object literal)
  - ../sitecad/lamina/packages/lamina-quereus/src/engine-schema-slot-guard.ts (`TABLE_SLOT_ALLOWLIST` entry for the field — Lamina's side, out of this repo, now stale but harmless)
---

# Complete: delete `TableSchema.synthesizedPrimaryKey`

Decided Nathan Allan, 2026-12-06: done — Lamina (`789fdef54`) no longer reads the field; its only remaining mention is a stale-but-harmless `TABLE_SLOT_ALLOWLIST` entry.

## What changed

A pure deletion with no behaviour change (`ticket(implement): debt-retire-quereus-synthesized-primary-key-flag`):

- `TableSchema.synthesizedPrimaryKey` and its doc block are gone.
- `findPKDefinition` no longer returns `synthesized`. Its `@returns` doc and the comment above the all-columns fallback now say the fallback key is the same key as writing the clause out, and that nothing records the difference.
- `buildColumnSchemas` no longer returns `synthesizedPk`; both callers stopped reading it and writing the field.

## Review findings

- **Leftover readers** — grep across all packages, tests and docs for `synthesizedPrimaryKey`, `synthesizedPk`, `synthesized:`: none remain. The type checker would catch any.
- **Docs** — `docs/schema.md` (§ Primary-key nullability, § canonical DDL "Every primary key emits its clause") already states the undeclared all-columns key and a declared one produce identical schemas and DDL; nothing there described the flag, so no change needed. `docs/lens-prover.md` mentions the "synthesized all-columns key" as a concept, not the field; still accurate.
- **Fixed inline** — `buildColumnSchemas`' return type spelled `PrimaryKeyColumnDefinition` and `ConflictResolution` via inline `import('...')` types (against the repo's no-inline-`import()` rule). Moved both to the file's top-level `import type` / `type` imports in `packages/quereus/src/schema/manager.ts`.
- **Fixed inline** — `tickets/backlog/debt-oversized-source-files.md` listed a nonexistent function `isSynthesizedAllColumnsKey` among `table.ts`'s key resolvers; removed the name.
- **Tests** — none added or cut: the change removes a field, which the type checker fully covers; existing no-PK coverage (`test/no-pk-nullability.spec.ts`, `test/table-ddl-round-trip.spec.ts`, `test/logic/43.3-nullable-primary-key.sqllogic`) still exercises the fallback path.
- **Error handling, resource cleanup, performance** — not applicable: no runtime logic changed.
- **Out of repo** — Lamina's `TABLE_SLOT_ALLOWLIST` still names the field; it permits rather than requires a key, so it is harmless. Left for Lamina.
- **Validation** — `yarn build` clean; `yarn workspace @quereus/quereus run lint` (eslint + test-file tsc) clean; quereus tests 11257 passing, 23 pending, 0 failing. Implement stage ran the full `yarn test` green; the review edits are type-import-only.
