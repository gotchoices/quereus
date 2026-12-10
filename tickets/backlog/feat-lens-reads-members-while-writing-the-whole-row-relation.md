description: A storage module that keeps a table both whole and as per-column pieces has that table read and written whole through the logical schema; let a module that guarantees the two forms agree at every moment inside a transaction have reads use the per-column pieces again while writes keep going to the whole table.
prereq: bug-decomposition-write-skips-whole-row-table-checks
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape (l.62-73): the opt-in flag beside rowRelation; its doc comment carries the promises
  - packages/quereus/src/schema/lens.ts  # LensSlot (l.93-185): writeThrough (on the registered slot) and writeOnly (on the write slot); new lensWriteSlot
  - packages/quereus/src/schema/schema.ts  # beside getLensSlot (l.284): getLensWriteSlot
  - packages/quereus/src/schema/lens-compiler.ts  # validateRowRelation (added by the prerequisite): the flag needs rowRelation; compile loop of deployLogicalSchema (l.106-236): the whole-row branch builds and proves two slots when the flag is set
  - packages/quereus/src/schema/lens-prover.ts  # new exported lensDiagnosticsTaken; reproveSlot (l.384) logs only the errors that count for the slot
  - packages/quereus/src/planner/mutation/propagate.ts  # decompositionStorage (l.192): read the slot through getLensWriteSlot; new writeFacingView beside it
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildViewMutation (l.67): lower against the write body; slot lookups at l.341, 535, 549, 569, 581, 711, 820, 917
  - packages/quereus/src/planner/mutation/single-source.ts  # analyzeView read-only gate (l.500)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # lensForeignKeyRedundant (l.1020): parent slot lookup at l.1032
  - packages/quereus/src/schema/lens-fk-discovery.ts  # new allLensWriteSlots; findLogicalParentFkRefs (l.356), buildLensBasisFkGate (l.422), basisFksOverriddenByDivergentLensFk (l.487) iterate it
  - packages/quereus/src/runtime/foreign-key-actions.ts  # executeLensForeignKeyActions (l.720) and assertLensRestrictsForParentMutation (l.972): the reverse-map loops (l.743, l.997) iterate it
  - packages/quereus/src/func/builtins/explain.ts  # quereus_effective_lens (l.778-830): new last column write_relation; inverse read off the write slot
  - packages/quereus/src/func/builtins/schema.ts  # view_info (l.1061): derive from the write-facing view
  - packages/quereus-isolation/src/isolation-module.ts  # getMappingAdvertisements (l.761): forward advertisements with the flag removed
  - packages/quereus/test/util/whole-row-module.ts  # the prerequisite's test double gains a switch that sets the flag
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # the prerequisite's write-side tests run in both modes; new tests for the read side, the proofs, introspection
  - packages/quereus-isolation/test/mapping-advertisement-forwarding.spec.ts  # new: the wrapper removes the flag
  - packages/quereus-isolation/test/lens-whole-row-relation.spec.ts  # the prerequisite's wrapper test, with the stub also setting the flag
  - docs/lens-default-mapper.md  # § The whole-row relation (added by the prerequisite), § The `put` fan-out, § Current limitations
  - docs/lens-constraints.md  # § Foreign key, § Conflict actions on a logical key, § Double-enforcement and redundancy elision
  - docs/lens-prover.md  # § Coverage checklist, § When the verdict is recomputed
  - docs/lens.md  # § quereus_effective_lens(schema, table)
  - docs/module-capabilities.md  # surface inventory row for getMappingAdvertisements (l.43) and the wrapper note (l.63)
  - packages/quereus-isolation/README.md  # "Transparent hook forwarding" (l.136)
difficulty: hard
tradeoffs: The one module known to keep both forms (Lamina) runs behind the isolation wrapper, which has to remove this opt-in, so today it would change nothing in any known production composition; it costs a second slot per table, a split of deploy diagnostics and about twenty call-site changes for a read-path gain only an unwrapped columnar module would see.
----

# A lens may read the members of a decomposition while writing its whole-row relation

This is a saved design. It was worked out, and its routing emulated on the engine, while planning `bug-decomposition-write-skips-whole-row-table-checks`, and was set aside when that ticket was reduced to the part that is correct in every composition. Line numbers are of the tree on 2026-12-09, before the prerequisite lands; re-verify them.

## Terms

- **Advertisement**, **member**, **whole-row relation**, **default lens**, **fan-out**, **slot** — as in the prerequisite ticket. In short: a module's `primary-storage` advertisement describes a logical table as an anchor relation plus member relations joined on a shared key (`StorageShape`); `StorageShape.rowRelation` names a basis table that presents the same rows whole; the default lens is the body the compiler builds when the table has no `view T as …` override; the fan-out is one insert / update / delete per member; the slot is the `LensSlot` the compiler registers per logical table.
- **Member join** — the body `compileDecompositionBody` builds: the anchor joined to each member on the shared key.
- **Read slot** — the slot registered for a logical table; a `select` reads its `compiledBody`.
- **Write slot** — a second `LensSlot` for the same logical table whose body is `select <logical columns> from <whole-row relation>`. New in this ticket. It is never registered and never read by a `select`; write planning uses it in place of the read slot.
- **Proof** — one run of `proveLens` over a slot: diagnostics plus one obligation per logical constraint saying how it is discharged.
- **Logical foreign key** — one declared in a logical schema; it exists on no basis table. Its **parent side** is what happens to referencing rows when a referenced row is deleted or its key updated: refuse (restrict) or propagate (cascade, set null, set default).

