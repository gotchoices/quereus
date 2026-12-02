description: Make schema changes keep the record of which NOT NULL, CHECK and foreign-key rules the stored rows are known to satisfy, instead of silently forgetting it at the next ALTER, and make the schema changes that let unchecked rows in (a foreign key added while checking is off, a column whose type or collation changes) record that the affected rules may not hold.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
difficulty: hard
files:
  - packages/quereus/src/runtime/emit/add-constraint.ts (`module.alterTable` ~:274 and the registration after it; FK arity gate under the option ~:228; unwind handling via `_isSchemaUnwinding`)
  - packages/quereus/src/runtime/emit/alter-table.ts (every `module.alterTable` registration: ~:449, ~:891, ~:1028, ~:1112/1117, ~:1336, ~:1418, ~:1499, ~:1637 (`alterColumn`), ~:1988; the ALTER PRIMARY KEY shadow rebuild ~:2440-2520)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (reshape registrations ~:1381, ~:1459, ~:2849, ~:2893, ~:3470)
  - packages/quereus/src/schema/constraint-builder.ts (`validateAddedForeignKeyOverExistingRows` ~:748 — no-op while the option is off, ~:754)
  - packages/quereus/src/schema/constraint-verification.ts (new carry helper beside `tableAfterVerificationChange`)
  - packages/quereus/src/vtab/module.ts or wherever `SchemaChangeInfo` is declared (the change kinds the helper reads)
  - tests: packages/quereus/test/constraint-verification.spec.ts, test/alter-add-constraint.spec.ts (~:221, ~:613), test/apply-schema-restore.spec.ts (~:882), packages/quereus-store/test/fk-collation-conflict-reopen.spec.ts (~:78)
  - docs/module-capabilities.md (§ Constraint verification state — "Reporting it" and the "native modules do not carry it yet" paragraph ~:95, which names the retired slug), docs/module-authoring-schema-changes.md, docs/sql-alter.md (:116, :136), docs/schema-undo-plan.md (§ Guards during an unwind)
----
Fourth step of `constraint-trust-check-and-foreign-key-state` (planned 2026-12-02). Two problems, one seam: the place where the engine registers the table record a module's `alterTable` returns.

1. **State is dropped.** The memory module (and any module that keeps its own schema copy) builds each `alterTable` result from its own copy, which never carries `notNullUnverified` or the new `unverified` fields set on the catalog record by a host (`setConstraintVerification`) or by the engine (`constraint-trust-marks-unchecked-dml-writes`). The engine registers whatever comes back, so the next unrelated ALTER (add a column, rename a constraint) silently makes a doubtful constraint trusted again. This is the limit the prereq documented in `docs/module-capabilities.md` (~:95).
2. **Some ALTERs let unchecked rows in** and nothing records it: a foreign key added while `foreign_keys` is off (no scan — `validateAddedForeignKeyOverExistingRows` ~:754 and the engine's own arity gate ~:228 both stand down), a constraint re-added by a failed `apply schema` unwinding (every existing-row guard stands down), and a column whose stored values or comparison change (`set data type`, `set collate`) with no CHECK or FK re-run over the result (read at v5.8.0: `runAlterColumn` validates the default and the collation's fit to the type, nothing else).

## The rule — who is the authority

The **registered catalog record** is the authority for a table's verification state between changes. A module's `alterTable` result is authoritative only for what that change established. At every site where the engine registers an `alterTable` result, it passes the result through one helper:

```ts
/** The record to register after `change`: the module's result with verification state carried and marked. */
export function carryConstraintVerification(
	live: TableSchema,            // the record registered before the change
	result: TableSchema,          // what the module returned
	change: SchemaChangeInfo,
	unscanned?: { checks?: readonly string[]; foreignKeys?: readonly string[] },  // see below
): TableSchema
```

For each NOT NULL column, CHECK and foreign key of `result`:

