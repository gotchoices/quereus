---
description: `'ABC%' like column` leaves out matching rows. The planner takes the constant for the pattern and turns it into a range on the column, although here the column is the pattern.
architecture: docs/optimizer-rules.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: rare
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A pattern on the left of `like` leaves out matching rows

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `'ABC%' like column` leaves out matching rows. | The comparison written the unusual way round. Applies to `glob` too, by reading. | small |

**Where to look:** packages/quereus/src/planner/analysis/constraint-extractor.ts l.1260: turning a comparison around leaves `like` as it is, with the comment "Not flippable", so the column and the pattern change places. It should give no constraint. This names the area; the cause was not traced here.

**Beside it:** `fix/bug-a-question-mark-in-a-like-pattern-is-not-literal`, `fix/bug-like-and-glob-with-many-wildcards-take-exponential-time`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**A constant on the left of `like`**

```sql
create table t (id integer primary key, pat text);
insert into t values (1, '%'), (2, 'a%'), (3, 'abc%'), (4, 'A%'), (5, 'AB%'), (6, 'ABC%'), (7, '1%'), (8, '12%'), (9, 'zzz');
select pat from t where 'abc%' like pat;
select pat from t where 'ABC%' like pat;
select pat from t where '12%' like pat;
-- today, on a storage module that turns a `like` constraint into a range on an index of pat: 'a%', 'abc%'; then 'ABC%'; then '12%'
-- expected: '%', 'a%', 'abc%'; then '%', 'A%', 'AB%', 'ABC%'; then '%', '1%', '12%'
```

The in-memory module gives the right rows, so a test of the constraint itself is shorter: by reading, `extractConstraints` over `'abc%' like pat` returns a `LIKE` constraint on `pat` with the value `'abc%'`; it should return none.
