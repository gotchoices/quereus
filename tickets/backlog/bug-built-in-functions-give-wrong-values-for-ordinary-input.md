---
description: Five small faults in built-in functions: `trim` with a hyphen among its characters, variance of equal or large numbers, a duration divided by 7, text lengths with emoji, and `date(x)` for the last day of the year 9999.
architecture: docs/functions.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Built-in functions give wrong values for ordinary input

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `trim(code, ' -_')` also removes letters and digits, because the hyphen is read as a range. | Trimming a set of characters with a hyphen in the middle. | small |
| Variance and standard deviation come out negative, NULL or as noise. | Equal decimals, or large numbers close together, such as timestamps. Use a running mean (Welford). | small |
| A duration divided by 7 is NULL, because the result is not a whole number of seconds. | Working out an average duration. | small |
| `length`, `instr`, `lpad` and `rpad` count an emoji as two characters and `substr` counts one, so text is cut in the wrong place. | Combining them on text with emoji. Decide one unit and use it in all. | small |
| `date(x) = '9999-12-31'` finds nothing. | Using that date for "no end". | small |

**Where to look:** packages/quereus/src/func/builtins/string.ts (`trimWithChars` l.127-131 builds a character class), aggregate.ts, datetime.ts and timespan.ts beside it, packages/quereus/src/types. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**`trim` with a hyphen in its list of characters**

```sql
select trim('BOLT-12', ' -_');  -- today: ''       expected: 'BOLT-12'
select trim(',x.', '+-/');      -- today: 'x'      expected: ',x.'
select trim('--x--', '_- ');    -- today: '--x--'  expected: 'x'
```

The same character class also cuts an emoji in half, because the expression has no `u` flag and so works on UTF-16 halves (added 2026-12-30, run on the source after v6.4.0). Two emoji that share their first half are enough:

```sql
select hex(trim('😀a', '😎'));    -- today: 'EFBFBD61' (a broken character, then 'a')  expected: 'F09F988061' (unchanged)
```

The same expression is also slow (added 2026-12-30, measured on the source after v6.4.0): `[...]+$` is tried again from every character of a long run that does not reach the end of the text. `select rtrim(?, ' a')` over `n` times `a` followed by `b` took 442 ms for 20,000 characters, 1,997 ms for 40,000 and 7,767 ms for 80,000, so four times as long for twice the text. Comparing code points against a set from each end, without a regular expression, removes all three faults.

**Variance and standard deviation**

```sql
create table t (id integer primary key, v real);
insert into t values (1, 0.1), (2, 0.1), (3, 0.1);
select var_pop(v), stddev_pop(v) from t;
-- today: -1.734723475976807e-18, null
-- expected: 0, 0
delete from t;
insert into t values (1, 1000000000), (2, 1000000001), (3, 1000000002);
select var_pop(v), var_samp(v) from t;
-- today: 0, 0
-- expected: 0.6666666666666666, 1
```

**A duration that is not a whole number of seconds**

```sql
select timespan('PT1H') / 7;      -- today: null  expected: about PT514.285714S
select timespan('PT1S') * 0.5;    -- today: null  expected: PT0.5S
select timespan('PT0.5S') * 1;    -- today: null  expected: PT0.5S
```

**Text functions over an emoji**

```sql
select length('😀 ab');                                 -- today: 5       expected: 4
select instr('😀 ab', ' ');                             -- today: 3       expected: 2
select substr('😀 ab', instr('😀 ab', ' ') + 1);        -- today: 'b'     expected: 'ab'
select lpad('😀', 3, '.');                              -- today: '.😀'   expected: '..😀'
```

**The last day of the year 9999**

```sql
create table t (id integer primary key, d date);
insert into t values (1, '9999-12-31');
select id from t where date(d) = '9999-12-31';
-- today: no rows
-- expected: 1
```
