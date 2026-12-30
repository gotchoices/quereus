---
description: A query can name the columns of a table function, as in `generate_series(1, 3) as g(n)`. The engine left those names out when it wrote the query back as SQL text, so saved views broke or showed swapped columns after a reopen. The names are now written; this needs a review.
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

# Known gaps

- "Reopen" in the persistence tests is a second in-memory `Database` that imports the generated DDL, as elsewhere in that file. No test reopens a real store with such a view, and `yarn test:store` was not run. The `@quereus/store` suite passed but has no case for this.
- The ticket says `apply schema` replaces an affected view once. That is reasoned from the text comparison, not tested.
- The emitter writes only the name of a schema-qualified function source (`main.f(1)` becomes `f(1)`). This was so before. The planner also looks at the name alone, so I saw no effect on results and left it.

# Release note

Added to the untracked `.release-notes.pending.md`, after the entry on lost parentheses. It says that a view already saved without the names has to be created again. The file is gitignored, so it does not appear in the diff.
