---
description: A duration written as `1 hr 30 min` was stored as 30 minutes, with no error. The parser now reads `hr`, and refuses any text of which it does not understand every part.
architecture: docs/functions.md
files:
  - packages/quereus/src/types/temporal-types.ts   # `DURATION_UNIT_FIELDS` to `parseHumanReadableDuration`
  - packages/quereus/src/func/builtins/conversion.ts   # comment on `timespan()`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/98-temporal-edge-cases.sqllogic
  - packages/quereus/test/logic/41.2-alter-column.sqllogic
  - docs/functions.md
  - docs/types.md   # TIMESPAN section: the accepted grammar
repro: verified
severity: data-loss
likelihood: common
difficulty: easy
---

# What changed

`parseHumanReadableDuration` first matches the whole text against one regular expression: one optional leading sign, then parts (number and unit), with white space, a comma, `and` or nothing between them. If it does not match, the function returns null, and `TIMESPAN_TYPE.validate` and `.parse` raise the usual conversion error. The unit names in the expression come from the table `DURATION_UNIT_FIELDS`, which also says which duration field each adds to. `hr` and `hrs` are new.

A period may end a unit but not directly before a digit, so `5 min.30 sec` is refused (it read as `PT5M30S` before). The ticket asked for this.

`BUILTIN_SEMANTICS_EDITION` was 1 at v6.4.0 and is already 2, so it was not raised again. This ticket's name was added to the history line.

# Tests

- `98-temporal-edge-cases.sqllogic`
  - each accepted spelling: `hr`, `hrs`, no separator, comma, `and`, periods, leading `+` and `-`, letter case, surrounding spaces;
  - each refused text of the original ticket's table, with `5 min.30 sec`, `1h30m` and `1.5 hours`;
  - `cast` gives NULL for a refused text;
  - a refused insert stores nothing, and a refused update keeps the old value.
- `41.2-alter-column.sqllogic`: `alter column … set data type timespan` fails on a partly understood text, and all texts stay as they were.

Run: the full `packages/quereus` suite, its lint, `yarn build`, all other packages' tests and the script tests pass. In store mode only the two files above and `15-timespan.sqllogic` were run; they pass.

Checked by hand, with no test added:

- `create table` refuses the default `'about 2 hours'` and accepts `'1 hr 30 min'`.
- 100,000-character refused texts (repeated parts, a run of spaces, a run of digits) are refused in under 10 ms each, so the expression showed no slow backtracking on them.

# Behaviour to know about

- An insert into a source table now fails if a materialized view over it calls `timespan()` on a text that is only partly understood. Before, the insert succeeded and the view held the wrong duration.
- More than one comma between two parts (`1 hour,, 5 min`) is refused; `1 hour, and 5 min` is accepted. A trailing separator is refused.
- Durations that were stored wrongly before this change are valid durations, so they cannot be found.

# Review findings

**Checked**

- The parser, by reading the diff and with a scratch probe (deleted) of about 20 texts: every unit in one text, repeated units, `- 2 hours`, a no-break space, empty and sign-only texts, `1 hourss`, trailing words, numbers above 2^53 and years out of range. All are read in full or refused.
- Slow or deep regular-expression matching: accepted and refused texts of 100,000 and 3,000,000 characters finish in under 0.2 s, so there is no backtracking problem.
- Callers: only `TIMESPAN_TYPE.validate` and `.parse` use the parser, and both turn its null into the usual refusal.
- Docs: every human-readable duration in `docs/` is still accepted. `docs/functions.md` and `docs/types.md` match the code.
- Tests: each new case pins one accepted spelling, one refused form or the unchanged stored rows. None was cut or added.
- Run: the full `packages/quereus` suite (11628 passing, 23 pending) and its lint pass. In store mode, against a fresh `@quereus/store` build, `98-temporal-edge-cases`, `15-timespan` and `41.2-alter-column` pass. The full store-mode suite was not run, nor was reopening a store that already holds a refused default or view; no code on that path changed.

**Found and done**

- Minor, fixed: the release notes said nothing of this change. An entry was added to `.release-notes.pending.md`, which `docs/releasing.md` says to keep during the cycle. The file is git-ignored, so the entry is not in the commit.
- Major: none. The parser now accepts or refuses the whole text, which closes the class of fault and not only the reported spelling.
- Tripwires: none; the one candidate, matching time on long texts, was measured above.

**Noticed, not changed**

- A human-readable text compared directly with a duration column is not converted: `where d = '2 hours'` finds nothing, while `where d = timespan('2 hours')` does. `TIMESPAN_TYPE.compare` reads ISO text only and compares other text as plain text. This ticket did not cause or change it, and no ticket was filed.
