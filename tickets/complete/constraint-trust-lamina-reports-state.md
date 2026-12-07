description: Confirmed that Lamina reports NOT NULL and foreign-key doubt rule by rule and no longer sets those two module-wide flags; its CHECK flag is swapped for `delegatesAddCheckValidation` in the same upgrade that takes the flag-removal release.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - lamina-quereus: `LaminaModule.getCapabilities` (outside this repository)
  - packages/quereus/src/vtab/capabilities.ts
----
Decided Nathan Allan, 2026-12-06: done — Lamina's side has landed as far as it can before the engine release that removes the flags.

## What was observed (Lamina at `789fdef54`, on `@quereus/quereus` ^5.10.0)

- `LaminaModule.getCapabilities` returns `delegatesNotNullBackfill: true` and `permitsGrandfatheredCheckViolators: true` only. `permitsGrandfatheredNotNullViolators` and `permitsOrphanedForeignKeyRows` are gone.
- NOT NULL and foreign-key state is reported per rule (`lamina-quereus/src/constraint-verification.ts`, `constraint-trust.ts`, `constraint-validator.ts`), by Lamina tickets `constraint-trust-not-null-reported-per-column`, `constraint-trust-flips-at-admission-and-alter` and `constraint-trust-validator-re-verifies` (all complete there).
- The CHECK flag stays until the engine offers `delegatesAddCheckValidation`; dropping it on 5.10.0 would make `add constraint … check` refuse over violating rows. Lamina's `blocked/constraint-trust-check-state-waits-on-quereus-release` holds the designed swap, to land in its bump to the release containing `constraint-trust-retire-check-flag` and its two siblings.

## Consequence for this board

The three removal tickets proceed. They must ship together in one release: `registerModule` refuses Lamina until Lamina takes that release and makes the CHECK swap, so the release notes must tell Lamina to upgrade in step.
