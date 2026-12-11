description: A hand-written table mapping used to lose or break the table's rules (checks, unique keys, foreign keys) whenever the storage layer also described that table as stored in several pieces; it now behaves exactly as it does when the storage layer describes nothing.
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/schema/lens.ts  # `LensSlot.decomposition`; `advertisement` / `injectedInds` / `LensTableSnapshot.surrogateMemberKeys` doc comments
  - packages/quereus/src/schema/lens-compiler.ts  # compile loop sets `decomposition`; `deriveSurrogateMemberKeys` + `bodyTableSourceKeys` + `basisRelKey`
  - packages/quereus/src/planner/mutation/propagate.ts  # `decompositionStorage` is one line
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # three reads switched to `slot.decomposition`
  - packages/quereus/src/schema/lens-prover.ts  # `readsNotNullColumnOfOptionalMember` reads `slot.decomposition`
  - packages/quereus/test/logic/52.1-lens-override-on-advertised-table.sqllogic  # new, two blocks
  - packages/quereus/test/lens-advertisement.spec.ts  # two slot assertions + two surrogate-snapshot tests
  - docs/lens-constraints.md, docs/lens-default-mapper.md, docs/lens.md
----

# Complete: an override on a table with a storage advertisement keeps the table's logical rules

Implemented by `ticket(implement): bug-override-on-advertised-table-drops-logical-rules`; reviewed and finished in this pass.

## What shipped

`LensSlot` gained one field, `decomposition?: StorageShape`, set by `deployLogicalSchema` **only** in the branch that synthesizes the member-join body from a `primary-storage` advertisement. `LensSlot.advertisement` keeps its old content — including on an override's slot — but its meaning narrowed to *how the table is stored*, read only at compile time, by the deployment snapshot, and by introspection.

Five readers moved from `slot.advertisement?.storage` to `slot.decomposition`:

- `decompositionStorage` (`propagate.ts`) — now one line; the `override` and `role` tests it carried are both implied by the new field.
- `makeOwningRelationResolver` (`lens-enforcement.ts`) — an override now falls through to body-derived attribution, so its rules ride the basis writes the statement actually performs instead of naming member relations nothing writes. This is the fix for the dropped checks, unique keys and foreign keys.
- the `relationQualify` test in `collectLensRowLocalConstraints` — an override keeps the bare `NEW` write-row correlation, so a rule on an override that joins the advertised members builds at all.
- `memberSharedKeyColumnResolver` — unreachable for an override today; moved so no write-side reader of the old meaning is left behind.
- `readsNotNullColumnOfOptionalMember` (`lens-prover.ts`) — no behaviour change; its other gate was already member-join-only.

`deriveSurrogateMemberKeys` still asks the advertisement (storage is the question it asks) but, for a slot with no `decomposition`, records only the members the compiled body names as a table source — found with the file's existing reflective AST walk via a new `bodyTableSourceKeys`.

The invariant the change is held against: **delete the storage tags and the behaviour is identical.** The new logic file's expected values were taken from an untagged control run.

## Review findings

### Checked

