---
description: A table kept up to date from a query lost its declared rules when an earlier version reopened the database. New reopens already keep them; this puts back the ones an earlier version had removed from the saved table, where the file still holds them.
architecture: docs/view-persistence.md
files:
  - packages/quereus-store/src/common/lost-rules.ts                  # new: restoreLostRules
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # seedAndLoadCatalog, rehydrateCatalog
  - packages/quereus-store/src/common/store-module-catalog.ts        # replaceCatalogEntryIfChanged is now protected
  - packages/quereus/src/index.ts                                    # exports astToString and collectColumnRefNames
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts           # "the declared rules and indexes of a maintained table"
  - docs/mv-backing-host.md                                          # § The one-time repair
  - docs/view-persistence.md
repro: verified
severity: corruption
likelihood: unusual
difficulty: medium
---
# Rules an earlier version removed from a maintained table are put back

## What was left of this ticket

`bug-reopen-drops-declared-rules-of-maintained-tables` and `bug-reopen-drops-rules-of-maintained-tables-kept-in-memory` had already fixed the reported example. One part of this ticket's direction was still open: rules that are missing from the table's own catalog entry.

A maintained table hosted in the store has two catalog entries: its table entry (`create table …`) and its view entry (`create table … maintained as …`). When v6.4.0 refilled such a table at a reopen, after a crash on a provider without an atomic commit for instance, it saved the table entry without CHECK, UNIQUE and foreign key constraints. The view entry still declared them. The current code takes rules from the table entry only, so it opened that database without rules and without an error. The next change to the table would then have overwritten the view entry too.

Reproduced with the published 6.4.0 packages: a database they created, "crashed" and reopened was opened with the current build, which accepted rows that break all three kinds of rule.

The first ticket called these rules unrecoverable, because a missing rule "looks the same as a rule the user dropped". That is not so: `alter table … drop constraint` is refused on a maintained table, checked in 6.4.0 and now. A rule that only the view entry has was lost.

## What changed

- **First open of a store without the `mv_rules_loaded` catalog entry:** before anything is imported, `restoreLostRules` adds to each table entry the constraints that only its view entry has, and the entry is saved. The repair that already existed then refills the table and checks every rule.
- **A constraint that no longer fits is left out.** That is when the table has lost a column it names, or its parent table or the parent column it references is not there. It is reported once in `RehydrationResult.errors`; the `ddl` of that error is the `alter table … add constraint` that declares it again.
- **Rows that break a restored rule** are handled as the first ticket decided: the error is reported, and the table stays readable but unmaintained until its source is corrected.

## Tests

- Added: `are put back where an earlier version removed them from the table entry, except those that no longer fit`. It writes the two entries as 6.4.0 left them, then checks over two opens that CHECK, UNIQUE and foreign key are enforced, that all three kinds of misfit are reported at the first open only, and that the reported `ddl` declares the rule.

Probes that were not kept:

- **Databases made by the real 6.4.0**, opened with this build: clean close, crash, crash then `refresh` (rules gone from both entries, still lost), crash then parent renamed, crash then one rule added again.
- **A crash after each write of the repairing open**, 33 points over atomic and non-atomic providers. The next open had every rule each time.
- **This ticket's other edge cases**, bare and behind the isolation wrapper, two reopens each: crash, refresh, renamed parent, renamed source column, renamed table, a child table referencing it, a source that lost a ruled column, a CHECK reading a memory table that is gone, `drop maintained`. All behave as documented.

## Validation

On the final source: `yarn test` for every workspace (engine 11,637 passing with 23 pending, store 2,194), engine lint, store typecheck and `yarn docs:check` pass. Not run: `yarn test:store`, `bench:gate` and the strict modes.

## Known gaps

- **Constraints are matched by name only**, except nameless ones (see the findings). 6.4.0 changed a constraint for a parent rename in the table entry alone, so comparing text would report rules that are not lost. The cost: a constraint added without a name after the loss can have the automatic name of a lost one (`_check_0`), which then stays lost silently. `NOTE:` at `lostConstraints`.
- **A CHECK's columns come from `collectColumnRefNames`**, which ignores scope. A CHECK with a subquery that names another table's column, called the same as one the maintained table lost, is reported instead of restored.
- **A foreign key whose parent was renamed is reported, not redirected.** The new name is not recorded anywhere.
- **Not put back:** indexes (6.4.0 never had them in the view entry), column defaults, column tags and the primary key's conflict action.
- **A restored CHECK that reads a table missing after a reopen** now fails that table's import at every open, where 6.4.0 loaded it without the CHECK. That is what this ticket asked for, and it is in the release notes.
- **By reading only:** a foreign key whose parent is a table of another module the host created before `rehydrateCatalog` counts as fitting.
- `.release-notes.pending.md` is git-ignored. Its entry that called these rules unrecoverable was corrected there.
- The sync order in this ticket (rehydrate before attaching sync) is covered by `bug-sync-materialized-views-replicate-as-plain-tables` (backlog). A table with a UNIQUE rule is now refilled in place and no longer dropped, so that case does not arise for it.
- `store-module-schema-sync.ts` is 1,287 lines (`wc -l`). The new logic is in its own file.

## Review findings

**Checked:** the implement diff; the crash order (entries are saved before any import, the `mv_rules_loaded` entry is written last); how the rewritten entry text reads back (quoted names, tags, collations, generated columns, partial and descending indexes, module arguments: read by eye, no loss seen); foreign keys to the table itself, to a parent without a column list, and deferred ones; what earlier releases saved, from their tagged sources; both docs and the release notes.

**Found and fixed here (minor):**

- **A foreign key whose parent had lost the referenced column was restored anyway.** Every later open then failed with "Referenced column … not found", and the table was no longer maintained, although 6.4.0 opened it. It is now left out and reported once, like the other misfits. Reproduced before the fix, checked after it.
- **Constraints without a name were skipped silently.** Releases before 5.6.0 saved unnamed CHECK and UNIQUE constraints without an automatic name, so in a view entry from then they stayed lost with no error. They are now put back when the table entry has no unnamed or automatically named constraint of the same kind. Reproduced with hand-written entries, not with a database made by such a release.
- Both cases were added to the existing test; no new test. `docs/mv-backing-host.md` and `.release-notes.pending.md` (git-ignored) name the parent-column case.

**Major findings, new tickets:** none. Both defects were in the new file and small enough to fix here.

**Tripwires:** none added. The existing `NOTE:` at `lostConstraints` (a lost constraint whose automatic name was used again) also covers nameless constraints: one added without a name after the loss hides lost nameless ones of its kind.

**Left as they are:** the known gaps above. Each is documented or reported to the host, apart from that `NOTE:`. `store-module-schema-sync.ts` is long, but this ticket adds only a few lines to it.

**Validation after the fixes:** the test suite of every workspace (engine 11,637 passing with 23 pending, store 2,194), `yarn test:scripts`, engine lint, store typecheck and `yarn docs:check` pass. Not run: `yarn test:store`, `bench:gate`, the strict modes, and the implementer's probes with a real 6.4.0 database.
