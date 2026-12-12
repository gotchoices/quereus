description: The project's single list of code rules that must always hold has grown to just under the 12,000-word limit every design document must stay inside, so the next rule anyone adds will fail the documentation check; a human needs to decide whether that list is split up, exempted from the limit, or kept small by pruning.
architecture: docs/doc-conventions.md#the-invariant-register
files:
  - docs/invariants.md (11,850 words after the lens area landed; `wc -w docs/invariants.md`)
  - docs/doc-conventions.md (§ The invariant register — "one file, read end-to-end in one sitting"; § The size ratchet — the 12,000-word cap)
  - scripts/check-docs.mjs (`INVARIANTS_PATH`, `checkInvariants`, the size check)
  - docs/.doc-budget.json (empty `ratchet` map — no doc is grandfathered any more)
----
**Blocked — category (a): the specification contradicts itself.** It unblocks when a maintainer picks one of the options below (or edits the recommended text). Two written rules now collide: `docs/doc-conventions.md` says the invariant register is **one file** (`docs/invariants.md`), and the same document caps **every** doc at 12,000 words with no grace band. The register measures 11,850 words, so the documentation check (`yarn docs:check`) already prints a near-cap notice for it, and the next invariant of normal size (about 150 words with its metadata) turns the build red.

**Update (2026-11-17, release prep):** it already went red. `create-table-names-every-unnamed-constraint` grew SCH-005 and took the register to 12,026 words. SCH-005 was tightened back under its 120-word entry limit, which leaves the register at 11,987 words, 13 under the cap. The next invariant added to any area fails `yarn check`.

**Update (2026-12-12, review of `bug-join-reordering-permutes-select-star-columns`):** it went red a second time, and this time an invariant shipped first and the check was not run. That ticket's implement pass added `OPT-065` (266 words with its metadata), taking the register from 11,986 to 12,252 words — `yarn docs:check` failed at commit `ticket(implement): bug-join-reordering-permutes-select-star-columns`, which ran lint, typecheck and tests but not `docs:check`. The review pass brought it back green by trimming OPT-065 to 120 words (its exposition moved to `docs/optimizer.md` § Attribute ID Preservation, the `doc:` target) and by cutting the register's preamble down to a pointer at `docs/doc-conventions.md` § The invariant register, which already stated the entry grammar, the ID ordering, the back-link slug form and what the checker verifies.

The register is now at **exactly 12,000 words — zero room**. Option 4 ("keep it under the cap by pruning or tightening") has been exercised twice and is spent: there is no duplicated preamble left to reclaim, so the next invariant in any area fails `yarn check` with no in-ticket remedy short of evicting an existing entry. The count of invariants held back here for lack of room is now nine.

## Background, for a reader with no context

`docs/invariants.md` is the list of statements the code must always satisfy — "a logical removal never drops basis storage", "every registered optimizer rule declares its side-effect mode". Each entry is at most 120 words, names the code that upholds it and the test that guards it, and the checker verifies those pointers still exist. Topic docs link to entries by their heading anchor (126 such links across `docs/` and source today).

The register is organised by area. Measured with `awk '/^## /{…}' docs/invariants.md` (words per `##` section):

| Area | Words |
| --- | --- |
| OPT — Query optimizer | 5,240 |
| MV — Materialized views | 3,210 |
| SCH — Schema | 1,012 |
| VU — View updateability | 985 |
| LENS — Lens | 657 |
| RT, SYNC, TXN | 166 / 128 / 156 |
| Preamble | ~240 |

## How this surfaced

`debt-docs-split-lens-when-stable` split `docs/lens.md` and was asked to fill the reserved `LENS` area. Its first draft had 11 lens invariants (about 1,500 words), which put the register at 12,691 words and failed the check. It shipped the 6 strongest (657 words) instead. The other 5 are drafted at the end of this ticket so they are not lost.

## Options

1. **RECOMMENDED DEFAULT — split the register by area, keep the cap.** One file per area (`docs/invariants-opt.md`, `docs/invariants-mv.md`, …), with `docs/invariants.md` reduced to the preamble plus a table of areas. The checker's Check B iterates every `docs/invariants*.md` instead of one path, and keeps enforcing ID uniqueness and ascending order across the set. Proposed replacement for the first paragraph of `docs/doc-conventions.md` § The invariant register:

   > The register is one file per area — `docs/invariants-<area>.md` — indexed from `docs/invariants.md`. An area file is read end-to-end against the code in one sitting; that is the whole point of it — an invariant buried in the middle of a 38,000-word doc is an invariant nobody audits.

   Cost: every back-link (`invariants.md#opt-014--…`) is repointed to its area file — mechanical, and the checker already fails on any link left dangling. The largest area (OPT, 5,240 words) gets plenty of room.
