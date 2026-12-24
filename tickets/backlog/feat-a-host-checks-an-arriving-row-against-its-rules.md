description: When a record arrives from another machine, the database currently trusts it completely. Give programs a way to ask whether an arriving record satisfies the table's rules, breaks them for good, or is only waiting for another record that has not arrived yet.
prereq: feat-a-constraint-says-whether-it-needs-a-row-present-or-absent
architecture: docs/mv-ingestion.md#trust-boundary
files:
  - packages/quereus/src/core/derived-row-validator.ts (compiles a table's declared rules once and checks a row image)
  - packages/quereus/src/core/database-external-changes.ts (`ingestExternalRowWrite`; re-validates nothing today)
  - packages/quereus/src/runtime/row-constraints.ts
  - packages/quereus/src/schema/table.ts (`mutationContext`)
  - docs/mv-ingestion.md
difficulty: hard
tradeoffs: Checking costs time for every arriving row, and a host that trusts its peers has no use for it. The existing seam deliberately trusts the sender, and that stays the default.
----

# A host can check an arriving row against the table's rules

## Why

`docs/mv-ingestion.md` → "Trust boundary" says the ingestion seam re-validates nothing, because the origin already checked. That is right for machines belonging to one person. It is wrong where the origin may be running modified software. Optimystic's `feat-set-rows-are-checked-on-arrival` needs each receiver to decide for itself before a row becomes visible.

## What is wanted

Given a table, a complete row to be inserted and the writer's context values, answer without writing anything:

- **valid**;
- **waiting**, with the constraints responsible and the tables whose growth could satisfy them. Every failure is of class `presence`;
- **invalid**, with the constraints responsible. At least one failure cannot be repaired by more rows arriving.

A batch form is needed, in which the rows can see each other. A row and its parent often arrive together, and rules such as "this row requires that one, and the reverse" pass only as a pair.

## What must hold

- **The same rules as an insert**, including declared types, `not null`, generated columns, checks, child foreign keys and assertions. Reuse the compiled checks that inserts and derived rows use, not a second evaluator.
- **Context values come from the caller**, because they are the writer's claims. The host must not substitute its own.
- **Functions behave as they do on insert**, including asynchronous ones such as signature checks.
- **One check may mix both kinds.** `exists (…) and verify(…)` is common in Sereus schemas. If the signature is bad the row is invalid, not waiting, though the check as a whole is `presence`. Judge the parts that need no other row on their own where the expression allows it; otherwise a forged row waits forever.
- **Nothing is written**, no watcher fires, and concurrent statements are unaffected.
- **Checking and applying can be one step.** Between a "valid" answer and storing the row, another statement could commit. `ingestExternalRowWrite` already runs a host's write inside the engine's exclusive hold; allow the check there.
- **Primary key and `unique` collisions** are reported separately. The host decides what to do about two rows with one key.

## Relation to `feat-ingestion-seam-marks-broken-constraints`

That parked ticket checks rows after they are stored and marks broken rules untrusted, never refusing. This one answers before storing, and the host decides. They need the same evaluation code: `core/ingested-row-verification.ts` and `core/row-image-constraints.ts`, reverted from 5.9.0. If both are built, build that part once.

## Tests that pay for themselves

A child without its parent is waiting, and valid in a batch with it. A bad signature is invalid even when a parent is also missing. An `absence` check that fails is invalid. Checking leaves no trace in the change log.
