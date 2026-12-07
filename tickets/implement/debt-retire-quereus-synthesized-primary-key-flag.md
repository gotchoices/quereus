---
description: Delete the leftover `TableSchema.synthesizedPrimaryKey` marker (whether a table's primary key was written by the author or filled in by the engine). Lamina, its only outside reader, has stopped reading it.
prereq: feat-relax-declared-primary-key-not-null
files:
  - packages/quereus/src/schema/table.ts (~44-67 `TableSchema.synthesizedPrimaryKey`; ~1193-1206 `findPKDefinition`'s `@returns` doc; ~1226-1257 the two return sites carrying `synthesized`)
  - packages/quereus/src/schema/manager.ts (~1710-1748 `buildColumnSchemas`' `synthesizedPk` return field; ~1966 and ~2025 — the two `synthesizedPrimaryKey:` assignments)
  - ../sitecad/lamina/packages/lamina-quereus/src/engine-schema-slot-guard.ts (`TABLE_SLOT_ALLOWLIST` entry for the field — Lamina's side, stale but harmless once the field is gone)
difficulty: medium
---

# Delete `TableSchema.synthesizedPrimaryKey`

Decided Nathan Allan, 2026-12-06: done — Lamina's side has landed. Lamina (`789fdef54`) no longer reads the field: `rejectSynthesizedKeyWidening` was deleted (Lamina `debt-retire-add-column-key-widening`) and the read in `quereus-ast-translators.ts` is gone. The only mention left in Lamina's source is an entry in `engine-schema-slot-guard.ts`'s `TABLE_SLOT_ALLOWLIST` saying it deliberately does not carry the field; after this change that entry is stale but harmless (it allows a key, it does not require one). Prereq `feat-relax-declared-primary-key-not-null` has landed (pruned).

Nothing in this repo reads the field outside its own plumbing: `packages/quereus/src/schema/table.ts` (~77 the field, ~1576 a comment) and `packages/quereus/src/schema/manager.ts` (~1997 doc, ~2259 and ~2317 the assignments). Line numbers above in `files:` predate this; locate by name.

## The change

- Delete `TableSchema.synthesizedPrimaryKey` and its doc block (including its `NOTE:` about
  the lamina consumer).
- Delete the `synthesizedPk` field from `buildColumnSchemas`' return type and value in
  `schema/manager.ts`, and both `synthesizedPrimaryKey:` assignments (in
  `buildTableSchemaFromAST` and `buildLogicalTableSchema`).
- Delete `findPKDefinition`'s `synthesized` return member from its type and both return
  sites, and rewrite the `@returns` doc paragraph that explains it. Check first that nothing
  reads it — after `feat-relax-declared-primary-key-not-null` lands, its only remaining
  reader is the `synthesizedPk` plumbing above.
- Rewrite the block comment above `findPKDefinition`'s synthesized return, and
  `TableSchema.primaryKeyDefinition`'s neighbouring docs, so none of them describes a
  distinction that no longer exists.
- `yarn build`, `yarn test`, `yarn lint`. No Lamina build is needed: Lamina no longer reads the field.