2. **Exempt the register from the word cap.** One line in the checker and one sentence in the conventions. Cheapest, but the cap exists so that no doc grows past what someone can re-read against the code, and the register is the doc whose entire purpose is being re-read against the code.
3. **Grandfather the register in the ratchet** (`node scripts/check-docs.mjs --update-ratchet --force`). This buys 500 words of grace once, then the same question returns. The conventions treat a forced raise as an exceptional event, not routine.
4. **Keep it under the cap by pruning or tightening entries.** Keeps both rules literally, but every new invariant then has to evict or compress an existing one, and the five lens invariants below stay out.

## What happens if we do nothing

Nothing breaks today. The next ticket that adds an invariant of normal size fails `yarn docs:check`. That agent then has to choose between options 2–4 under time pressure, or (as here) quietly ship fewer invariants than the work deserves.

## How reversible is this call

Fully reversible: it is documentation layout plus a small checker change. Option 1 is the most work to undo, because the back-links would be repointed twice.

## Lens invariants drafted but held back for room

Each is checked against the code as of this ticket. When added, number them after the last `LENS` entry and add the `> **Invariant:**` back-link under the named doc section.

**A lens deploy proves every table before it mutates the catalog.** code: `packages/quereus/src/schema/lens-compiler.ts` — `deployLogicalSchema`. guard: `packages/quereus/test/lens-prover.spec.ts` — `aggregates every blocking error into one atomic deploy failure`. doc: `lens-deployment.md#deployment-is-a-compile-step`. Body: `apply schema` on a logical schema resolves each table's mapping advertisement, compiles its body, and runs the prover for every table before registering any lens view or slot. A malformed advertisement, an alignment failure, or any blocking prover diagnostic aborts the whole deploy, with the blocking errors of all tables aggregated into one failure, and leaves the previously deployed lens state untouched. Module deployment notifications fire only after a deploy that succeeded.

**A surrogate shared key is evaluated once per logical row.** code: `packages/quereus/src/planner/mutation/decomposition.ts` — `resolveInsertSharedKey`, and `requireKeyDefault`. guard: `packages/quereus/test/lens-put-fanout.spec.ts` — `sources the surrogate from the anchor default once per row, threaded across members, distinct per row`. doc: `lens-default-mapper.md#insert`. Body: an insert through a decomposition resolves the shared key once per produced logical row, at the mutation envelope, and threads that one value into every member's key column, so all members of a logical row agree on its identity. A surrogate key's value comes only from the anchor key column's declared `default`, evaluated once per row with `mutation_ordinal()` in scope; the engine fabricates no surrogate, and a surrogate anchor column with no default is rejected at deploy and at insert. A logical-tuple key threads the supplied logical primary key unchanged.

**A lens key's conflict action is honored or rejected, never dropped.** code: `packages/quereus/src/planner/building/view-mutation-builder.ts` — `rejectLensSetLevelConflictResolution`, and `packages/quereus/src/schema/lens-prover.ts` — `rejectBasisGovernedConflictActionForProvedKey`. guard: `packages/quereus/test/lens-prover.spec.ts` — `lens prover: unenforceable conflict action (commit-time set-level)`. doc: `lens-constraints.md#conflict-actions-on-a-logical-key`. Body: only a basis key resolves a duplicate on a logical key, so the logical key's own declared action is never consulted. A key-level `on conflict replace` / `ignore` is therefore rejected at deploy with `lens.unenforceable-conflict-action` when the key is enforced by the commit-time scan (which can only ABORT) or when a basis key governing it declares a different action; where governance cannot be pinned (a multi-source body) it rejects conservatively. A statement's `or replace` / `or ignore` / upsert against a commit-time key is rejected at plan time.

**A generated backfill never violates an unguarded NOT NULL.** code: `packages/quereus/src/schema/basis-backfill.ts` — `computeBasisBackfill`. guard: `packages/quereus/test/lens-backfill.spec.ts` — `lens backfill: partial with a NOT-NULL no-default new column`. doc: `lens-deployment.md#classification--re-decomposition-vs-needs-data`. Body: every non-NULL `backfill_sql` that `quereus_basis_backfill` reports runs without failing an unguarded NOT NULL constraint. A skeleton insert seeds only the reconstructible columns of a new basis relation and relies on basis defaults for the rest, so it is emitted only when every NOT NULL, undefaulted, non-generated column of that relation is among the reconstructible ones. Otherwise `backfill_sql` is NULL and the application owns the whole insert; the category and the record of reconstructible columns are kept.

