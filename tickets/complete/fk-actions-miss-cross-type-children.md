description: When a child column's type differs from the parent column it references (a text child pointing at an integer parent key), deleting or re-keying the parent left the child behind or let a RESTRICT through. Every parent-side foreign key statement now compares child and parent values the way the insert-time check does. Review also fixed two JSON-key defects on the same path.
architecture: docs/sql-constraints.md#76-foreign-key-constraint
files:
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch.keyParam`, `parentKeyParam`, `objectParentChildOperand`, `fkMatchWhere`)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch`, `serializeKeyTuple`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`simpleCaseCascadeSet`, `lensFkColumnMatches`)
  - packages/quereus/src/core/internal-statement-cache.ts (class doc)
  - packages/quereus/test/logic/41.18-fk-cross-type-columns.sqllogic
  - docs/sql-constraints.md (§ 7.6 **Column types**), docs/runtime-dml.md (§ Batched FK actions), docs/types-parameters.md
----
# Parent-side FK statements match children whose column type differs from the parent's

## What was built

The internal statement cache prepares parent-side FK statements with untyped parameters, so the plan-time cross-type routing could not see that a text child was being compared with an integer parent key. `'1' = 1` then compared by storage class and missed. Each `FkColumnMatch` now carries `keyParam`: `?` when the two columns' logical types match, else `cast(? as <parent type>)`. It is used in every parent-side statement: the per-row RESTRICT probe, the batched RESTRICT probe, per-row and batched actions, the ON UPDATE CASCADE `case` mapping's `when` operands, lens actions and the transitive pre-walk. Same-type keys produce the same SQL as before. A REPLACE eviction and an upsert DO UPDATE re-key were real orphaning routes under RESTRICT, because the runtime probe is their only enforcement. See `ticket(implement): fk-actions-miss-cross-type-children`.

## Review findings

**Read the diff first, then probed type pairs the implementer's test does not cover**, using a scratch logic file that was deleted afterwards. These pass with the change as written: text child → `date` parent, integer child → `any` parent, integer child → `boolean` parent, numeric child → `real` parent, and an indexed text child holding a non-canonical `'02'` under ON UPDATE CASCADE.

**Found and fixed: text child of a JSON parent.** The handoff said this pair "now matches". It did not. Deleting the parent threw `parameter ?1 bound to an array/object value but used in a scalar comparison`. The bind-time guard (`collectScalarRequiredParams`, planner/analysis/scalar-param-usage.ts) looks through the routing's synthetic cast on the child side, sees a text column, and rejects the object-valued key. The bare `?` behaved the same before the change, so this was not a regression. Fix: `objectParentChildOperand` in fk-column-match.ts writes `cast(<child> as json)` for a scalar child of an object-class parent. That is the spelling the guard treats as an intended JSON comparison, and it is the same conversion the routing would mint.

**Found and fixed: batched FK work dropped distinct JSON parent keys (pre-existing, any child type).** `serializeKeyTuple` (fk-statement-batch.ts) deduplicates a statement's parent keys. It ended in `x${String(v)}`, which turns every JSON object into `[object Object]`, so a multi-row DELETE/UPDATE kept only the first JSON key. A RESTRICT child of a later key was not checked, and its parent was deleted. A cascade child of a later key was skipped and left orphaned. This also hits a json child of a json parent. The fix tags booleans and nulls explicitly and serializes JSON values with `canonicalJsonString` (util/json-canonical.ts), which agrees with JSON equality. The doc's existing claim that the serialization is "injective" is now true.

**Tests.** Added section 6 to `41.18-fk-cross-type-columns.sqllogic`: a text child of a JSON parent, with a batched RESTRICT whose child references the last of three deleted keys, a two-row batched re-key under ON UPDATE CASCADE, and a batched cascade delete. With either fix removed, the section fails: a missed RESTRICT without the serializer fix, the bind-time error without the cast. No implementer tests were cut. Sections 1–5 each cover one type pair across the batched and per-row routes, and none restates the implementation.

**Docs.** runtime-dml.md § Batched FK actions now mentions the JSON child cast. sql-constraints.md § 7.6 *Column types* already lists a JSON parent among the pairs that scan the child; it is now accurate. types-parameters.md and the internal-statement-cache class doc match the code.

**Checked, nothing found:**
- `cast` type names. The parser accepts an identifier or a fixed set of type keywords as the target, and every logical type name is a registered name. An unknown declared type falls back to a builtin, such as BLOB.
- Collation together with the cast. Covered by the implementer's store run.
- Composite keys. They go through `fkMatchWhere`, so they get the same parameter. There is no composite cross-type test, and none was added because no branch specific to composites exists.
- Every site that builds a parent-key comparison uses `childOperand`/`keyParam`. The new-key `SET … = ?` and `then ?` binds stay bare and are converted on assignment; the test's `typeof` checks confirm this.
- Resource cleanup and error paths. No new resources are acquired.

**Tripwires, already parked by the implementer:** an index on the child column cannot serve the match when the routing converts the child side. This is a `NOTE:` at `parentKeyParam` and is documented in § 7.6. The handoff did not check whether the batched `in (cast(?…), …)` form seeks for an integer child of a text parent. The same NOTE covers it, so no new tripwire was added.

**Runs:** `yarn workspace @quereus/quereus lint` clean. `yarn workspace @quereus/quereus test`: 11,205 passing, 23 pending. Store mode (`QUEREUS_TEST_STORE=true … --grep "File: 41|55.1-eviction|fk|foreign"`): 57 passing. `yarn docs:check` OK. The full `yarn test:store` was not run.