## What the prerequisite leaves

After the prerequisite, a logical table whose advertisement names a whole-row relation is read and written through that relation: its default lens is the name-matched projection over the relation, and the members are not used. That is correct everywhere, including behind `IsolationModule`, because the lens touches one table. Its cost is that the module gives up per-column reads through the default lens: a `select v from app.t` reads the whole table's access path, not the one member that holds `v`.

A columnar module exists to serve that read from one column. This ticket gives it back to a module that can promise more than the prerequisite asks: that the relation and the members agree at every point inside a transaction and inside a statement, not only once committed.

## The decision

`StorageShape` gains a second, explicit opt-in beside `rowRelation`. When a module sets it, the default lens reads the member join and writes the whole-row relation: a `select` is planned against the member join exactly as for a decomposition today, and every `insert`, `update` and `delete` is planned as ordinary DML on the relation exactly as the prerequisite does. Without the flag the prerequisite's behaviour is unchanged. The isolation wrapper removes the flag from every advertisement it forwards, so a wrapped module gets the prerequisite's behaviour.

Rejected:

- **Make this the default for every advertisement that names a whole-row relation** (the first design of the prerequisite). The engine would rely on a write to the relation being visible through the members inside the same transaction. Behind `IsolationModule` that cannot hold: each table's uncommitted writes sit in that table's own per-connection overlay until commit (`packages/quereus-isolation/src/isolation-module.ts`, class comment), so a pending row of the relation is invisible to a member's merged read. The wrapper is the production composition of the one module known to need the field.
- **Keep the fan-out for writes and replicate the direct write beside it** — evaluate the relation's CHECK and NOT NULL rules at the logical-row seams, read a before-image and an after-image of the relation per logical row in `emitViewMutation`, feed them to `_maintainRowTimeCoveringStructures`, `_record*` and `executeForeignKeyActionsAndLens`, and flag each member write so the module knows the engine covered it. A second copy of the executor's per-row pipeline that every later change to the pipeline would have to be mirrored into, two extra reads per row, and conflict clauses, RETURNING and key updates stay as unsolved on the fan-out as they are today.
- **Teach the wrapper to keep the relation's overlay and the members' overlays in step**, so the flag could survive wrapping. The wrapper would have to synthesize member rows for pending relation rows without the module's surrogate key.

Revisit the second alternative when a module needs lens statements to reach it as member-level writes while it also keeps a whole-row relation that other objects depend on.

## Design

### The flag

```ts
/** … the promises below … Valid only together with `rowRelation`. */
readonly membersTrackRowRelation?: boolean;
```

on `StorageShape`, beside `rowRelation`. The name states the promise, not the engine's reaction to it.

### What a module promises by setting it

Write this on the flag's doc comment and in the docs subsection. The prerequisite already has the module state that the relation is an ordinary writable table (checked against the catalog), that every mapped logical column is a column of it by name (validated), and that the relation presents the decomposition's rows once committed (not relied on there). Setting the flag turns that into four promises. The engine cannot check 1, 2 or 4; it relies on all four.

1. **Writable, and every write maintains the members.** Ordinary `insert` / `update` / `delete` on the relation is accepted, and each such write is reflected in every member: an insert makes the anchor row and every non-null cell appear, a delete removes them all, an update changes exactly the affected cells, a key update moves the row.
2. **One set of rows, in both directions, at every point.** The relation and the member join present the same rows after any write to either side — inside an open transaction, between two statements, inside one statement, and after `rollback to savepoint`. A row written through the relation is read through the members before commit, and the reverse.
3. **Column names.** Every `logicalColumn` the advertisement maps is the name of a column of the relation. The relation may have more columns. (Validated by the prerequisite.)
4. **Open scans.** A scan of a member that is open while the same statement writes the relation behaves as a scan of the relation itself does under that statement (for example `insert into t select … from t`). The engine does not buffer such a scan for the module.

Decision: the flag is a promise, not a hint. Rejected: letting the engine degrade gracefully when the relation and the members disagree — there is nothing to detect the disagreement with short of reading both sides on every write, which is the cost the flag exists to avoid.

### Who may set it

A module for which the relation and the members are two presentations of one row store under one transaction state: a write to either is visible through the other at once, on the same connection, and both roll back together. A module that stages or caches either side separately — a per-table overlay, member maintenance deferred to commit, a write-behind queue — must leave it unset. A wrapper module that stages writes per table must clear it when it forwards advertisements; `IsolationModule` does (below).

No `quereus.lens.decomp.*` tag sets it, for the reason the prerequisite gives for `rowRelation`: a tag-declared decomposition's members are separately stored tables of a generic module, nothing keeps a second table in step with them, and a tag would let a schema author assert the promise falsely with silent divergence as the result.

### Validation

