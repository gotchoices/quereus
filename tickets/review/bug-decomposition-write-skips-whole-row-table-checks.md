description: A storage module can now tell the engine which plain table holds a decomposed table's rows whole, and writes through the logical schema go to that table — so the rules declared on it (checks, required columns, cascades, materialized views) finally apply instead of being silently skipped.
architecture: docs/lens-default-mapper.md#the-whole-row-relation
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape.rowRelation (l.78-118) — the new optional field and what a module states by setting it
  - packages/quereus/src/schema/lens-compiler.ts  # the whole-row branch of deployLogicalSchema's compile loop (l.151-179); compileNameMatchedBody (l.765); validateRowRelation (l.2116); resolveBasisRelation now takes a BasisRelationRef
  - packages/quereus/src/planner/mutation/propagate.ts  # doc comment only: why such a slot never reaches the fan-out
  - packages/quereus/src/schema/basis-backfill.ts  # comment only: the NOTE tripwire below
  - packages/quereus/test/util/whole-row-module.ts  # the test double (new)
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # 20 cases (new)
  - packages/quereus-isolation/test/lens-whole-row-relation.spec.ts  # the wrapped composition (new)
  - docs/lens-default-mapper.md  # new § The whole-row relation; validation sentence; put fan-out scope sentence
  - docs/lens-constraints.md  # § Double-enforcement: on which path the basis write's own check fires
  - docs/lens.md  # § quereus_effective_lens: when both advertisement columns are NULL
----
<!-- resume-note -->
RESUME: A prior agent run on this ticket did not complete.
  Prior run: 2026-12-11T16:24:19.848Z (agent: claude)
  Log file: C:\Projects\quereus\tickets\.logs\bug-decomposition-write-skips-whole-row-table-checks.review.2026-12-11T16-24-19-848Z.log
Read the log to see what was done. Resume where it left off.
If the prior run hit a timeout or repeated error, be cautious not to rush into the same situation.
<!-- /resume-note -->

# What landed

`StorageShape` gained an optional `rowRelation?: BasisRelationRef`. A module whose storage keeps the same rows both whole (`store.t`) and decomposed into per-column members (`t__col_id`, `t__col_v`, …) names the whole table there. When a logical table's resolved `primary-storage` advertisement sets it **and** the table has no `view T as …` override, its default lens is compiled as the name-matched projection over that relation — `select <logical columns> from <relation>` — for reads and for writes, and the slot carries **no** advertisement. It is then an ordinary single-source slot, the same thing a logical table over a memory table gets.

That one change is the whole fix. The defect was that a default lens over a decomposition writes the *members*, so the DML executor ran its checks and its post-write pipeline for the members only: the whole table's CHECK and NOT NULL rules, its defaults, and the materialized views, global assertions, change capture and foreign-key actions that depend on it were all skipped, because nothing wrote it. A write through the relation is ordinary DML on one table, so every one of those is the executor's own behaviour — no second copy of its per-row pipeline, and nothing that depends on a write to one table being visible through another inside an open transaction (which is what rules the arrangement sound behind `@quereus/isolation`).

This ticket also resolves `bug-decomposition-write-skips-whole-row-table-maintenance`, which the fix stage had already merged into it; no ticket file for it remains on the board.

## Validation at advertisement resolution

