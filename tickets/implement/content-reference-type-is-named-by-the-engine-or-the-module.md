description: A table column that holds a short reference to large content kept outside the row can only be declared with a type name that each storage plugin invents for itself, so the same table definition does not work on another plugin. Give the engine one standard name for such a column.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/types/content-reference-type.ts   # NEW: the standard type, modelled on types/json-type.ts
  - packages/quereus/src/types/registry.ts                 # BUILTIN_LOGICAL_TYPES (l.54-70) — add it there, see edge case 9
  - packages/quereus/src/index.ts                          # the type-system export block (l.198-215)
  - packages/quereus/test/content-reference-column-gate.spec.ts  # the two fixture modules (store-less / with-store) the new cases use
  - docs/module-content-store.md                           # SPEC — already written, § Declaring a reference type
  - docs/types.md                                          # l.1148, the one sentence on contentReference; 35 words from the cap
  - packages/quereus/src/schema/content-reference-gate.ts  # the existing DDL gate the new type reaches, unchanged
  - packages/quereus/src/planner/analysis/comparison-collation.ts  # pkKeyCollationName (l.461) — why BINARY keys follow from the flags
----

Decided `Nathan Allan, 2026-12-13`: option B — the engine also registers one standard type name; each store still defines and checks its own reference format. (The recommendation had been option A, the engine naming nothing; it was declined.)

`docs/module-content-store.md` was updated under that decision and is now the specification: § Declaring a reference type describes the standard type `contentref` and a module's own type side by side, § What the engine adds lists it, § Current limitations says what it does and does not promise, and § Rejected alternatives records the two declined designs. **This ticket makes the code match a document that already says what to build.** Do not re-derive the design; if something in the doc is wrong, fix the doc and say so in the handoff.

## What to build

A built-in logical type, `contentref`, in a new file `packages/quereus/src/types/content-reference-type.ts` (a satellite of the core types, as `json-type.ts` and `temporal-types.ts` are):

```typescript
export const CONTENT_REFERENCE_TYPE: LogicalType = {
	name: 'contentref',
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	validate: v => v === null || typeof v === 'string',
};
```

Every absent member is deliberate, and the type's doc comment should say why:

- **No `parse`** — a number, a blob or a JSON document written to the column must raise `StatusCode.MISMATCH` from `validateValue`, not be stringified into something reference-shaped. (`validateAndParse` in `types/validation.ts` parses first and validates second; with no `parse` the value reaches `validate` untouched.)
- **No `collationAware`, no `isTextual`** — `pkKeyCollationName` then hard-codes `'BINARY'` for the column, so a reference primary key or index member keys byte for byte whatever the table's key collation is. The engine is given no reference grammar, so it assumes the strictest: two references differing only in case are two references.
- **`supportedCollations: []`** — `validateCollationForType` (`schema/table.ts:557`) then refuses any non-BINARY `collate` on the column.
- **No `version`** — see edge case 9.
- **No `compare`** — the generic storage-class plus BINARY comparison is already this type's semantic order, so `semanticOrdering` stays unset and the cheaper generic comparators are used. Add one only if a reason appears.

Register it by adding it to `BUILTIN_LOGICAL_TYPES` in `types/registry.ts` (not with a bare `types.set`, and not as an alias of an existing type), and export `CONTENT_REFERENCE_TYPE` from `packages/quereus/src/index.ts` beside `JSON_TYPE`.

## Edge cases & interactions

How each is verified is stated; most are not tests (see *Tests* below).

