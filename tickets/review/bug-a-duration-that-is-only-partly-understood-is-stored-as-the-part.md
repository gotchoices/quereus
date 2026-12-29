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

# For the reviewer

- An insert into a source table now fails if a materialized view over it calls `timespan()` on a text that is only partly understood. Before, the insert succeeded and the view held the wrong duration. This follows from the ticket, which only names the refill case.
- Not run: reopening a store that already has a refused default or a view over such a text. The ticket describes that behaviour, and no code on that path was changed.
- More than one separator word or comma between two parts (`1 hour,, 5 min`) is refused; `1 hour, and 5 min` is accepted. A trailing separator is refused.
- `.release-notes.pending.md` is git-ignored and was not edited. The release notes should have a line on this: texts that were stored in part are now errors, and values already stored wrongly cannot be found, because they are valid durations.