- **The implement diff read first, before the handoff.** All five reader switches traced to their callers; `resolveAdvertisement` confirmed to return only a `primary-storage` advertisement whose `storage` is validated present, so `decomposition = advertisement.storage` in the synthesis branch is exactly equivalent to the `role === 'primary-storage' && storage` test the old `decompositionStorage` performed — the one-line collapse loses no gate.
- **Every remaining `slot.advertisement` reader in the repo** (`grep` over `packages/quereus/src`, `packages/quereus-sync/src`, `packages/quereus-store/src`): `explain.ts` introspection and `deriveSurrogateMemberKeys`. Both are storage questions. No write-path or prover reader of the old meaning survives.
- **`advertisedBy` / `memberColumn` provenance**, the other route by which an override could be mistaken for a member join: `advertisedBy` is set for an override (by `annotateProvenanceWithAdvertisement`, for introspection) but `memberColumn` is not, and only the prover reads the pair — gated on `memberColumn`. Sound; the prover's comment said "never set for an override" of both, now corrected.
- **The `undefined`-vs-empty-set change** `deriveSurrogateMemberKeys` now makes: both consumers (`basis-backfill.ts`, `@quereus/sync`'s `recordLensDeployment`) treat them identically.
- **Whether narrowing `surrogateMemberKeys` can retire a relation the lens still maps.** It cannot: the filter only removes a key that reached `directlyMapped` through `surrogateMemberKeys` alone — i.e. an advertised member the body names nowhere, which is therefore in no basis write of any statement through the lens. `relationBacking` is untouched.
- **Happy path, error paths and interactions by running the code**, not only by reading it: the two new logic blocks, plus four scratch one-file probes (deleted) covering a cross-relation check on a hand-written join body, the same on an override over advertised members, the same on the synthesized member join, and the update arm of the first.
- **Docs**, by reading every file the change touched and the ones it should have: `lens-constraints.md`, `lens-default-mapper.md`, `lens.md`. `docs/migration.md` § 2 Converge describes the directly-mapped set as coming from `relationBacking` and omits `surrogateMemberKeys` entirely — a pre-existing incompleteness, unrelated to this change's subject and left alone.
- **Source hygiene.** File sizes: `lens-compiler.ts` 2,327 and `lens-enforcement.ts` 1,571 lines (`wc -l`, 2026-12-11), both already named in `debt-oversized-source-files`; the measurements there were stale and have been refreshed. No narrating comments introduced — the diff's comments all state a why or a constraint.
- **The implementer's tests, as code under review.** Nothing cut. The logic file is the reproduction at the lowest layer that reproduces it. The two one-line slot assertions are a pair that pins `advertisement` and `decomposition` apart and add no run time. The two surrogate-snapshot tests are the deviation the handoff flagged and invited cutting — they stay: each catches a different failure of the new filter (remove the filter and the first fails; make it over-aggressive and the second fails), the filter's wrong answer is silent and crosses a package boundary, and nothing else in the repo covers it. No test was added: the one defect found is pre-existing behaviour that a test would pin as correct, and the whole-row-relation slot's shape is already implied by the sixteen behavioural tests in `lens-whole-row-relation.spec.ts`.
- `yarn workspace @quereus/quereus lint` clean (eslint + the test-file `tsc` pass), `typecheck` clean, `test` **11344 passing, 23 pending, 0 failing**, `yarn workspace @quereus/sync test` **879 passing** — all re-run after this pass's edits.

### Fixed in this pass

- **A sixth copy of the relation-key format string.** `deriveSurrogateMemberKeys` and the new `bodyTableSourceKeys` each inlined `${(schema || basis).toLowerCase()}.${table.toLowerCase()}`, which three other sites in the same file already spelled out, and two more sites inlined the existing `sourceRelKey` rather than calling it. Added `basisRelKey(schema, table, basisSchemaName)` beside `sourceRelKey` and routed all six through the two helpers — the advertised-member side and the body-source side of every such comparison are now formatted by the same code, so they cannot drift on schema defaulting or casing.
- **`bodyTableSourceKeys`'s claim about CTE names.** It said a CTE shadowing a member is "harmless … because the one caller intersects the set with advertised members", which is where the collision actually bites, not where it is absorbed. Rewritten to state the real reason: it over-reports, over-reporting only over-exempts a relation from retirement, and filtering through `collectCteNames` would be worse (that set is flat across scopes, so it would also drop a member the body does read elsewhere — the under-reporting direction, which retires a mapped relation).
- **`LensTableSnapshot.surrogateMemberKeys`'s doc comment**, which still described the pre-change behaviour ("its surrogate members … absent for a logical-tuple key / name-match") after the field became body-filtered. Now says which members it holds for which body, names the `@quereus/sync` consumer, and lists the third reason it can be absent.
- **The prover's provenance comment** (`advertisedBy` / `memberColumn` "never set for an override" — true only of `memberColumn`).
- **`docs/lens.md`'s lens-slot table row**, which listed the slot's contents including "advertisement" and so still described a slot with one field where the change's entire point is two.

### Found, ticketed, not fixed here

**A row-local `check` spanning two relations of a *hand-authored* join body is silently not enforced, while the same rule over the same two relations is enforced on the engine's synthesized member join.** Filed as `bug-cross-relation-check-unenforced-on-a-join-body` (`backlog/`, `severity: wrong-result`, `likelihood: normal-use`, `repro: verified`).

Measured, each as a one-file probe on the reviewed tree, logical table `S { id, a, b, constraint cross_rule check (a < b) }` and `insert … values (1, 9, 2)`:

| body over two basis relations | verdict |
| --- | --- |
| hand-written join, no advertisement anywhere | accepted |
| the same join authored as an override on advertised relations | accepted |
| the engine's synthesized member join, no override | refused, `CHECK constraint failed: lens:cross_rule` |

The update arm drops it too. A *single*-relation check on the same join body is enforced on both arms, which is what the new logic file's block B pins — so the gap is specific to a rule spanning relations.

Not fixed in this pass, and not a regression from this change: it is a property of the join write paths' per-op gate, present for plain join lenses with no advertisement in sight, and the first bullet of `docs/lens-constraints.md` § Current limitations already recorded the non-enforcement with a reason for declining the obvious fix (evaluating at the insert envelope, which would make insert stricter than update). It is ticketed anyway because two facts post-date that record, and the ticket says which: the decomposition path's logical-row seam is a *different* fix that the envelope objection does not touch, and an override on an advertised table only now reaches the per-op gate at all — before this change such a table dropped every rule, so the asymmetry was invisible. The limitations bullet has been extended to connect the two halves the docs already stated separately and to name the ticket.

### Found, left as recorded knowledge

- **`memberSharedKeyColumnResolver`'s switch is a no-op today** — its caller chain starts at `requireLensLogicalRowAddress`, reached on member fan-out paths only, so an override never arrives. The handoff asked whether moving it anyway is right or dead-weight churn. It is right: leaving one reader on the old meaning is how the next caller reintroduces exactly this bug, and the change is one token. Already stated in the function's own comment; no new note needed.
- **Future `LensSlot` construction sites must leave `decomposition` unset.** `deployLogicalSchema` holds the only slot literal in the tree; `feat-lens-reads-members-while-writing-the-whole-row-relation` would add a second and must not set the field. Not turned into a tripwire comment: that ticket's body already records the decision and the constraint, and the field being optional makes the safe default the easy one — which is why it was shaped that way rather than as a required discriminant.

### Carried forward unverified

**Store mode could not be run at all.** `yarn workspace @quereus/quereus test:store` fails in the suite-level `before` hook of `packages/quereus/test/logic.spec.ts:478`, which sets `this.timeout(10000)` and then awaits a dynamic import of `@quereus/store` + `@quereus/plugin-leveldb` that measures **13.0–13.5 s** across three cold processes on this machine. No test file is reached, and a larger `--timeout` cannot help because the hook overrides it. Pre-existing and unrelated to this diff (it fails before any `.sqllogic` file is read, and nothing here touches module loading); reported in `tickets/.pre-existing-error.md` for the triage pass.

So the implement ticket's argument that `52.1-lens-override-on-advertised-table.sqllogic` needs no `MEMORY_ONLY_FILES` entry — the store module returns tag-derived advertisements too, and `51-lens-foundation.sqllogic` already runs tag-declared lenses in both modes — remains unverified by running it.

### Not found

- **No regression in the whole-row-relation path**, the other branch that deliberately clears the advertisement. It left `decomposition` unset before the field existed and still does; `decompositionStorage` returned `undefined` for it under both the old and new predicate.
- **No mis-attribution on a sparse override**, the shape where gap-fill supplies a column from a relation the projection never names: the gap-filled output is a column reference re-qualified to that member's alias, which is exactly what `joinBodyColumnOwners` attributes by. The handoff's own probes of sparse-with-outer-join and sparse-with-inner-join agreed, and block B rides the same reader and write path.
- **No accepted-tradeoff `NOTE:` was re-litigated.** The one decline bearing on a finding (`docs/lens-constraints.md` § Current limitations, first bullet) was read before filing, and the ticket states which facts changed rather than re-arguing it.
