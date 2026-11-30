description: When a child column's type differs from the parent column it references (a text child pointing at an integer parent key), deleting or re-keying the parent with a cascade leaves the child behind, pointing at a parent that no longer exists, even though the same child is found when inserting and when a RESTRICT check runs. Make every parent-side foreign key statement compare child and parent values the way the insert-time check does.
architecture: docs/sql-constraints.md#76-foreign-key-constraint
repro: verified
files:
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch`, `fkColumnMatch`, `fkMatchWhere` — the fix site)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch`: the one-column `in (?, …)` list)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`lensFkColumnMatches` fallback literal; `simpleCaseCascadeSet` `when ?` branches; every `fkMatchWhere` consumer)
  - packages/quereus/src/core/internal-statement-cache.ts (`prepareInternal`: empty parameter-type map; class doc "Parameter binding" note)
  - packages/quereus/src/types/comparison-coercion.ts (`crossTypeCoercion`: the plan-time rule that routes text-vs-number comparisons)
  - docs/sql-constraints.md (§ 7.6, the **Collation** paragraph — add a sibling on column types)
  - packages/quereus/test/logic/ (new sqllogic file for the type-pair test)
----
# Parent-side FK statements miss children whose column type differs from the parent's

## Reproduction (verified, memory module)

```sql
pragma foreign_keys = true;
create table p (id integer primary key);
create table c (id integer primary key, x text references p(id) on delete cascade);
insert into p values (1), (2);
insert into c values (1, '1'), (2, '2');   -- admitted
delete from p;                              -- succeeds
select * from c;                            -- both children remain, orphaned
```

A sweep over child→parent type pairs, each with restrict / cascade / set null on delete and on update, gave:

| child → parent | RESTRICT | CASCADE / SET NULL |
|---|---|---|
| text → integer | finds child (rejects) | **misses child** |
| integer → text | finds child | **misses child** |
| text → real | finds child | **misses child** |
| real ↔ integer, numeric → integer | finds | reaches child |
| text ↔ date (canonical spelling) | finds | reaches child |

The RESTRICT that "finds" the child in the sweep is the plan-time `not exists` check synthesized into the DML (typed, see `runtime/row-constraints.ts`), which runs before the runtime pre-check gets a say. The runtime RESTRICT probes in `foreign-key-actions.ts` (the per-row `assertRestrict…` probe ~line 439, the transitive pre-walk ~line 313, the lens RESTRICT probe ~line 993) go through the same internal cache and have the same blind spot; they are just shadowed today.

## Cause

`InternalStatementCache.prepareInternal` prepares with an empty explicit parameter-type map, so every `?` plans with no type. Cross-type comparison routing is decided at plan time from the two operands' logical types (`crossTypeCoercion` in `types/comparison-coercion.ts`: a textual operand compared against a numeric one is converted to NUMERIC). With an untyped `?`, `x = ?` gets no conversion and compares text `'1'` against integer `1` by storage class — never equal. Measured directly, preparing with `new Map()`:

- `select * from c where x = ?` with `[1]` → 0 rows; `x in (?)` with `[1]` → 0 rows
- `x = cast(? as integer)` with `[1]` → 1 row; `x in (cast(? as integer), cast(? as integer))` → 1 row; `case x when cast(? as integer) …` → matches
- `x = ?` via `db.prepare(sql)` (value-typed params) with `[1]` → 1 row — which is why `flushParentRestrictBatch` matches today

The child-side existence check compares `parent.k = NEW.ref` with both sides typed, so a parent-side statement matches exactly the same rows only if its parameter carries the parent column's type.

## Fix

Give the parent key parameter the parent column's type, at the one shared site every parent-side statement builds its match from: `FkColumnMatch` (`runtime/fk-column-match.ts`).

