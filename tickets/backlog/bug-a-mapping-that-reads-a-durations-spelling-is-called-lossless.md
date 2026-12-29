---
description: A schema mapping over a duration column can depend on how the duration was written, for example 'PT1H' or 'PT60M'. The deploy check looks only at the spelling in the column's list of allowed values, so it reports nothing, and writing back a value that was just read changes the stored duration.
architecture: docs/lens-prover.md
files:
  - packages/quereus/src/schema/lens-prover.ts   # `proveForwardInjective`, `enumerableDomain`
  - packages/quereus/test/logic/55.5-lens-authored-inverse.sqllogic
repro: verified
severity: corruption
likelihood: contrived
tradeoffs: It needs a duration column with a list of allowed values, a mapping that turns the duration into text, and a stored value in another spelling than the list; the cheap fix also costs sound mappings over such columns their proof.
---

Found while working `bug-a-check-that-compares-a-date-with-text-makes-queries-lose-rows`. By reading, it was so before that change.

# Reproduction

Run on the tree of 2026-12-29.

```sql
declare schema tb { table shift (id integer primary key, d timespan not null check (d in ('PT1H', 'PT2H'))) }
apply schema tb;
insert into tb.shift values (1, 'PT60M');   -- allowed: equal to 'PT1H'. Stored as 'PT60M'

declare logical schema tl { table shift (id integer primary key, kind text null check (kind in ('one', 'two'))) }
declare lens for tl over tb {
	view shift as select id, case cast(d as text) when 'PT1H' then 'one' else 'two' end as kind
		with inverse (d = case new.kind when 'one' then 'PT1H' else 'PT2H' end)
	from tb.shift
}
apply schema tl;

select count(*) from quereus_lens_advisories('tl');   -- 0
update tl.shift set kind = kind where id = 1;
select d from tb.shift;                               -- 'PT2H'; it was 'PT60M'
```

# Why

`proveForwardInjective` evaluates the mapping for each value in the list of the storage column. If the results are all different and stay within the logical column's list, it calls the mapping one-to-one, and the `lens.getput-lossy` notice is left out. That assumes that every stored value is one of the listed ones. For a type that compares by meaning (`timespan`, and by reading also `json`), a stored value only has to be equal to a listed one.

# Expected

The notice appears for a mapping that is not one-to-one over every value the column can store.

# Consequence to weigh

The simplest rule is to prove nothing over a storage column of such a type. The same proof decides whether a logical primary key or `unique` over the mapped column can be written and enforced, so sound mappings over such a column would lose that: the key becomes read-only, and the `unique` fails with `lens.unrealizable-constraint`. A narrower rule accepts mappings that only compare the column (`case d when 'PT1H' …`) and refuses those that turn it into text.
