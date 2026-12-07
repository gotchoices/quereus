description: Asking `json_each` to list the elements of a NULL value returns one row describing a JSON null, where SQLite returns no rows. Queries that expand an optional JSON column get a spurious row for every NULL.
files: packages/quereus/src/func/builtins/json-tvf.ts (`json_each`, `json_tree` — `coerceToJsonValue` call), docs/functions.md
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: Quereus is not bound to SQLite behaviour, and callers can already write `coalesce(x, '[]')`; changing it alters results for anyone relying on the current row.
----

# `json_each(null)` yields a row

`select * from json_each(null)` returns `[{"key":null,"value":null,"type":"null","atom":null,"id":0,"parent":null,"fullkey":"","path":""}]`. SQLite returns no rows for a SQL NULL argument (it treats a NULL input as an empty document), and so `select e.id, d.value from Entity e cross join lateral json_each(e.params) d` in SQLite skips entities whose `params` is NULL, while Quereus emits one row per such entity with `value` null.

Cause: the implementation in `json-tvf.ts` passes the argument through `coerceToJsonValue`, which maps SQL NULL to the JSON `null` value; the scalar branch then yields one row for that scalar. A JSON document containing the literal `null` (`json_each('null')`) should keep yielding its one row; only a SQL NULL argument should yield none. Check `json_tree` for the same behaviour.

Found while working `bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context` (2026-12-07). Expected: `json_each(null)` and `json_tree(null)` return no rows; document it in `docs/functions.md`.