**A stored lens body qualifies every basis source.** code: `packages/quereus/src/schema/lens-compiler.ts` — `qualifyBasisSources`. guard: `packages/quereus/test/lens-overrides.spec.ts` — `carries the basis qualifier into effective_sql`. doc: `lens.md#body-shape-restrictions`. Body: the effective body stored on a lens slot names every basis relation it reads with the basis schema the compiler resolved (`<basis>.<relation>`), whether the author wrote the name bare or qualified; only CTE references, and sources a CTE name shadows, stay bare. The read path, the prover, `explain`, and `resolveSlotBasisSource` all consume that stored body, so they agree on which relation a name means and none re-resolves a bare name against its own schema path. The authored `declare lens` text is kept as written.

## Schema invariant drafted but held back for room

Added by `debt-schema-change-notice-must-carry-registered-schema`, which built the runtime check but could not add the entry: the register measured 11,983 words before it (`git show HEAD:docs/invariants.md | wc -w`) and this entry took it to 12,099. The rule is stated in prose in `docs/schema.md` § Event Types ("Registered-object contract") meanwhile. When added, number it after the last `SCH` entry (SCH-008 at the time of writing), and replace the `schema.md` sentence's pointer to `assertAnnouncedTableIsRegistered` with a link to the entry.

**An announced table definition is the registered one.** code: `packages/quereus/src/schema/schema.ts` — `addTable`. guard: `packages/quereus/src/schema/change-events.ts` — `assertAnnouncedTableIsRegistered` (called by `SchemaChangeNotifier.notifyChange` before dispatch). doc: `schema.md#event-types`. Body: the table definition carried by a `table_added`, `table_modified`, `materialized_view_added`, `materialized_view_modified` or `materialized_view_refreshed` event is, by reference, the object the catalog holds under the event's schema and name when the event is announced. An emitter announces what `Schema.addTable` returned, not what it passed in: registration can correct its input. Listeners cache the payload — the store module builds later ALTER results from it — so an uncorrected announcement re-enters the catalog on the next ALTER. Removal events are exempt; their payload is leaving the catalog.

## Type invariant drafted but held back for room

Added by `declared-vs-verified-third-nullability-state`, which built the representation, the helpers and the lint guard but could not add the entry: the register had 13 words of room. The rule is stated in prose in `docs/types-inference.md` § Declared and verified nullability meanwhile. When added, file it under the area that owns planner type inference (OPT, or a new TYPE area), and add the `> **Invariant:**` back-link under that doc section.

**A type's declared-not-null state is never read for a conclusion and never survives null supply.** code: `packages/quereus/src/common/datatype.ts` — `nullSupplied`. guard: `packages/quereus/eslint.config.mjs` — the `no-restricted-syntax` rule on spreading a type with `nullable`. doc: `types-inference.md#declared-and-verified-nullability`. Body: `ScalarType.declaredNotNull` marks a nullable value whose source column is declared NOT NULL but not verified. It is set only by `tableColumnReadType`, kept only by pass-through and by merges whose every input declares NOT NULL, and removed wherever NULL is supplied by the query's structure. Planner conclusions read `nullable` alone, so a wrongly kept mark can change which declarations are accepted and never a query answer.

## MV invariant drafted but held back for room

