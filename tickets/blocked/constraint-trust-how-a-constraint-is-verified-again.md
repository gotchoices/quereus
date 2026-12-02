description: The engine is about to stop relying on a rule (a NOT NULL, a CHECK, a foreign key) once rows that were never checked against it have been let in. There is not yet any way to say "check the rows now, and if they all pass, rely on the rule again". Someone has to decide what that looks like to a user: a statement, something automatic, or a function only programs can call.
prereq: constraint-trust-marks-unchecked-dml-writes, constraint-trust-marks-unchecked-maintenance-writes, constraint-trust-alter-carries-and-marks-state
architecture: docs/sql-alter.md
files:
  - packages/quereus/src/schema/constraint-builder.ts (`validateForeignKeyOverExistingRows` :717, `validateChecksOverExistingRows` :587 — the existing scans)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, from `constraint-trust-not-null-state-per-column`)
  - packages/quereus/src/parser/parser.ts, packages/quereus/src/parser/ast.ts (no `validate` / `not valid` syntax exists)
  - packages/quereus/src/core/database.ts (`foreign_keys` option :484 — no change handler)
  - packages/quereus-bundle/src/import-verify.ts (verifies foreign keys after a load, :22-55)
needs: decision
question: After a constraint has been marked unverified, how does a user or host ask the engine to check the stored rows and rely on it again?
options:
  - A: A statement, `alter table t validate constraint c` (PostgreSQL's spelling), and the same operation as a function for hosts.
  - B: Automatically when `foreign_keys` is switched back on: every unverified foreign key is scanned then.
  - C: A host function only; no SQL.
recommend: A — explicit, scriptable, usable by the bundle importer and by tests, and it covers CHECK and NOT NULL as well as foreign keys.
if-nothing: A constraint once marked unverified stays so for the life of the database: correct answers, permanently without the optimizations.
reversible: yes — before a release any of these can be swapped; afterwards a statement can be added but not removed without a breaking change.
confidence: low — the SQL spelling is a matter of taste, and option B's scan cost was not measured.
checked: 2026-12-01
----
**Blocked — category (a): the architecture is silent on a design question.** It unblocks when a maintainer picks an option or edits the proposed text. Answering sends this ticket to `plan/`, where it becomes the plan for the re-verification arm of the per-constraint verification work (planned under `constraint-trust-check-and-foreign-key-state`, now split into the tickets in its `prereq:`).

## Background, for a reader with no context

The planned per-constraint verification state (tickets `constraint-trust-not-null-state-per-column` and `constraint-trust-check-and-foreign-key-state`) marks a constraint unverified when rows that were not checked against it are stored: writes made with `pragma foreign_keys` off, a foreign key added while it is off, a storage module that admits a replicated row. The optimizer then stops drawing conclusions from that one constraint. Getting the conclusions back needs a scan that finds no violating row, followed by marking the constraint verified, with no unchecked write able to land in between.

The scans exist (`validateForeignKeyOverExistingRows`, `validateChecksOverExistingRows`), and so does the marking (`setConstraintVerification`). What does not exist is the thing a person or a host calls. Nothing in the parser offers one: there is no `validate constraint`, `not valid`, `enforced` or `trusted` clause.

## Proposed text (option A)

For `docs/sql-alter.md`:

> `alter table <t> validate constraint <name>` scans the table's stored rows against the named CHECK or foreign key. If no row violates it, the constraint is marked verified and the optimizer may rely on it again; if one does, the statement fails with the constraint error naming a violating row and the constraint stays unverified. `alter table <t> validate` does the same for every unverified constraint of the table, NOT NULL columns included, and fails on the first violation. The statement changes no declaration and no row. It is a no-op for a constraint that is already verified. A storage module that tracks verification itself (it reports state for its own tables) may refuse the statement and offer its own validation.

Details an implementer needs: the scan and the marking happen inside the statement's one hold of the execution lock, so no engine write can interleave; the scan runs while the constraint is unverified, so it is not folded away and needs no catalog swap; for a foreign key with `foreign_keys` off the statement validates anyway (the user asked for it explicitly); a NOT NULL column is validated only by the table-wide form, since it has no constraint name (`alter table <t> alter column <c> validate not null` is the alternative if a per-column form is wanted). `importBundle`'s verify pass becomes a call to the same operation, so a bundle that loads without violations leaves every foreign key verified.

## The alternatives

**B — automatic on `pragma foreign_keys = on`.** Nothing to learn: switching checking back on restores trust if the data is clean. But it puts a scan of every unverified foreign key behind a pragma assignment, with no place to report which constraint failed other than failing the assignment; it says nothing for CHECK or NOT NULL, or for a module that marked a constraint itself; and the option setter is synchronous today, while a scan is not. Cost not measured.

**C — host function only.** The smallest change, and enough for `importBundle` and for a host such as Lamina. A person at a SQL prompt (quoomb, a test script, a `.sqllogic` file) cannot restore trust at all.

## What happens if nothing is decided

The rest of the work still closes the wrong-result bug: an unverified foreign key is simply never trusted again. Every database that ever had checking off, or was loaded from a bundle, runs without foreign-key based join elimination and semi- or anti-join folding from then on.

## How reversible is this

Before it ships, freely. After a release, a statement is public SQL surface: adding a second spelling is cheap, removing one is a breaking change. Option C can be extended to A later with no break.

## Arm: the existing validators mark and re-verify (appended 2026-12-02 by the planner of `constraint-trust-check-and-foreign-key-state`)

Whatever surface is chosen, the plan this becomes also covers the scans that already exist:

- `validateForeignKeyOverExistingRows` and `validateChecksOverExistingRows` (`schema/constraint-builder.ts`), and the copies in `materialized-view-helpers.ts` (~:1074-1081) and `packages/quereus-bundle/src/import-verify.ts` (~:67-76), scan against a catalog record with the constraint stripped, so the optimizer cannot fold the scan away using the very constraint under test. With the state, a validator marks the constraint unverified, scans (an unverified constraint is not folded on), and marks it verified on success — the stripped-record swap goes away.
- A maintained-table `refresh` (or attach) with `foreign_keys` on validates every row against every FK and CHECK (`rebuildBacking`'s constraint-bearing branch). On success it can mark them verified (`constraint-trust-marks-unchecked-maintenance-writes` leaves this out on purpose).
- `importBundle`'s verify pass: with the option off while loading, every FK of every table that received rows is marked unverified (`constraint-trust-marks-unchecked-dml-writes`); a verify pass that finds no violation should restore trust through the same operation.
- Scan and mark must sit inside one hold of the execution lock, so no unchecked write lands between them.