`validateRowRelation` (added by the prerequisite, called from `validatePrimaryAdvertisement`) pushes, before its early return for an unset `rowRelation`: `storage.membersTrackRowRelation requires storage.rowRelation`. It surfaces through the existing aggregated error `lens: advertisement for logical table '<schema>.<table>' is invalid: …`, before any catalog change. Nothing else about the flag can be validated.

### The isolation wrapper removes the flag

`IsolationModule.getMappingAdvertisements` (`packages/quereus-isolation/src/isolation-module.ts` l.761) returns each forwarded advertisement with `storage.membersTrackRowRelation` removed: copy the advertisement and its storage for one that carries the flag, pass every other advertisement through as the same object. `rowRelation` itself is forwarded, so behind the wrapper the table is read and written through the relation, as the prerequisite designs. The method's comment says the decomposition shape is "isolation-transparent, so a straight delegate is correct"; rewrite it to say the shape and the whole-row relation are, and this one flag is not, and why (promise 2 cannot hold across two per-table overlays).

Decision: remove it unconditionally. Rejected: forward the flag and document the hazard — `insert into app.t …; select … from app.t` inside one transaction would not see its own row. Rejected: a capability by which the underlying module vouches for itself — behind the wrapper the underlying module never sees an uncommitted write, so it has nothing to vouch with.

If `bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes` has landed, `getMappingAdvertisements` on the wrapper is a property wired in the constructor only when the underlying module has the hook. Apply this change to that form: presence still mirrors the underlying; the forwarding body maps the result. That ticket's list of pure forwards then reads "forwards, without `membersTrackRowRelation`".

### The two slots

`LensSlot` gains two optional fields:

```ts
/** The slot writes through this logical table are planned and enforced against, when its storage advertisement sets `membersTrackRowRelation`. Absent ⇒ this slot itself. */
writeThrough?: LensSlot;
/** This slot is the `writeThrough` of a registered slot: never registered, never read from. */
writeOnly?: boolean;
```

`schema/lens.ts` gains `export function lensWriteSlot(slot: LensSlot): LensSlot` returning `slot.writeThrough ?? slot`, and `Schema` gains, beside `getLensSlot` (`schema/schema.ts` l.284):

```ts
/** The slot a write through `tableName` is planned and enforced against: its write slot when it has one, else the slot itself. */
getLensWriteSlot(tableName: string): LensSlot | undefined
```

For a table whose advertisement sets the flag (and which has no override):

- the **read slot** is what the decomposition branch of the compile loop builds today: body from `compileDecompositionBody`, the advertisement stored on the slot, `auxiliaryAccess`, `injectedInds`;
- the **write slot** is what the prerequisite's whole-row branch builds — body `compileNameMatchedBody(logicalTable, logicalSchemaName, rowTable, rowTable.schemaName)`, provenance `{ logicalColumn, source: 'default' }` per column, `attachedConstraints` from `buildLogicalConstraints(logicalTable)`, the read slot's `logicalTable` and `defaultBasis` — with `writeOnly: true` and no `override`, `advertisement`, `auxiliaryAccess` or `injectedInds`.

The write slot must not carry the advertisement for the reason the prerequisite gives: every reader of `slot.advertisement` takes it to mean "this slot's body is the member join" and would attribute the logical rules to members no op writes.

Decision: a second slot object, not a second body field on the one slot. Every write-side analysis already takes a `LensSlot` and reads its body, provenance, advertisement and proof from it (`collectLensRowLocalConstraints`, `collectLensForeignKeyConstraints`, `collectLensSetLevelConstraints`, `hasCommitTimeSetLevelObligation`, `logicalToBasisColumnMap`, `resolveSlotBasisSource`, `makeOwningRelationResolver`, `currentLensVerdict`). Handing them a slot shaped like a name-matched lens over the relation changes none of them. Rejected: `writeBody?: AST.SelectStmt` on the slot — each of those functions would need a "which body" parameter, and the proof stored on the slot could describe only one body.

Decision: compiled once at deploy and kept on the slot, as the read body is. Rejected: synthesizing the write body at each write plan — the proof and its currency snapshot need a stable slot to live on.

### Where they are built

In `deployLogicalSchema`'s compile loop (`lens-compiler.ts` l.106-236). The prerequisite adds a branch, between the override branch and the decomposition branch, taken when there is no override and `advertisement.storage.rowRelation` is set. Split it on the flag: unset ⇒ the prerequisite's single slot; set ⇒ fall through to the decomposition branch for the registered slot, build the write slot from the same parts the prerequisite's branch computes, and assign it to the read slot's `writeThrough` before the read slot is proved. Share the code that computes those parts between the two cases.

An override slot (full, or sparse once `feat-sparse-override-may-read-the-whole-row-relation` lands) gets no write slot: its writes already go through the authored body.

### Which proof says what

Both slots are proved with the unchanged `proveLens`, and both get `recordLensVerdict`. The deploy does not report both proofs whole. Add to `lens-prover.ts`:

```ts
/** The diagnostics of one proof of `slot` that count: for a slot written through another, only what the read body alone determines; for a write slot, everything except how reads are served; all otherwise. */
export function lensDiagnosticsTaken(slot: LensSlot, diagnostics: readonly LensDiagnostic[]): LensDiagnostic[]
```