Added by `declared-vs-verified-shape-checks-compare-declarations`, which built the change but could not add the entry: the register had 13 words of room (11,987 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/materialized-views.md` § Declared and verified NOT NULL meanwhile. When added, number it after the last `MV` entry (MV-024 at the time of writing), and add the `> **Invariant:**` back-link under that doc section.

**A derived table declares what its body declares and verifies only what its body verifies.** code: `packages/quereus/src/runtime/emit/materialized-view-helpers.ts` — `deriveBackingShapeUnguarded`, and `packages/quereus/src/vtab/capabilities.ts` — `columnNeverNullOnRead`. guard: `packages/quereus/test/maintained-table-declared-nullability.spec.ts` — `stores a violating row as given and finds it`. doc: `materialized-views.md#declared-and-verified-not-null`. Body: a maintained table's column is NOT NULL exactly when the body's output declares NOT NULL, whether or not stored source rows are verified against it; the table's declaration never depends on verification. A column the body declares but does not verify is listed in `TableDerivation.unverifiedNotNull`, reads as nullable to every planner conclusion, and may hold NULL: maintenance stores derived rows as given. Keys are derived from verified facts only.

## Constraint-verification invariant drafted but held back for room

Added by `constraint-trust-not-null-state-per-column`, which built the change but could not add the entry: the register had 13 words of room (11,987 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/module-capabilities.md` § Constraint verification state meanwhile. When added, number it after the last `SCH` entry (SCH-007 at the time of writing; the held-back schema entry above takes the next number first if it lands first), and add the `> **Invariant:**` back-link under that doc section.

**Losing verification drops every plan that relied on it.** code: `packages/quereus/src/schema/manager.ts` — `setConstraintVerification`. guard: `packages/quereus/test/constraint-verification.spec.ts` — `re-plans a statement prepared before the change`. doc: `module-capabilities.md#constraint-verification-state`. Body: whether stored rows satisfy a column's NOT NULL is recorded on the registered column, apart from the declaration. A change is made by registering a new table record and announcing `table_modified` synchronously, so when the call returns no cached statement, assertion or maintenance plan compiled under the old answer remains, and every execution that starts afterwards plans against the new one. An execution already running keeps its plan; the caller orders the change before any violating row becomes visible. The declaration, write enforcement, generated DDL and the schema hash never vary with it.

## Module invariant drafted but held back for room

Added by `bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes`, which built the change but could not add the entry: the register had 14 words of room (11,986 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/module-capabilities.md` § Recommended capability-negotiation pattern (rule 5) and in the `VirtualTableModule` doc comment meanwhile. When added, number it after the last `SCH` entry (SCH-007 at the time of writing; the two held-back schema entries above take the next numbers first if they land first), and add the `> **Invariant:**` back-link under that doc section.

**A wrapper module answers for the module it wraps, never over it.** code: `packages/quereus-isolation/src/hook-policy.ts` — `WRAPPER_HOOK_POLICY`, and `packages/quereus-isolation/src/isolation-module.ts` — the constructor's hook wiring. guard: `packages/quereus-isolation/test/hook-parity.spec.ts` — `every mirrored hook is present exactly when the wrapped module has it`. doc: `module-capabilities.md#recommended-capability-negotiation-pattern`. Body: the engine negotiates most optional module hooks by presence, several without calling them, so a module that wraps another exposes each such hook only when the wrapped module has it. A hook where the wrapper does work of its own may always be present, but must then behave, for a wrapped module lacking it, exactly as the engine does when the hook is absent; a wrapper never accepts an operation by doing nothing. For every schema-change statement with nothing staged in the wrapper, a wrapped module gives the same accept-or-refuse outcome, error code, text and resulting catalog as it gives registered directly.

## Optimizer invariant drafted but held back for room

Added by `bug-check-facts-assume-deterministic-under-nondeterministic-schema`, which built the change but could not add the entry: the register had 14 words of room (11,986 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/optimizer-fd.md` § Check-derived contributions meanwhile. When added, number it after the last `OPT` entry (OPT-064 at the time of writing), and add the `> **Invariant:**` back-link under that doc section.

**A fact is drawn only from a CHECK or assertion that calls deterministic functions.** code: `packages/quereus/src/planner/analysis/check-extraction.ts` — `deterministicCallProbe`, `checkTrusted`. guard: `packages/quereus/test/optimizer/check-derived-fds.spec.ts` — `draws "b determines a" from check (a = b + f()) only when f is registered deterministic`. doc: `optimizer-fd.md#check-derived-contributions`. Body: a declared CHECK, or a hoisted assertion predicate, that calls any function not registered with `FunctionFlags.DETERMINISTIC` — an unknown function included — contributes no functional dependency, equivalence, constant binding or domain, whichever statement admitted it and whatever `nondeterministic_schema` says. Each stored row satisfied it with the value the call returned at write time, so it is enforced but is no fact. `check_constraint_info.verified` reports 0 for such a CHECK.

## Module-copy invariant drafted but held back for room

Added by `bug-alter-table-reverts-tags-written-after-create`, which built the change but could not add the entry: the register had 14 words of room (11,986 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/module-authoring-schema-changes.md` § The registered record is the authority meanwhile. When added, number it after the last `SCH` entry (SCH-007 at the time of writing; the held-back schema, constraint-verification and module entries above take the next numbers first if they land first), and add the `> **Invariant:**` back-link under that doc section.

**Between structural changes the registered record is the authority.** code: `packages/quereus/src/vtab/memory/layer/manager.ts` — `adoptRegisteredSchema`, and `packages/quereus-store/src/common/store-module-schema-sync.ts` — `onEngineSchemaChange`. guard: `packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic`. doc: `module-authoring-schema-changes.md#the-registered-record-is-the-authority`. Body: the engine registers an `alterTable` answer verbatim apart from constraint-verification state, so a module that keeps its own copy of a table refreshes it from `table_modified` and the materialized-view events, reading the record the catalog holds under the event's name, and builds its next answer from that copy. Catalog-only state — tags, foreign-key targets rewritten by a rename, statistics, derivations — then survives every ALTER. The memory module's refresh moves no row and builds no index: it accepts only a record whose layer-visible shape matches its own.