`validateRowRelation` runs inside `validatePrimaryAdvertisement`, so each failure joins the existing aggregated `lens: advertisement for logical table '<s>.<t>' is invalid: …` error thrown before body compilation and before any catalog change. Five checks: the reference resolves; the table is an ordinary writable table (not a maintained table's stored rows, not read-only); it is not itself a member; it carries every logical column the advertisement maps; and, absent an override, every column the logical table declares. The first three are a chain and stop at the first failure. Column names compare case-insensitively; a missing column is reported once.

## What the reviewer should know about the trade

Two things are given up for a table addressed this way, both intended and both documented:

- **Per-column reads through the default lens.** A read goes to the relation; its own access planning decides what is read. The members stay advertised for overrides, auxiliary access and the saved split-read design (`backlog/feat-lens-reads-members-while-writing-the-whole-row-relation`).
- **Stricter proving.** The table is proved exactly as a name-matched lens over a table is, so a logical NOT NULL column over a nullable column of the relation is a `lens.nullability-mismatch` **error** where the member join demoted it to an advisory. Pinned by the last test.

The slot deliberately drops the advertisement rather than keeping it and teaching each reader about the field. Seven readers of `slot.advertisement` take it to mean "this slot's body is the member join" — the write router, the lens-constraint member attribution and its deferred re-read hop, the surrogate-member record in the deployment snapshot, the prover's optional-member nullability demotion, and `quereus_effective_lens`. Dropping it is one site instead of seven. The consequence is that introspection describes a plain single-table lens: `advertised_member` and `advertisement_anchor` are NULL, `effective_sql` is the projection, `view_info`'s `effective_targets` is `["t"]`. Nothing reports "stored as a decomposition, addressed whole" — only the module that advertised the members knows they are there.

## Tests added

`packages/quereus/test/lens-whole-row-relation.spec.ts` — a spec, not sqllogic, because the logic runner registers only the default module and has no per-file module hook. 20 cases:

| case | what it verifies |
| --- | --- |
| without the field the lens still reads and writes the members | the test double itself, the unchanged fan-out branch, **and** that the defect is still there without the field (a member write lands in the whole table with `v = -1`, violating `v_pos`) |
| four validation rejections (missing table, a member, a materialized view, a table missing a mapped column) | each of the five checks except the override-gated one, each aborting the deploy with no slot registered |
| reads and writes the relation, touching no member | the branch is taken: zero member scans, zero member writes, and `quereus_effective_lens` reports `select id, v, w from main.t` with both advertisement columns NULL |
| CHECK rules reject a write | the two CHECKs of the whole table on insert and on update, with the basis unchanged after the refusal |
| NOT NULL rules reject a write | a logical nullable column over a NOT NULL column of the relation — the lens admits the omission, the relation refuses it |
| the relation's declared default | a column the insert omits takes the relation's default; a column the update does not assign keeps its stored value |
| materialized view | insert / update / delete through the lens all maintain a view over the whole table |
| global assertion | an assertion over the whole table is checked |
| basis foreign key `on delete cascade` | the cascade runs off a lens delete |
| prepared statement + `alter table … add constraint` | plan invalidation reaches the next run |
| conflict clauses, upsert, RETURNING | `insert or ignore`, `insert or replace`, `on conflict (id) do update`, `returning` on the logical row |
| singleton conflict clauses (8 sub-cases, fresh database each) | the `primary key ()` oracle of `bug-decomposition-conflict-clause-orphans-member-rows` § Second arm, every case giving the direct-basis result |
| logical CHECK | a logical rule still rides the relation's write (`CHECK constraint failed: lens:lv`) |
| logical foreign key, three actions | `cascade`, `set null`, `restrict` on a logical parent — the gap `blocked/bug-lens-parent-fk-actions-skip-multi-table-parent` describes, closed for a parent that names a whole-row relation |
| deploy parity | the nullability mismatch is an error with the field, and the same schema deploys without it |

`packages/quereus-isolation/test/lens-whole-row-relation.spec.ts` — one case behind the wrapper: inside a transaction a lens insert is read back through the lens, the relation's CHECK refuses the next one, `rollback` leaves nothing, and a committed lens insert is in `main.t` with `main.t_v` still empty. This is the test that matters for the rejected designs: the wrapper stages each table's writes in its own per-connection overlay, so anything that wrote the whole table and read the members back inside one transaction would fail here. **Build before running it** — the isolation package imports the engine through its built `dist`.

### The test double

`packages/quereus/test/util/whole-row-module.ts` (a plain helper; the mocha glob collects only `*.spec.ts`). There is exactly **one** row store: the whole table, an ordinary memory table. The module owns only the member tables, each a per-column view onto the whole table's rows, read and written through the memory module's backing host on the connection a direct statement on that table uses. That is what makes the double faithful: the whole table is a real memory table with the engine's own constraints, transactions, materialized views and foreign keys, so with `advertiseRowRelation = false` the double *reproduces the bug* and with it on the lens addresses the table directly. `memberScans` / `memberWrites` record what the members saw. Naming is the contract: `<whole>__col_<column>`, split on the last `__col_`; the anchor is the member of the first primary-key column and is key-only; a `primary key ()` whole table gets `(value)` members. The split-read follow-up ticket needs this same double.

## Known gaps and judgment calls for the reviewer

- **A full override on an advertised table still drops every logical rule.** Found while checking this ticket, pre-existing, and *not* fixed here: `implement/bug-override-on-advertised-table-drops-logical-rules`. The override branch is untouched by this change.
- **An `auxiliary-access` advertisement's `rowRelation` is ignored** — not validated, not used; only the single `primary-storage` advertisement's field is read. I documented that on the field rather than adding a validation error, on the grounds that an auxiliary advertisement describes a read-path structure and a `rowRelation` on one means nothing. A reviewer may reasonably want it rejected instead of silently ignored; it is a one-line check in `validateAuxiliaryAdvertisement` if so.
- **The compile branch keeps a defensive throw** for a `rowRelation` that does not resolve, though `resolveAdvertisement` has already validated it and thrown. Deliberate (the branch would otherwise compile a body over `undefined`), but it is dead code under the current call order.
- **No rule relates the relation's primary key to the logical key.** The prover classifies each logical key against the relation's declared keys as for any name-matched lens, so a logical key the relation does not declare is enforced at commit with the usual advisory. Not validated, by design.
- **Tripwire parked, not filed** (`packages/quereus/src/schema/basis-backfill.ts`, `NOTE:` at the new-relation loop): a module that flipped its advertisement from members-only to naming a whole-row relation between two applies in one process would have that relation listed as needing backfill, though its rows are already there. Unreachable today — a module sets the field from the start — and the fix would be for the snapshot to record *why* a relation is new, not just that it is.
- **The parent-side foreign-key gap is not closed in general.** `blocked/bug-lens-parent-fk-actions-skip-multi-table-parent` still stands for join-backed parents and for decompositions that name no whole-row relation.
- **Behaviour change for a module that already advertises and relies on the fan-out:** none, unless it sets the new field. Nothing reads `rowRelation` that a module did not set.

## Validation run

From `C:\Projects\quereus`: `yarn build`, `yarn lint`, `yarn typecheck`, `yarn docs:check`, `yarn workspace @quereus/quereus test` (11340 passing, 23 pending, 0 failing), `yarn workspace @quereus/isolation test` (483 passing, 0 failing). No pre-existing failures surfaced, so no `.pre-existing-error.md` was written. The two comment-only edits (`mapping-advertisement.ts` doc sentence, `basis-backfill.ts` tripwire) landed after the full build; `yarn workspace @quereus/quereus typecheck` and `yarn docs:check` were re-run clean afterwards, and neither changes emitted code.