- From the **write proof** (the slot has `writeOnly`): every diagnostic except `lens.no-answering-structure`. That is what the prerequisite reports for the table, minus the one code that is about serving reads, which this table does not do from the relation.
- From the **read proof** (the slot has `writeThrough`): only `lens.uncovered-column`, `lens.type-mismatch`, `lens.nullability-mismatch` and `lens.no-answering-structure` — what the member join presents and how reads on it are served. Its write-discharge diagnostics (`lens.non-invertible`, `lens.getput-lossy`, `lens.putget-violation`, `lens.pk-not-reconstructible`, `lens.no-backing-index`, `lens.over-restrictive-basis-key`, `lens.unenforceable-conflict-action`, `lens.unrealizable-constraint`) are dropped: they describe a write path this table does not take.
- A slot with neither field: its one proof whole, as today.

The compile loop applies the function to both proofs' `errors` and `warnings`, concatenates write then read, and passes the combined warnings once to `applyAckGovernance` with the read slot. `obligationsByTable` receives the write proof's obligations. `reproveSlot` (l.384) applies the function to the errors it logs.

Why the write proof's conformance diagnostics are kept although no `select` reads the write body: a schema that deploys with the flag must deploy without it, because wrapping the module in `IsolationModule` removes the flag. Observed on current source: logical `w integer` (not null) over a whole table whose `w` is nullable is refused when the lens is the projection over the table (`lens.nullability-mismatch` as an error) and deploys with an advisory when the lens is the member join. If the read proof alone decided conformance, that schema would deploy unwrapped and be refused wrapped.

Why the read proof's write-discharge diagnostics are dropped (observed on current source): with `unique (v)` declared on the whole table and `constraint uq_v unique (v)` on the logical table, the member join reports `lens.no-backing-index` ("enforces via an O(n) commit-time scan … conflict resolution … is otherwise rejected"), while the projection over the table reports nothing and proves the key. Keeping the read proof's advisory would tell the user something the write path no longer does.

Known cost: every NOT NULL logical column read from an optional member gets a `lens.nullability-mismatch` advisory from the read proof, as on a decomposition today (observed for `v` on the test double, whose non-anchor members are all optional). Under promise 2 the advisory is vacuous when the relation declares the column NOT NULL. It stays acknowledgeable through the existing `quereus.lens.ack.*` tag.

Rejected: suppressing that advisory when the write proof raises nothing for the column — a per-column cross-reference between two proofs for an advisory that is acknowledgeable; revisit if a module adopting the flag reports it as noise. Rejected: tagging each diagnostic with its group where it is pushed (about twenty sites for a fact the code already determines). Rejected: one proof over two planning contexts — `currentLensVerdict` re-proves a slot lazily when its basis changes and would need the same split.

The read slot keeps its own obligations. After this ticket only the read-side key-fact gate (`computeLensAssertedKeyFds`, called from `planner/building/select.ts` l.620) reads them, so the facts the optimizer is given about the member join are exactly those a decomposition gets today.

### A logical key is governed by the relation's own key

No special rule: the write proof classifies each logical key against the relation's declared keys, as for any name-matched lens (`classifyKeyConstraint`, `lens-prover.ts` l.1751). A logical key that is a key of the relation is `proved`: no commit-time count check is planned, `rejectUpsertOnCommitTimeSetLevelKey` and the commit-only conflict-clause refusal do not fire, and conflicts are resolved by the relation. A logical `on conflict replace` / `ignore` the relation's key does not itself declare is refused at deploy (`rejectBasisGovernedConflictActionForProvedKey`, l.1998). A logical key the relation does not declare is enforced at commit with the usual advisory. Observed: with `unique (v)` on both sides, through the projection `insert or ignore … values (2, 10)` over `(1, 10)` is skipped, `insert … values (3, 10) on conflict (v) do update set w = 99` updates the row, and a plain duplicate fails with `UNIQUE constraint failed: t (v)`; through the member join the first two are refused at plan time.

### Routing in the planner

Add to `planner/mutation/propagate.ts`, beside `decompositionStorage`:

```ts
/** The view a write is lowered against: a lens view written through a whole-row relation presents that relation's body; any other view is returned as is. An ephemeral target is never a lens view. */
export function writeFacingView<V extends MutableViewLike>(schemaManager: SchemaManager, view: V): V
```

It returns `{ ...view, selectAst: slot.writeThrough.compiledBody }` when the registered slot for `view.schemaName` / `view.name` has `writeThrough`, else `view`.

- `buildViewMutation` (`planner/building/view-mutation-builder.ts` l.67): after `validateMutationTags` and the `recordDependency` call, compute `const written = writeFacingView(ctx.schemaManager, viewIn)` and use `written` wherever the function now reads `viewIn.selectAst` — `bodySelect`, `rejectDataModifyingBodyCTE`, `storedBodyEnv`, and the marked clone `view`. The dependency stays recorded against `viewIn`, the registered object (the tracker holds a weak reference to it; the existing comment explains why).
- Slot lookups: replace `getLensSlot(view.name)` with `getLensWriteSlot(view.name)` in `decompositionStorage` (`propagate.ts` l.193), in `analyzeView`'s read-only gate (`single-source.ts` l.500), and in `view-mutation-builder.ts` at l.341 (`isLensWrite`), l.535 (`lensRowLocalConstraints`), l.549 (`lensForeignKeyConstraints`), l.569 (`lensParentSideForeignKeyConstraints`), l.581 (`lensSetLevelConstraints`), l.711 (`lensRowLocalDecompositionUpdateConstraints`), l.820 (`buildDecompositionRowLocalChecks`) and l.917 (`rejectUpsertOnCommitTimeSetLevelKey`).