- Add a field to `FkColumnMatch`, e.g. `keyParam: string` — the right operand that binds a parent key value: `'?'` when child and parent logical types are the same, `cast(? as <parent logical type name>)` when they differ. Built in `fkColumnMatch` alongside `childOperand`. Keeping bare `?` for same-type keys keeps the common-case SQL byte-identical (as `childOperand` already does for collation) and leaves index seeks on the child column untouched.
- `fkMatchWhere` emits `${m.childOperand} = ${m.keyParam}`.
- `batchedKeyMatch` (one-column branch) emits `in (${keyParam}, …)` instead of `in (?, …)`.
- `simpleCaseCascadeSet`'s `when ? then ?` becomes `when ${match.keyParam} then ?` — the `when` value is an old parent key; the `then` value is a new key assigned into the child column and is converted by the DML to the child's declared type already (checked: `update c set x = ?` with `[101]` into a text column stores text `'101'`). `searchedCaseCascadeSet` goes through `fkMatchWhere` and is covered.
- `lensFkColumnMatches`' unresolved-column fallback literal (`foreign-key-actions.ts` ~line 45) gets `keyParam: '?'`.
- The cast does not disturb collation: `childOperand` still carries the `collate` that `foreignKeyColumnComparison` decides. Run `41.1-fk-collation-conflict.sqllogic` and the collation FK cases to confirm.

Decide "types differ" by logical type name (`childCol.logicalType.name !== parentCol.logicalType.name`); the plan-time `crossTypeCoercion` then does the right thing for each pair, so there is no need to duplicate its rule here. Confirm the cast target spelling resolves for non-builtin registered types (cast resolves type names through the type registry); if a type name needs quoting in that position, handle it.

Considered and rejected: passing a parameter-type map through the internal cache. The cache is keyed by SQL text and deliberately affinity-neutral (a loose child column may bind differently-typed values across calls); putting the type into the SQL text keeps one plan per shape and makes the statement self-describing in the logs.

Update the class doc's "Parameter binding" note in `internal-statement-cache.ts` to say that a caller relying on cross-type comparison must spell the type in the SQL (as the FK sites do via `FkColumnMatch.keyParam`).

## Test

One sqllogic file over child/parent type pairs — the class test the fix ticket asked for — rather than one case per instance. For each pair (at least text→integer, integer→text, text→real, real→text, and one same-type control), admit a child against a parent key, then check each of: RESTRICT rejects delete and re-key; ON DELETE CASCADE removes the child; ON UPDATE CASCADE moves it (and its stored value has the child's type); ON DELETE SET NULL / SET DEFAULT reach it (child column declared `null`, since columns default to NOT NULL). Run each on the batched path (plain multi-row `delete` / `update`) and on the per-row path (force it with an `on conflict replace` column on the parent, as the original ticket did). Include a multi-row ON UPDATE CASCADE so the CASE mapping (`simpleCaseCascadeSet`) is exercised. Run it under `yarn test:store` too — the store reconciles text primary keys to NOCASE, which combines collation and cast in one operand.

## Docs

`docs/sql-constraints.md` § 7.6: add a **Column types** paragraph next to **Collation**: the child-side check and every parent-side check and action compare the child column with the parent column under the same type routing as the declared comparison (`text` child vs `integer` parent compares numerically), so a child admitted against a parent row is what RESTRICT finds and what CASCADE / SET NULL / SET DEFAULT reach.

## TODO

- Add `keyParam` to `FkColumnMatch`; build it in `fkColumnMatch`; set `'?'` in the `lensFkColumnMatches` fallback
- Use it in `fkMatchWhere`, `batchedKeyMatch` (one-column `in` list), `simpleCaseCascadeSet` (`when` operand)
- Grep `fk-statement-batch.ts` and `foreign-key-actions.ts` for any other `?` bound to a parent key outside these helpers
- Update the internal statement cache's parameter-binding doc note
- New sqllogic type-pair test (batched + per-row, all actions, multi-row update cascade)
- Docs § 7.6 **Column types** paragraph
- `yarn workspace @quereus/quereus test`, `yarn test:store` for the new file and the FK logic files, `yarn workspace @quereus/quereus lint`
