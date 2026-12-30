---
description: A query can name the columns of a table function, as in `generate_series(1, 3) as g(n)`. The engine left those names out when it wrote the query back as SQL text, so saved views broke or showed swapped columns after a reopen. The names are now written.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `sourceAliasToString`, and its three callers in `fromClauseToString` and `subqueryTargetToString`
  - packages/quereus/test/emit/ast-stringify.spec.ts
  - packages/quereus/test/emit-roundtrip-positions.spec.ts
  - packages/quereus/test/emit-roundtrip-property.spec.ts
  - packages/quereus/test/view-mv-ddl-persistence.spec.ts
  - docs/sql.md
  - docs/sql-functions.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What changed

`FunctionSource.columns` was parsed and planned but never emitted. One helper, `sourceAliasToString(alias, columns)`, now writes the alias and the list for function sources, subquery sources and subquery update/delete targets. It replaces the two existing copies of that code. The parser and planner are unchanged.

**One departure from the ticket text.** The ticket gave the form as ` as a(b, c)` and also asked that subqueries print what they print today. Today they print ` as a (b, c)`, with a space. The two requests conflict, so I kept the space for all three places: removing it would change the saved text of every view with a named subquery source for no gain.

`as j()` is written as `as j`. A short list is written as it stands.

# Tests

With the list removed again from the function case only, 8 tests in the four files below failed; with the fix all pass.

- `ast-stringify.spec.ts`, "FROM source alias and column list": exact text for a function with no alias, an alias, a full list, a short list, quoted names and an empty list, and that the two subquery forms keep today's text.
- `emit-roundtrip-positions.spec.ts`: a function source's alias, and its column name inside the `delete … where x in (select x from generate_series(5, 6) as g (x))` statement. Each runs with every reserved word and with an ordinary name, and compares syntax trees.
- `emit-roundtrip-property.spec.ts`: random function sources with 0 to 3 names, alone or on either side of a cross join, `lateral` or not.
- `view-mv-ddl-persistence.spec.ts`: the view with new names and with swapped names, comparing values before and after a reopen; the materialized view is created, follows an update of `src.n`, and has the same rows after a reopen.

Results: `@quereus/quereus` 11723 passing and lint clean; `@quereus/store` 2211 passing.

# Release note

Added to the untracked `.release-notes.pending.md`, after the entry on lost parentheses. It says that a view already saved without the names has to be created again. The file is gitignored, so it does not appear in the diff.

## Review findings

**Checked.** The implement diff; the parser, AST, planner node and every other place in `src` that handles a function source (scope analysis, column and table rename, clones for view writes); the docs and the release note.

**Correctness: no defects found.** The helper writes what the parser accepts, and no alias, an empty list, a short list and quoted names are all covered. Keeping the space in ` as a (b, c)` is right, because the subquery text is already saved in catalogs. Clones spread the node, so the list survives view rewriting.

**Gaps from the handoff, now closed by a throwaway script (not kept):**
- Store-backed reopen, with the `@quereus/store` module closed and its catalog loaded in a new session over in-memory key-value stores: a view with swapped names and a materialized view with a named column returned the same rows, and the materialized view followed a later update. LevelDB files on disk were not used.
- `apply schema` over a view defined without the names: the diff showed one drop and one create, the view then read correctly, and a second diff was empty.
- No permanent test was added for either: the emitted text is what both depend on, and it is already pinned.

**Minor, fixed here.** The grammar in `docs/sql.md` left the column list off both subquery forms and showed their alias as required in `from`, where it is optional. The doc comment on the parser's `functionSource` did not mention the list.

**Tests.** Kept as they are. The exact-text, reserved-word, random round-trip and persistence tests each check something different.

**Left alone.** A schema-qualified function source loses its schema when written. The planner ignores that schema too, so results do not differ, and it predates this change.

**Tickets and tripwires filed: none.** Nothing found was a remaining defect or depended on a future condition.

**Results.** `@quereus/quereus` 11723 passing, lint clean; `@quereus/store` 2211 passing against a fresh engine build. `yarn test:store` was not run: the change is in the emitter, which does not depend on the storage module. The review's own edits are to docs and one comment.