With that, `decompositionStorage` returns `undefined` for such a table (the write slot has no advertisement), `isJoinBody` is false for the swapped body, and `propagate` takes the single-source branch (`rewriteViewInsert` / `rewriteViewUpdate` / `rewriteViewDelete`). The base op is planned by the ordinary builders against the relation and carries `lensRouted = true`. An `update` or `delete` finds its rows by scanning the relation, not the members; only a `select`, and a subquery or source that names the logical table, reads the member join.

### Logical foreign keys follow the write slot

Every parent-side site finds "the basis table a logical parent's rows live in" with `resolveSlotBasisSource(slot, schemaManager)`, which is undefined for a join body, and skips the slot. On the read slot of a flagged table that would restore today's gap for a decomposition parent (a restricted delete succeeds; cascade and set null do not happen), which the prerequisite closes for an unflagged one. So every parent-side site, and the parent lookup of the child-side redundancy check, reads the write slot. All of them switch together, because the gate, the suppression set and the two walkers are documented as consistent with one another (`buildLensBasisFkGate`'s comment: the gate's omission matches the run-time skip).

- `schema/lens-fk-discovery.ts`: `export function* allLensWriteSlots(schemaManager: SchemaManager): Iterable<LensSlot>` yielding `lensWriteSlot(slot)` for every slot of every schema. The five nested `for (schema of _getAllSchemas()) for (slot of schema.getAllLensSlots())` loops iterate it instead:
  - `findLogicalParentFkRefs` (l.356; loop at l.365-366) — so each returned `childSlot` is the child's write slot and `matchingBasisFksCore` (l.260) compares against the child's relation;
  - `buildLensBasisFkGate` (l.422; l.424-425);
  - `basisFksOverriddenByDivergentLensFk` (l.487; l.499-500);
  - `executeLensForeignKeyActions` (`runtime/foreign-key-actions.ts` l.720; l.742-743);
  - `assertLensRestrictsForParentMutation` (l.972; l.996-997).
- `lensForeignKeyRedundant` (`planner/mutation/lens-enforcement.ts` l.1020): look the parent up with `getLensWriteSlot` (l.1032).
- `lensParentSideForeignKeyConstraints` (`view-mutation-builder.ts` l.563): `getLensWriteSlot` (l.569), listed above.

Rejected: resolving the relation inside `resolveSlotBasisSource` — that function also tells the read path and the prover that a body is a single table, and the read body is not.

Unchanged: the rule that only a write routed through a lens view bears logical foreign-key semantics (`executeForeignKeyActionsAndLens`, `foreign-key-actions.ts` l.228): `delete from main.t` directly still runs only basis-declared actions. The lookup at `lens-fk-discovery.ts` l.50 reads only `logicalTable`, which both slots share.

### What each consumer of the slot sees

| consumer | sees |
| --- | --- |
| `select … from app.t` (registered view body; `select.ts` l.620 key facts; auxiliary-access marker; existence inclusion dependencies) | read slot |
| body a write is lowered against; `analyzeView` read-only gate; row-local, foreign-key (both sides) and set-level collectors; `hasCommitTimeSetLevelObligation`; `rejectUpsertOnCommitTimeSetLevelKey`; `decompositionStorage` | write slot |
| the run-time logical foreign-key walkers, the basis-FK gate and the divergent-action suppression set | write slot |
| RETURNING, data-change events, watches, change capture, materialized-view maintenance, basis foreign-key checks and actions | the relation, because it is the table written |
| deploy diagnostics | split as above |
| deploy report `obligationsByTable` | write proof |
| deployment snapshot, `notifyLensDeployment` and `quereus_basis_backfill` | read slot (they describe what backs the rows a read returns) |
| `view` plan dependency | the registered view object |

### Plan invalidation

The base op is built by the ordinary insert / update / delete builders against the relation, so the plan depends on that table like any direct statement: `alter table … add constraint` drops it, and the re-plan reads the unchanged write body against the new `TableSchema` (observed, see Evidence). `currentLensVerdict` re-proves the write slot when a basis record its proof read is replaced, and the read slot when one of its own is. A re-`apply schema` of the logical schema rebuilds both slots and fires `lens_view_replaced` as today. Dropping or renaming a column of the relation breaks the write plan with a column-not-found error until the logical schema is applied again — the staleness every compiled lens body has.

### Introspection