1. **Misdeclaration cannot ship.** `TypeRegistry`'s constructor registers every member of `BUILTIN_LOGICAL_TYPES`, and `registerType` runs `assertValidContentReferenceDeclaration`, which throws unless `physicalType` is TEXT. A wrong physical type therefore fails on the first import of the engine, in every test. *By construction — no test.*
2. **A reference column still needs a store.** `create table t (c contentref)` on a module with no `getContentStore` must be refused by the existing gate with `StatusCode.UNSUPPORTED`, naming the column, the type `'contentref'` and the module. *Test — the store-less fixture in `content-reference-column-gate.spec.ts`.*
3. **And is accepted where there is one.** The same declaration on the with-store fixture must succeed, and the column must then read and write as ordinary text. *Test — same spec, with-store fixture.*
4. **The stock memory module has no store today**, so `create table t (c contentref)` on a plain `new Database()` is refused. Do **not** pin that in a test: `content-store-for-memory-tables` gives the memory module a store and will flip it. The spec's fixtures are built from a fixed member list precisely so they stay store-less — use them. *By inspection.*
5. **`collate nocase` on a reference column** is refused by `validateCollationForType` ("type supports no collation other than BINARY"). An *index* member's collation is not gated there (`SchemaManager.buildIndexSchema` normalizes it with no type gate), which is why `pkKeyCollationName`'s hard-coded BINARY is the real guarantee rather than a backstop — the comment at `comparison-collation.ts:440-456` already explains this for `json` and the temporals, and this type joins that set. *By inspection of both sites.*
6. **Store-side key encoding must agree.** `resolvePkKeyCollations` in `@quereus/store` (`common/pk-key-resolution.ts`) mirrors `pkKeyCollationName`; confirm it reaches BINARY for a type with `physicalType: TEXT`, `isTextual` unset and `collationAware` unset, so a persisted reference key and the engine's comparator cannot disagree. If it does not, that is a real defect — report it in the handoff rather than working around it. *By inspection.*
7. **`cast(x as contentref)`.** `castCanYieldNull` (`types/cast-semantics.ts:147`) is identity-based on TEXT/BLOB, so this type counts as "can yield null": casting a non-text value yields NULL under the lenient cast semantics rather than erroring. That is the wanted behaviour — a cast must not fabricate a reference — and casting text is a no-op that changes only the announced type. *By inspection; note it in the type's doc comment.*
8. **Nothing in planning or execution reads `contentReference`.** The only reader stays `schema/content-reference-gate.ts`. Adding a built-in that sets the flag must not add a second reader. *By inspection — grep `contentReference` after the change.*
9. **Derivation stamps.** `isBuiltinLogicalType` is identity-based over `BUILTIN_LOGICAL_TYPES`, and `derivation-stamp.ts:150` skips built-in types. Membership in that array is therefore what lets a maintained table over a `contentref` column keep its stamp with no `version` on the type; a type registered outside the array would make every such table recompute its rows on every open. *By inspection.*
10. **A schema that already said `contentref`** resolved by affinity to BLOB before this change (the name matches no affinity keyword, so it hit the BLOB fallback). After it, the same DDL yields a reference column and is refused on a module with no store. Backwards compatibility is not a constraint yet; name the change in the handoff.
11. **Nothing refuses re-registration.** `db.registerType({ name: 'contentref', … })` replaces the built-in for every `Database` in the realm, with only the registry's existing overwrite warning. The doc reserves the name; the engine does not enforce it, because built-in names are not protected generally and protecting one of them arbitrarily is worse than documenting it. Record that as a tripwire `NOTE:` at the type's site: if a module is ever found shipping its own definition under this name, make `registerType` refuse replacing a built-in reference type.
12. **Nothing enumerates the registered set exactly.** `test/type-system.spec.ts:103` only asserts `getTypeNames()` *includes* given names. Confirm no other spec, and no UI or extension completion list, enumerates the full set. *By grep.*
13. **The isolation wrapper, change capture and sync** see a reference column as the text it is; nothing there changes.
14. **`docs/types.md` is 35 words from the 12,000-word cap with no ratchet entry.** Its one sentence about `contentReference` (l.1148) must be **edited in place** to name the built-in `contentref`, at a net word change of zero or less — not extended, and no new § Special Types entry. `node scripts/check-docs.mjs` is the gate; it must stay green, notices included.

## Tests

Two cases, both in the existing `packages/quereus/test/content-reference-column-gate.spec.ts`, which already has the store-less and with-store fixtures and a `refusal` helper:

- the built-in name on the store-less fixture is refused with `StatusCode.UNSUPPORTED` (edge case 2);
- the built-in name on the with-store fixture is accepted, and a row round-trips through the column (edge case 3).

Together they are the only end-to-end proof that the type is registered, is TEXT, carries the flag, and reaches the gate — one behaviour, two sides. Nothing else gets a test: the flag-and-physical-type pairing is enforced at import by the registry (1), the collation and key decisions are made by shared helpers already covered for `json` and the temporals (5, 6), and `validate` cannot be exercised through SQL at all until a built-in module has a store, because no table can carry the column before then (4).

## TODO

- Read `docs/module-content-store.md` § Declaring a reference type — it is the spec for this change.
- Add `packages/quereus/src/types/content-reference-type.ts` with `CONTENT_REFERENCE_TYPE`, doc-commenting why `parse`, `compare`, `collationAware`, `isTextual` and `version` are absent, and carrying the tripwire `NOTE:` from edge case 11.
- Add it to `BUILTIN_LOGICAL_TYPES` in `types/registry.ts`.
- Export `CONTENT_REFERENCE_TYPE` from `packages/quereus/src/index.ts`.
- Check `resolvePkKeyCollations` in `@quereus/store` agrees with `pkKeyCollationName` for this type (edge case 6).
- Grep `contentReference` to confirm the gate is still its only reader (edge case 8).
- Edit the `contentReference` sentence in `docs/types.md` to name the built-in, at a net word change of zero or less.
- Add the two cases to `content-reference-column-gate.spec.ts`.
- `node scripts/check-docs.mjs`, then `yarn build`, `yarn lint`, `yarn test` from an uppercase-drive cwd (`C:\Projects\quereus`).
