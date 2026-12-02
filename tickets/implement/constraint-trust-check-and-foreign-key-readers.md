description: Let the engine record, for each CHECK and each foreign key, that the rows stored now are not known to satisfy it, and make the query optimizer rely only on the ones that are known to hold. Nothing marks a constraint this way yet except a host; later tickets make the engine mark its own unchecked writes.
prereq: constraint-trust-not-null-state-per-column
architecture: docs/module-capabilities.md#constraint-verification-state
difficulty: medium
files:
  - packages/quereus/src/schema/table.ts (`RowConstraintSchema` ~:1148, `ForeignKeyConstraintSchema` ~:1284)
  - packages/quereus/src/schema/constraint-verification.ts (`ConstraintVerificationChange`, `columnsAfterVerificationChange` — generalize)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification` ~:1063, `commitCatalogOnlyTableSwap` ~:1025, `getReferencingForeignKeys`)
  - packages/quereus/src/planner/util/ind-utils.ts (`lookupCoveringFK` ~:103 loop ~:123, `seedTableForeignKeyInds` ~:207 loop ~:217, `permitsOrphans` ~:67)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`getCheckExtraction` ~:53, `getTrustedCheckExtraction` ~:91)
  - packages/quereus/src/func/builtins/schema.ts (`table_info` ~:200, `foreign_key_info` ~:291, `check_constraint_info` ~:435)
  - packages/quereus/src/schema/catalog.ts (`catalogConstraints` ~:390 — confirm field-picking, no change expected), packages/quereus/src/schema/schema-hasher.ts
  - packages/quereus/test/constraint-verification.spec.ts
  - docs/module-capabilities.md (§ Constraint verification state, surface rows :57-58), docs/invariants.md (OPT-059), docs/optimizer-fd.md (§ Inclusion Dependency Tracking, § Check-derived contributions), docs/functions.md (the three TVFs)
----
First implement step of `constraint-trust-check-and-foreign-key-state` (planned 2026-12-02; direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). The prereq built this for NOT NULL (`ColumnSchema.notNullUnverified`, `SchemaManager.setConstraintVerification`, and the guarantee that a change drops every plan that relied on the old state). This ticket extends the same state to CHECK and foreign-key constraints and switches the two places that grant trust. It does not make the engine mark anything; the follow-ups do: `constraint-trust-marks-unchecked-dml-writes`, `constraint-trust-marks-unchecked-maintenance-writes`, `constraint-trust-alter-carries-and-marks-state`.

## The state

```ts
interface RowConstraintSchema {        // CHECK
	// ...existing fields
	/** The rows stored now are not known to satisfy this CHECK. Absent ⇒ verified. */
	readonly unverified?: true;
}
interface ForeignKeyConstraintSchema {
	// ...existing fields
	/** The child rows stored now are not known to each have a parent. Absent ⇒ verified. */
	readonly unverified?: true;
}
```

Same meaning and exclusions as `ColumnSchema.notNullUnverified`: a fact about one install's stored rows. Never in generated DDL, the catalog comparison (`catalogConstraints` builds from picked fields — confirm), the schema hash, anything `apply schema` compares, or anything a sync peer receives. A verified constraint carries no field (absent ⇒ verified), as `withNotNullVerification` already does for columns.

A foreign key's state lives on the **child's** constraint object, whichever side made the orphan: the readers below look only there.

## Changing it

`ConstraintVerificationChange` gains two maps, keyed by **stored constraint name** (case-insensitive), `true` = verified, `false` = unverified:

```ts
export interface ConstraintVerificationChange {
	notNull?: Readonly<Record<string, boolean>>;
	checks?: Readonly<Record<string, boolean>>;
	foreignKeys?: Readonly<Record<string, boolean>>;
}
```

A name that matches no CHECK (resp. foreign key) of the table is `MISUSE`, like an unknown column today. The pure helper becomes `tableAfterVerificationChange(table, change): TableSchema | undefined` (columns, `checkConstraints`, `foreignKeys`; only changed objects are new; `undefined` when nothing differs). `setConstraintVerification` commits through the existing `commitCatalogOnlyTableSwap`: one swap and one `table_modified` per call, whatever the mix.

**Engine-internal marking entry.** Later tickets mark constraints the engine holds as objects (from a plan or from `getReferencingForeignKeys`), which may be stale objects from an older record, and a constraint a module built by hand may have no name (every engine path names constraints since SCH-005; backlog `debt-constraint-schema-name-required` would make names mandatory). Add one internal method beside the public one, sharing its core and its commit:

```ts
/** @internal Marks the given CHECKs / FKs of the live record of `table` unverified. */
_markConstraintsUnverified(schemaName: string, tableName: string, targets: {
	checks?: readonly RowConstraintSchema[];
	foreignKeys?: readonly ForeignKeyConstraintSchema[];
}): void
```

It resolves each target against the **live** record: by stored name; for a target without a name, by object identity, else by body (foreign key: same child columns, referenced schema, table and columns; CHECK: same printed expression). A target that resolves to nothing is skipped (it was dropped) — log it at debug level. When every resolved target is already unverified it returns without allocating or announcing (later tickets call it per statement and, under `foreign_keys = off`, per row). Plus a small grouping helper for the runtime callers, e.g. `markForeignKeysUnverified(db, refs: Iterable<{ childTable: TableSchema; fk: ForeignKeyConstraintSchema }>)`, which groups by child table and calls the method once per table. This is not a second mechanism: same field, same swap, same announcement; only the addressing differs.

## Where it is read (the two gates)

| Consumer | Through | After this ticket |
| --- | --- | --- |
| INNER join elimination, semi-join FK trivial, anti-join FK empty, fan-out `atMostOne-inner`, coverage prover no-row-loss | `lookupCoveringFK` | skips an FK with `unverified` in its per-FK loop |
| Inclusion facts seeded on a table reference (and the coverage prover's reads of them) | `seedTableForeignKeyInds` | skips an FK with `unverified` in its per-FK loop |
| At-most-one match (`checkFkPkAlignment`) | parent key uniqueness | unchanged — does not depend on the FK holding |
| CHECK lift into FDs / equivalences / constant bindings / domains (`TableReferenceNode`, `ruleFilterContradiction`), lens prover CHECK domains | `getTrustedCheckExtraction` | extracts from verified CHECKs only |
| Lens existence-anchor inclusion facts (`lens-compiler.ts` ~:926) | mapping advertisement | unchanged — a different declarant's promise |

Implementation of the CHECK gate: `getCheckExtraction` passes `tableSchema.checkConstraints.filter(c => !c.unverified)` to `extractCheckConstraints`. The cache stays keyed by the `TableSchema` record, which every state change replaces, so it stays sound. The module flags keep their blanket effect (OR-ed with the per-constraint state) until `constraint-trust-retire-module-wide-flags`.

Put the per-FK and per-CHECK trust test in one exported predicate each (e.g. `foreignKeyTrusted(childSchema, fk, parentSchema, childModule?, parentModule?)` and `checkTrusted(tableSchema, check, module?)`), used by the gates and by the reporting below, so the two cannot disagree.

Other readers of `foreignKeys` / `checkConstraints` were checked at v5.8.0 and draw no stored-row conclusion: write ordering and delete routing in `planner/mutation/multi-source.ts`, selectivity estimates in `planner/stats/catalog-stats.ts`, basis-FK matching for lens enforcement in `schema/lens-fk-discovery.ts` (an enforcement question, not a row-set one), the DML constraint builders. Leave them alone.

## Reporting

A user who sees an optimization stop needs to see why. No `.sqllogic` file selects `*` from these functions (the only `select *` users are `test/schema-func-ddl-roundtrip.spec.ts` and `test/emit-roundtrip.spec.ts`, which compare two databases whose state is equal), so trailing columns cost nothing:

- `foreign_key_info(t)`: `verified` integer, 1/0, from `foreignKeyTrusted` (same on every `seq` row of one FK).
- `check_constraint_info(t)`: `verified` integer, 1/0, from `checkTrusted`.
- `table_info(t)`: `notnull_verified` integer, 1/0 for a NOT NULL column from `columnNeverNullOnRead`, NULL for a nullable column.

These columns also let the follow-up tickets test their marking in `.sqllogic`.

## Edge cases & interactions

- **No-op and refusal.** A change naming a constraint already in the requested state announces nothing and returns the registered record; a name matching nothing is `MISUSE` (test, extending the existing no-op/refusal test).
- **Mixed change.** One call naming a column, a CHECK and an FK makes one swap and one announcement (inspection).
- **Plans drop.** A prepared statement whose plan eliminated a join through the FK re-plans after the FK is marked unverified (test — see below).
- **Lens re-proof.** A deployed lens whose prover read a basis CHECK domain re-proves at its next plan because the basis record was replaced (`currentLensVerdict`, from `lens-proved-keys-outlive-basis-verification`). Inspection.
- **Maintained tables.** A source's `table_modified` already recompiles live maintained tables reading it; a body that eliminated a join through the now-unverified FK re-plans without it. Inspection (the prereq's chain test covers the mechanism).
- **Reverse FK index.** `getReferencingForeignKeys` must hand out the live child record and FK object after a verification swap (the follow-ups resolve against live records anyway, but confirm the index is rebuilt or keyed so it does not serve the pre-swap record). Inspection; fix if stale.
- **Unnamed target / stale object** in `_markConstraintsUnverified`: identity, then body match; dropped target skipped. Inspection plus one unit assertion if cheap.
- **Self-referencing FK** and **cross-schema FK** (`referencedSchema`): the state is on the child's FK; parent resolution unchanged. Inspection.
- **Exclusions.** Generated DDL, `tableSchemaToCatalog`, the schema hash and the store's catalog text are unchanged by a mark (inspection of field-picking; the existing round-trip specs compare equal-state databases).

## Tests (the few that pay)

In `test/constraint-verification.spec.ts`:
- FK: memory tables `p(id primary key)`, `c(id primary key, pid not null references p)`; mark `c`'s FK unverified via `setConstraintVerification`; a statement prepared before the mark (`select count(*) from c where not exists (select 1 from p where p.id = c.pid)`) now plans the anti-join instead of folding it to empty (assert on the plan or on `query_plan`), and `foreign_key_info('c')` reports `verified = 0`; marking it verified again restores the fold.
- CHECK: `t(n integer check (n > 0))`; mark the CHECK unverified; `select * from t where n <= 0` is no longer folded to an empty relation; `check_constraint_info('t')` reports `verified = 0`.
- Extend the existing no-op/refusal test with an unknown CHECK name and an unknown FK name (`MISUSE`).

No other new tests. The wrong-result reproduction lands with `constraint-trust-marks-unchecked-dml-writes`, where the engine starts marking.

## Docs

- `docs/module-capabilities.md` § Constraint verification state: generalize from NOT NULL to all three kinds (the field per kind, the change maps, the internal marking entry, what each state changes — the table above). Keep "absent means verified" and say why it holds for CHECK and FK today (the engine scans on ADD CONSTRAINT; writes are checked while `foreign_keys` is on) and which follow-ups mark the exceptions. Surface rows `permitsGrandfatheredCheckViolators` / `permitsOrphanedForeignKeyRows`: say they are OR-ed with the per-constraint state.
- `docs/invariants.md` OPT-059: retitle and reword around a verified foreign key ("FK-derived existence comes only from a verified foreign key"; the register has ~13 words of room — see `tickets/blocked/invariant-register-outgrows-word-cap.md`; reword, do not grow). Point its guard at the new FK test.
- `docs/optimizer-fd.md` § Inclusion Dependency Tracking and § Check-derived contributions: one clause each that only verified constraints contribute. The file has ~176 words of room: move or tighten text, do not add.
- `docs/functions.md`: the three new columns.
- Run `corepack yarn docs:check`.

## TODO

- Add the two `unverified` fields; generalize `constraint-verification.ts` to `tableAfterVerificationChange` with `checks` / `foreignKeys` maps; keep `MISUSE` / `NOTFOUND` behaviour.
- Add `_markConstraintsUnverified` (live-record resolution: name, identity, body) and the grouping helper; share the commit with `setConstraintVerification`.
- Add `foreignKeyTrusted` / `checkTrusted`; use them in `lookupCoveringFK`, `seedTableForeignKeyInds`, `getCheckExtraction`.
- Check `getReferencingForeignKeys` serves the live record after a swap.
- Add the three reporting columns.
- Tests above; docs above; `corepack yarn lint` in `packages/quereus`, `corepack yarn test`.
