---
description: A logical column may be empty and also has a list of allowed values. When its mapping turns "empty" into one of those values, the deploy check still calls the mapping proven, so an application that stores "empty" silently reads back another value.
architecture: docs/lens-prover.md
files:
  - packages/quereus/src/schema/lens-prover.ts   # `provePutGetByEnumeration`, `enumerableDomain`, `proveForwardInjective`
  - packages/quereus/test/logic/55.5-lens-authored-inverse.sqllogic
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Checking NULL as well can refuse or warn about mappings that deploy without a word today, including ones whose application never writes NULL.
---

Found while working `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear`, which names it as a separate defect.

# Reproduction

Run on the tree of 2026-12-29.

```sql
declare schema tb { table s (id integer primary key, d text not null check (d in ('a', 'b'))) }
apply schema tb;
insert into tb.s values (1, 'a');

declare logical schema tl { table s (id integer primary key, kind text null check (kind in ('one', 'two'))) }
declare lens for tl over tb {
	view s as select id, case d when 'a' then 'one' else 'two' end as kind
		with inverse (d = case new.kind when 'one' then 'a' else 'b' end)
	from tb.s
}
apply schema tl;

select count(*) from quereus_lens_advisories('tl');   -- 0
update tl.s set kind = null where id = 1;
select kind from tl.s;                                -- 'two'; NULL was written
```

Without the check on `kind`, the same lens deploys with the `lens.getput-lossy` notice.

# Why

A lens mapping with a written inverse is tested by running it for each value the logical column can hold, taken from the column's `check (… in (…))` (`enumerableDomain`). The function leaves NULL out, with the comment that an `in` list never admits one. A check does admit it: it refuses a row only when it is false, and `null in ('one', 'two')` is NULL. `provePutGetByEnumeration` therefore reports "proved" for a nullable column without having tried NULL.

The other direction (`proveForwardInjective`) already requires a storage column that never holds NULL.

# Expected

For a logical column that may hold NULL, the test covers NULL as well. A mapping that does not give NULL back for a written NULL is not called proven, and the author is told. A NOT NULL logical column keeps today's result.

# Related

- `bug-a-mapping-that-reads-a-durations-spelling-is-called-lossless` (backlog) is about the same assumption, that a column holds only the listed values, for the spelling of a storage value. The change is in the other direction of the proof.
- `DomainConstraint` in `planner/nodes/plan-node.ts` now states that a bound taken from a check says nothing about NULL.
