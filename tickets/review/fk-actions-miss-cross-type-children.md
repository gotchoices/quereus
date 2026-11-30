description: When a child column's type differs from the parent column it references (a text child pointing at an integer parent key), deleting or re-keying the parent left the child behind or let a RESTRICT through. Every parent-side foreign key statement now compares child and parent values the way the insert-time check does; review the fix, its test and its docs.
architecture: docs/sql-constraints.md#76-foreign-key-constraint
files:
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch.keyParam`, `parentKeyParam`, `fkMatchWhere`)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch` one-column `in` list)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`simpleCaseCascadeSet` `when` operand; `lensFkColumnMatches` fallback)
  - packages/quereus/src/core/internal-statement-cache.ts (class doc, parameter binding)
  - packages/quereus/test/logic/41.18-fk-cross-type-columns.sqllogic (new)
  - docs/sql-constraints.md (§ 7.6 **Column types**, RESTRICT bullet), docs/runtime-dml.md (§ Batched FK actions), docs/types-parameters.md (explicit hint map paragraph)
----
# Review: parent-side FK statements now match children whose column type differs from the parent's

## What was wrong

The internal statement cache prepares every parent-side FK statement with no parameter types. The plan-time cross-type routing (`crossTypeCoercion`, `types/comparison-coercion.ts`) decides from both operands' types whether to convert one side, so an untyped `?` compared text `'1'` against integer `1` by storage class and missed. The child-side check (`parent.k = NEW.ref`) has both sides typed and admits that child. So with `x text references p(id)` over `id integer`, `delete from p` with ON DELETE CASCADE left the children orphaned (reproduced before the fix).

The ticket expected the runtime RESTRICT probes to be blind but shadowed by the plan-time check. That is true for plain DELETE/UPDATE. It is **not** true for two per-row routes where the runtime probe is the only enforcement: a REPLACE eviction (`insert or replace` evicting a parent through a unique column) and the upsert DO UPDATE re-key. Both let the parent write through, orphaning a RESTRICT child. With the fix disabled, the new test fails first on the eviction RESTRICT, then on the upsert RESTRICT, then on the batched ON UPDATE CASCADE.

## The change

- `FkColumnMatch` gains `keyParam`: `'?'` when child and parent logical type names match, else `cast(? as <parent type name, lowercased>)`. Built in `fkColumnMatch` by `parentKeyParam`. The lens fallback literal for an unresolved column gets `'?'`.
- Used by `fkMatchWhere` (per-row RESTRICT probe, transitive pre-walk scan, per-row actions, lens actions, lens RESTRICT), `batchedKeyMatch` (batched RESTRICT and batched actions, one-column `in` list; the composite OR form goes through `fkMatchWhere`), and `simpleCaseCascadeSet` (`when` operands = old keys). The `then` operands and the `SET x = ?` of a direct cascade bind new keys and stay bare: the UPDATE converts them to the child column's type on assignment (the test checks `typeof`).
- Same-type keys produce byte-identical SQL to before, so the common case keeps its plans and index seeks.
- Type names: every builtin column type name parses as a bare `cast` target (checked: integer, real, text, blob, boolean, numeric, any, json, date, time, datetime, timestamp, timespan). A quoted name does **not** work there: the parser keeps the quotes in the cast target (`cast(1 as "json")` → unknown type `'"json"'`), so the bare name is the only spelling. DDL accepts only an identifier token as a column type name, so a column's type name is never a keyword. `NULL` (the one keyword-named type) types only NULL-only columns, whose keys are never bound (MATCH SIMPLE skips them before any SQL is built).
- Collation still rides `childOperand`. Under the store module an integer child of a `text primary key` parent (reconciled to NOCASE) gets both `collate` and `cast` in one comparison; it passes.

## Tests

- `41.18-fk-cross-type-columns.sqllogic` — the class test, one section per type pair: text→integer, integer→text, text→real, real→text, and text→text as the same-type control. Each section uses one parent with a unique `tag` column and checks: RESTRICT rejects a batched delete and re-key and a per-row eviction and upsert re-key; children with cascade / set null / set default on both events are reached by a two-row batched re-key (ON UPDATE CASCADE goes through the CASE mapping), a per-row upsert re-key, a per-row REPLACE eviction, and a two-row batched delete; the cascaded child's `typeof` is the child column's type. Passes on memory and store.
- No other tests added.

## Runs

- `yarn workspace @quereus/quereus test`: 11,205 passing, 23 pending.
- `yarn workspace @quereus/quereus lint`: clean.
- Store module (`QUEREUS_TEST_STORE=true … test:single … --grep "File: 41|55.1-eviction|51.85-maintained|fk|foreign"`): 57 files passing, the new one included. The full `yarn test:store` was not run.
- `yarn docs:check`: OK.

## For the reviewer: known gaps and judgment calls

- **Index seeks are lost on mismatched pairs where the child side converts.** `query_plan` of `x = cast(? as integer)` over an indexed text `x` shows a full scan, because the routing wraps the child column in a conversion. An integer child of a text parent still seeks. Recorded as a `NOTE:` at `parentKeyParam`, and in sql-constraints.md § 7.6. I did not check whether the batched `in (cast(?…), …)` list on an integer child of a text parent still seeks. The `=` form does.
- **"Types differ" is decided by name.** This adds a cast for pairs the routing leaves alone (integer ↔ real, anything ↔ ANY). The cast is harmless there: the bound value is already in the parent's stored form, so the cast only types it. It also changes behaviour for pairs the ticket did not list. A text child of a DATE/TIME/DATETIME/TIMESTAMP parent now has its child side normalized, matching the child-side check, where before only the canonical spelling matched. The same holds for a text child of a JSON parent, which before could never match because the bound value is an object. Neither pair has a test.
- **Lens path:** logical (lens) FKs get the cast from the logical columns' types, with values read off the basis row. This assumes the logical column is a plain projection of the basis column (which `resolveLensFkParentReferencedValues` requires), so the types agree. Only covered by the existing lens suites; no cross-type lens test.
- **Other docs touched:** runtime-dml.md (§ Batched FK actions) and types-parameters.md (the explicit hint map paragraph) each got one sentence on the cast.