- `quereus_effective_lens`: add a last column `write_relation` (text, nullable): `'<schema>.<table>'` of the relation writes go through when the slot has `writeThrough`, `null` otherwise (including the prerequisite's unflagged table, whose `effective_sql` already names the relation). `effective_sql`, `advertised_member` and `advertisement_anchor` stay those of the read body. Compute `inverse` from `lensWriteSlot(slot)`. Appended last so positional readers of the existing columns are unaffected.
- `view_info`: call `deriveViewInfo(db, writeFacingView(db.schemaManager, view))` (`func/builtins/schema.ts` l.1061), so `effective_targets` names the relation (`["t"]`) rather than the members. Observed today: the member join reports `["t__col_id","t__col_v","t__col_w"]`, the projection `["t"]`. `column_info` is left alone: it also reports read facts of the body, and every column is writable on both paths.

### Coordination with open tickets

- `bug-decomposition-conflict-clause-orphans-member-rows` and `bug-view-write-fan-out-is-not-atomic-inside-a-transaction` change the member fan-out. A write routed through the whole-row relation is not a fan-out: no plan-time refusal the first adds applies to it and the second's savepoint does not wrap it. This holds automatically for anything placed behind `decompositionStorage(ctx, view)` being defined; code that reads the slot's advertisement or proof directly on the write path must read it through `getLensWriteSlot`.
- `feat-sparse-override-may-read-the-whole-row-relation`: an override slot has no write slot, flag or not.
- `bug-lens-parent-fk-actions-skip-multi-table-parent` (blocked) still describes join-backed parents and decompositions that name no whole-row relation; `lensWriteSlot` returns their read slot, so they are skipped exactly as today.

## Evidence (run 2026-12-09 on current source)

The engine can be made to behave as designed without patching it. With the prerequisite's test double (one memory table `main.t (id integer primary key, v integer, w integer null, constraint v_pos check (v > 0), constraint vw check (w is null or w > v))`, per-column members `t__col_id`, `t__col_v`, `t__col_w` over the same rows on the same connection), deploy two logical schemas over the same basis: `r` with no override (reads the member join) and `w` with a full override `view t as select id, v, w from main.t` (the single-source write path this ticket routes to). Writing through `w.t` and reading through `r.t` gave:

- `CHECK constraint failed: v_pos (v > 0)`, `CHECK constraint failed: vw (w is null or w > v)`, `NOT NULL constraint failed: t.v`; zero member writes issued; `r.t` then reads `(2, 5, null)`.
- In one transaction: rows inserted through `w.t` are read through `r.t`; after `savepoint s1`, an update and a delete through `w.t` are read through `r.t`; `rollback to savepoint s1` restores the earlier rows. `insert into w.t (id, v) select id + 10, v + 1 from r.t` and `update w.t set v = (select max(v) from r.t) + 1 where id = 1` leave `(1, 12, 20), (2, 5, null), (11, 11, null), (12, 6, null)`.
- Materialized view over `main.t`: `[(2, 21)]` after insert / update / delete; `Integrity assertion failed: no_bad [(1)]`; a basis `on delete cascade` leaves `c = [(20, 2)]`.
- `insert or ignore`, `insert or replace`, `insert … on conflict (id) do update`, `insert … returning id, v, w` (`[(3, 8, null)]`), `update w.t set id = 30 where id = 3` and `delete from w.t where w is null and v = 7` all behave as on `main.t`.
- All eight statements of the singleton table in `bug-decomposition-conflict-clause-orphans-member-rows` § Second arm give the "direct basis result" through a lens over a `primary key ()` table.
- A prepared `insert into w.t (id, v) values (?, ?)` run again after `alter table main.t add constraint v_small check (v < 100)` fails with `CHECK constraint failed: v_small (v < 100)`.
- Logical foreign key `c.tid references t(id) on delete <action>`, parent row deleted through the lens: with the parent read as the member join, all three actions do nothing and the delete succeeds; with the parent as the projection, `cascade` leaves `c = [(20, 2)]`, `restrict` fails with `FOREIGN KEY constraint failed: DELETE on 't' violates RESTRICT …`, `set null` leaves `c = [(10, null), (20, 2)]`.
- Deploy diagnostics per body: member join — `lens.nullability-mismatch` advisory for `v`; also for `w` when declared NOT NULL; `lens.no-backing-index` for `uq_v`. Projection — none; `w` NOT NULL refused.

What the emulation does not exercise is the indirection this ticket adds: finding the write slot from the logical table, swapping the body in `buildViewMutation`, and composing two proofs.

## Edge cases & interactions

Differences from the prerequisite's unflagged table are on the read side only; the write side is the prerequisite's by construction (same body, same builders).

- **Reads inside the writing transaction and statement** rest on promise 2. Test 3 pins it for the double.
- **A statement that reads the logical table while inserting into it** (`insert into app.t select … from app.t`): the routed write does not buffer its source, so a member scan may be open while the relation is written. Rests on promise 4. Observed on the double, which reads each scan fully before yielding. UPDATE and DELETE scan the relation itself and are drained by the executor unless the module declares `scanSnapshotIsolation`, as for direct DML.
- **A NULL written to an optional member's column**: the relation is written with NULL and the module removes the cell (promise 1). It is what makes `insert or replace … values (2, null)` on a singleton come out right when read back through the members.
- **Surrogate shared key**: the anchor key column's declared default is not evaluated by the engine for a lens insert; the module allocates as it does for a direct insert on the relation. By inspection (no member op is planned).
- **EAV pivot members**: read through the member join as today; not written by the engine. By inspection.
- **A one-column UPDATE** reaches the module as a full-row update of the relation rather than one member write. Neutral: it is what a direct update does.
- **Logical row-local checks and logical NOT NULL** are enforced in the single-source form, at row time, over the relation's columns, honouring the statement's OR clause. A logical rule provably the same as one the relation declares may be elided, which is sound because the relation's own rule fires. By inspection of `collectLensRowLocalConstraints` on a slot without an advertisement.
- **The propagated child write of a logical foreign key** is issued as DML against the logical child view, so it re-enters `buildViewMutation` and is itself routed through the child's whole-row relation when the child has one. By inspection of `executeLensFkActionsForParentSlot` (`foreign-key-actions.ts` l.823).
- **Parent values read off the written row**: `logicalToBasisColumnMap(writeSlot)` maps logical columns to the relation's columns, and the row the executor hands the walker is the relation's row. Test 6.
- **A basis foreign key between two relations equivalent to the logical one**: same action ⇒ the lens walker elides and the basis action runs once; different action ⇒ the basis one is suppressed and the logical one runs (`docs/lens-constraints.md` § Divergent basis-vs-lens actions). By inspection.
- **Child-side elision** (`lensForeignKeyRedundant`): a logical foreign key whose child and parent are both written through relations that carry an equivalent basis foreign key is not double-checked. Sound because the child write goes through the relation, where the basis key is checked.
- **`enforcedLogicalFks(slot)`** (`lens-fk-discovery.ts` l.151) reads the stored obligations of whichever slot it is given; both slots classify every logical foreign key `enforced-fk` (the classification reads no basis), so the set is the same.
- **Gate rebuild**: `SchemaManager.invalidateLensFkGate()` is already called on every deploy, the only place slots change.
- **Escalation policy on `lens.no-answering-structure`**: judged on the members with the flag and on the relation without it, so a table whose policy promotes that code to an error can deploy in one composition and not the other. Inherent: the two compositions serve reads from different structures.
- **The deployment snapshot differs between the flagged and the unflagged table** (member join with `surrogateMemberKeys` against the projection over the relation). `quereus_basis_backfill` diffs the previous and current snapshots of one `Database`; a module that turned the flag on between two applies in one process would have its members listed as new relations to backfill, which is wrong (the rows are there). A module sets the flag from the start, and wrapping happens at registration, so this is not reached; no handling.
- **Override present** (full or sparse): no write slot; unchanged.
- **A sparse override reading members directly** writes members through the authored body and skips the relation's rules. Out of scope; the author chose member-level storage.
- **Ephemeral targets** (a CTE-name or inline-subquery DML target): `writeFacingView` returns them unchanged. By inspection of the `ephemeral` guard.
- **Re-proving** logs, per slot, only the errors `lensDiagnosticsTaken` keeps for it. By inspection of `reproveSlot`.
- **Behind the isolation wrapper**: the flag is gone, so everything above is unreachable and the prerequisite's behaviour holds. Tests 8 and 9.
- **Direct DML on a member relation** stays the module's business; promise 2 covers what the engine then reads.

## Tests

In `packages/quereus/test/lens-whole-row-relation.spec.ts`, with the prerequisite's double extended by a public switch `advertiseMembersTrack` (default `false`) that sets `storage.membersTrackRowRelation`. Setup as in Evidence unless stated; statements go through `app.t`.

1. **the prerequisite's write-side tests hold in both modes** — run the prerequisite's tests of CHECK and NOT NULL, the materialized view, the global assertion, the basis cascade, conflict clauses / upsert / RETURNING, the singleton's eight cases, logical rules, and the prepared statement after `alter table`, parameterized over `advertiseMembersTrack` `false` and `true`, with unchanged expectations. (One loop over the existing cases, not copies.)
2. **reads use the members and writes use the relation** — flag on. After `insert into app.t (id, v) values (1, 10)` and `select id, v, w from app.t`: `memberWrites` is empty, `memberScans` is non-empty, and the row is `(1, 10, null)`. `insert into app.t (id, v) values (2, -1)` → `/CHECK constraint failed: v_pos/`.
3. **a lens write is read through the members inside the transaction** — flag on. `begin`; insert `(1, 10, 20), (2, 5, null)`; `select id, v, w from app.t` returns both; `savepoint s1`; update id 2 to `(6, 7)`, delete id 1; read → `[(2, 6, 7)]`; `rollback to savepoint s1`; read → the two original rows; `insert into app.t (id, v) select id + 10, v + 1 from app.t` then read → ids `1, 2, 11, 12`.
4. **the deploy takes conformance from both proofs and write discharge from the relation** — flag on. (a) logical `w integer` over a nullable `w`: `apply schema app` rejects with `/lens\.nullability-mismatch/`, as without the flag. (b) `unique (v)` declared on `main.t` and `constraint uq_v unique (v)` on the logical table: `quereus_lens_advisories('app')` lists no `lens.no-backing-index`; `insert or ignore into app.t (id, v) values (2, 10)` over `(1, 10, null)` leaves one row; `insert into app.t (id, v) values (3, 10) on conflict (v) do update set w = 99` → `(1, 10, 99)`. (c) the base schema lists `lens.nullability-mismatch` for `v` with the flag and nothing without it.
5. **introspection names the relation** — flag on. `quereus_effective_lens('app', 't')`: `write_relation = 'main.t'` on every row, `effective_sql` contains `t__col_id`, `advertisement_anchor = 't__col_id'`; `view_info` for `app.t`: `effective_targets = '["t"]'`. Flag off: `write_relation` is null.
6. **a logical foreign key acts on a parent read through its members** — flag on; basis `c (id integer primary key, tid integer null)`, logical `c { id integer primary key, tid integer null, constraint fk_t foreign key (tid) references t(id) on delete <action> }`, `pragma foreign_keys = true`, rows `t: (1, 10), (2, 20)`, `c: (10, 1), (20, 2)`, then `delete from app.t where id = 1`. Table-driven: `cascade` → `c` = `[(20, 2)]`; `restrict` → `/FOREIGN KEY constraint failed: DELETE on 't' violates RESTRICT/` and `main.t` keeps ids `1, 2`; `set null` → `c` = `[(10, null), (20, 2)]`.
7. **the flag without a whole-row relation aborts the deploy** — a subclass of the double returning the flag with `rowRelation` removed: `apply schema app` rejects with `/membersTrackRowRelation requires storage\.rowRelation/`.

In `packages/quereus-isolation/test/mapping-advertisement-forwarding.spec.ts`:

8. **the wrapper forwards advertisements without the flag** — an underlying stub (`MemoryTableModule` subclass) returning one `primary-storage` advertisement with `rowRelation` and the flag, and one `auxiliary-access` advertisement; `new IsolationModule({ underlying }).getMappingAdvertisements!(db, schema)` returns the first with `storage.membersTrackRowRelation === undefined` and `rowRelation` / `anchorRelationId` / `members` / `sharedKey` unchanged, and the second as the same object.

In `packages/quereus-isolation/test/lens-whole-row-relation.spec.ts` (from the prerequisite):

9. **behind the wrapper the flag changes nothing** — the prerequisite's wrapper test with its stub also setting the flag; expectations unchanged (a lens insert is read back in the transaction, a CHECK refuses, `rollback` undoes, a committed insert is in `main.t` and the member table stays empty).

## Docs

- `docs/lens-default-mapper.md` § The whole-row relation (added by the prerequisite): the flag, the four promises, who may set it, that the engine validates only that it accompanies `rowRelation`, what it changes (reads through the member join, writes through the relation), and that the isolation wrapper removes it and why. § The `put` fan-out and § Current limitations: a flagged table is written through its relation, so the fan-out and its limits do not apply to it.
- `docs/lens-constraints.md` § Foreign key: a logical table written through a whole-row relation is reverse-mapped from that relation whether or not its reads use the members. § Conflict actions on a logical key: such a table's logical keys are governed by the relation's keys. § Double-enforcement and redundancy elision: "single-source" includes a table written through its whole-row relation.
- `docs/lens-prover.md` § Coverage checklist: which diagnostics each of the two proofs supplies for a flagged table. § When the verdict is recomputed: both slots are re-proved lazily, each against the basis records its own proof read.
- `docs/lens.md` § `quereus_effective_lens(schema, table)`: the `write_relation` column.
- `docs/module-capabilities.md`: the `getMappingAdvertisements` row of the surface inventory (l.43) and the wrapper note (l.63) — the wrapper forwards advertisements without `membersTrackRowRelation`. `packages/quereus-isolation/README.md` "Transparent hook forwarding" (l.136): the same note.
- Doc comments: `StorageShape.membersTrackRowRelation`, `LensSlot.writeThrough` / `writeOnly`, `lensWriteSlot`, `Schema.getLensWriteSlot`, `decompositionStorage`, `IsolationModule.getMappingAdvertisements`.

## Open points for the plan stage

- Whether any module will set the flag. Lamina's production composition is behind the wrapper; confirm a composition exists that keeps the promises before spending the work.
- Whether the deployment snapshot should also name the write relation of a flagged table, for a host that reacts to `notifyLensDeployment`.
- Whether the read slot should be given the relation's proved keys as optimizer facts. Sound under promise 2, but `computeLensAssertedKeyFds` reads the slot's own obligations; left as today here.
- The flag's name.

## TODO

1. Flag and wrapper
   - Add `membersTrackRowRelation?: boolean` to `StorageShape` with the promises as its doc comment; validate that it accompanies `rowRelation`.
   - Make `IsolationModule.getMappingAdvertisements` remove it; rewrite its comment.
2. Slots and proofs
   - Add `writeThrough` / `writeOnly` to `LensSlot`, `lensWriteSlot`, and `getLensWriteSlot` to `Schema`.
   - Build both slots in the compile loop for a flagged table, sharing the prerequisite's whole-row parts.
   - Add `lensDiagnosticsTaken`; prove both slots, compose diagnostics, report the write proof's obligations; make `reproveSlot` log through it.
3. Routing
   - Add `writeFacingView`; use it in `buildViewMutation`.
   - Switch the listed lookups to `getLensWriteSlot`.
   - Add `allLensWriteSlots`; route the five foreign-key loops and the `lensForeignKeyRedundant` lookup through the write slot.
4. Introspection
   - `write_relation` column and write-slot `inverse` in `quereus_effective_lens`; write-facing `view_info`.
5. Tests and docs
   - Extend the double; add tests 1-9; update the docs listed above.
   - Run `yarn build`, `yarn lint`, `yarn typecheck`, `yarn docs:check`, `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/isolation test`.