- **unverified in `result`** → unverified (a module may always add doubt);
- else **re-established by this change** → whatever `result` says (verified): the constraint `addConstraint` added and scanned; the column `addColumn` added; the column whose NOT NULL `alterColumn { setNotNull: true }` just set (the module scanned or backfilled it);
- else **unverified in `live`** (matched by name, through the change's own rename mapping for `renameColumn` / `renameConstraint`) → unverified;
- else verified.

Items the change dropped simply vanish. Then `unscanned` names (constraints this change installed without a scan) are forced unverified, and the column-value rule below adds more. The helper returns `result` itself when nothing differs, so the common case allocates nothing.

Consequence for module authors (document it): an `alterTable` result can add doubt but cannot clear doubt the engine already holds for an item the change did not re-establish; a module that validated such an item calls `setConstraintVerification(..., true)`. This replaces the prereq's "a module that reports must return its current state every time". The prereq's test "registers the state a module returns from alterTable" stays valid (the module adds doubt for the column it added).

**Why the engine and not the modules.** The alternative — memory and store adopt the announced catalog record into their own copies (the store already refreshes its cached schema on `table_modified`) — needs the same code in every module, third-party ones included, and a module that forgets it fails in the wrong-result direction. One helper at the registration seam covers every module; a declined alternative worth a `NOTE:` at the helper.

## What this change marks itself

- **FK added with the option off** — `addConstraint` of a foreign key (including the inline `add column … references`, which re-drives the same arm) while `foreign_keys` is off: pass its name in `unscanned.foreignKeys`.
- **Constraint re-added by an unwind** — `addConstraint` with `restoring: true` (a failed `apply schema` putting back a CHECK or FK it dropped): pass its name in `unscanned`. Its pre-apply state is not recorded anywhere (the undo is rendered as SQL text from the catalog, which excludes the state), and nothing scans it, so it comes back unverified. Add a `NOTE:` accepted tradeoff at the site: "a constraint restored by a failed apply comes back unverified even if it was verified before; capturing pre-apply state in the undo journal was weighed against how rarely an apply fails after dropping a constraint; revisit if that shows up in practice or if re-verification is not built."
- **Column values or comparison changed** — `alterColumn { setDataType }` (unless it is an alias retype, which changes no value — the same test `alterColumnEventValueRemap` uses) and `alterColumn { setCollation }`: mark unverified every CHECK of the table whose expression reads the column, every FK of the table that includes the column, and every FK on any table that references the column (`getReferencingForeignKeys`, filtered to those whose referenced columns include it). The last group lives on other tables: mark them through `_markConstraintsUnverified` in the same statement, after the registration.
- **ALTER PRIMARY KEY by shadow rebuild** (`alter-table.ts` ~:2440, modules without a native re-key): the rebuilt table is created from DDL and starts all-verified, and its row copy (`skipRowChecks`) marks nothing (`constraint-trust-marks-unchecked-dml-writes`). The rows are the same rows: after the final rename, apply the original record's state (columns, CHECKs, FKs by name) to the rebuilt record with one `_markConstraintsUnverified` / `setConstraintVerification` call. FKs on other tables that reference it are unaffected.

## Edge cases & interactions

- **Every registration site** goes through the helper — the sites in `files:` (grep `\.alterTable(` under `src/runtime/emit` to confirm none is missed). A missed site is the defect this ticket exists for; consider a debug assertion at `Schema.addTable` comparing old and new records of the same table — only if cheap and not noisy; otherwise inspection.
- **Rename mapping.** `renameColumn` carries NOT NULL state from the old column name; `renameConstraint` carries CHECK / FK state from the old name. A CHECK whose AST the rename rewrote keeps its name and state. Test (one case each kind is not needed — one rename test).
- **`dropColumn`** prunes FKs on the column (module) — they vanish; CHECKs that stay keep their state. Inspection.
- **Maintained-table reshape sites** (`materialized-view-helpers.ts`) — the maintained table's own NOT NULL doubt stays in `derivation.unverifiedNotNull` (the helper does not touch derivations); its CHECK / FK state carries. Inspection.
- **Isolation wrapper** forwards `alterTable`; the helper runs on what the engine receives, so wrapped modules are covered. Inspection.
- **Store persistence** is unaffected (state is not in DDL); persisting it is the blocked persistence ticket.
- **`drop maintained`** keeps its NOT NULL refusal (lifting it needs persistence — arm appended to `tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`); FK / CHECK state rides on the record.
- **Announcements.** Registration already announces `table_modified`; the carried state needs no extra event. The cross-table marks for a recollated / retyped referenced column announce on those tables. Inspection.
- **Module flags** (`permitsGrandfatheredCheckViolators` skipping the engine's CHECK scan on ADD CONSTRAINT) are unchanged here; `constraint-trust-retire-module-wide-flags` handles them.

## Tests

- `test/constraint-verification.spec.ts`: a host marks an FK and a NOT NULL column unverified on a memory table; `alter table t add column z integer null` and `alter table t rename constraint …` (on the FK) leave both unverified (`foreign_key_info` / `table_info`); `alter table t alter column x set not null` on a different column does not clear them. This is the documented limit being lifted.
- `test/alter-add-constraint.spec.ts` "skips validation when pragma foreign_keys = false" (~:221): additionally assert the added FK reports `verified = 0`, and that the anti-join over the orphan counts it after the option is back on.
- One `.sqllogic` case: `set collate` on a column read by `check (x in ('a', 'b'))` holding `'A'` under NOCASE → `check_constraint_info` `verified = 0` and `select count(*) from t where x = 'A'` returns 1 (today it would fold to 0 once the column is BINARY — confirm that wrong result on HEAD first and note it in the handoff; if it does not reproduce, keep the marking anyway as the "unknown ⇒ unverified" rule and say so).
- `test/apply-schema-restore.spec.ts` (~:882), the rebuild over an FK orphan: after the apply, `t`'s FK still reports `verified = 0` (it was marked by the unchecked insert under `constraint-trust-marks-unchecked-dml-writes`; if that ticket has not landed yet, mark it with `setConstraintVerification` in the test setup).
- Check `packages/quereus-store/test/fk-collation-conflict-reopen.spec.ts` (~:78) still passes; it adds FKs with the option off.

## Docs

- `docs/module-capabilities.md` § Constraint verification state: replace "Reporting it"'s "must return its current state every time" with the carry rule and the authority statement; delete the "native modules do not carry it yet" paragraph (its slug no longer exists) and keep only the `drop maintained` limit, pointing at the blocked persistence ticket; list what ALTERs mark.
- `docs/module-authoring-schema-changes.md`: the contract change for `alterTable` results.
- `docs/sql-alter.md` (:116 ADD CONSTRAINT re-validates — except a foreign key added with `foreign_keys` off, which is declared unverified; :136 area and the ALTER COLUMN section — retype / recollate mark dependent CHECKs and FKs unverified).
- `docs/schema-undo-plan.md` § Guards during an unwind: a restored constraint comes back unverified.

## TODO

- Write `carryConstraintVerification` (carry, re-establish, rename mapping, `unscanned`), returning `result` when unchanged.
- Route every `alterTable` registration site through it; pass `unscanned` from `add-constraint.ts` (option off for FK; unwind for any).
- Retype / recollate marking, including referencing FKs on other tables.
- ALTER PRIMARY KEY shadow rebuild: re-apply the original's state after the rename.
- `NOTE:`s (declined module-side adoption at the helper; unwind tradeoff at the site).
- Tests and docs above; `corepack yarn lint` (packages/quereus), `corepack yarn test`; run the store package's tests for the reopen spec.
