description: In a logical table split across several storage tables, setting an optional column on the row whose key is empty (NULL) fails with a "NOT NULL constraint failed" error even when that row's piece already exists, if the piece's key column is declared NOT NULL but its stored rows were never checked. The write should update the existing piece instead.
architecture: docs/lens-default-mapper.md#current-limitations
files:
  - packages/quereus/src/planner/mutation/decomposition.ts (`buildOptionalMemberInsertSelect` ~1520, `buildCapturedMaterializeInsert` ~1379, `buildSelfMaterializeInsertSelect` ~1594, and the EAV analogues — every materialize INSERT that relies on `on conflict (<memberKey>)` to cede matched rows)
  - docs/lens-default-mapper.md (§ Current limitations, the mixed-nullability bullet describes today's behaviour)
repro: verified
severity: edge-case
likelihood: contrived
tradeoffs: It needs a nullable logical key, a member key declared NOT NULL but unverified, and a stored NULL-keyed member row all at once, and the failure is loud and atomic rather than silent, so a maintainer may reasonably leave it documented.
----
Found while implementing `constraint-trust-key-correlation-reads-column-state`, which made the member UPDATE reach such a component.

## Observed

Anchor `W_core (id integer null primary key, name text)`, optional member `W_tag (id, tag)` whose `id` was declared nullable, given a row `(null, 'tn')`, then `alter column id set not null` through a module that registers it unverified (the test helper `TotalMemoryModule` in `packages/quereus/test/util/unverified-module.ts`). Logical table `W { id integer null primary key, name text, tag text null }`.

```sql
select * from x.W where id is null;              -- (null, 'n', 'tn'): the component is found
update x.W set tag = 'z' where id is null;       -- NOT NULL constraint failed: W_tag.id
```

## Cause

An optional member's constant write lowers to a matched UPDATE plus a materialize INSERT `insert into W_tag (id, tag) select W_core.id, 'z' from W_core where <pred> on conflict (id) do nothing`, which relies on the conflict to cede rows that already have a component. For the NULL-keyed anchor row the INSERT proposes `(NULL, 'z')`, and the member's declared NOT NULL on `id` rejects it before the conflict with the existing `(NULL, 'tn')` row is considered. The matched UPDATE did reach the component. The anchor-resolvable `on conflict … do update` upsert and the captured / self-reference materialize INSERTs have the same shape.

## Expected

The existing component is updated (`tag = 'z'`), as it is when the member key is declared nullable. When no component exists, the INSERT still fails NOT NULL, which is the documented behaviour for a member key that cannot hold NULL.

## Notes

The verified case is deliberate and documented (a component keyed NULL cannot exist there, so the INSERT's failure is the honest answer). One direction: restrict each materialize INSERT's source to anchor rows with no component (a NULL-safe `not exists` over the member) instead of relying on `on conflict` to cede matched rows; that also removes the NULL key from the INSERT whenever the component exists. A mandatory member's UPDATE of such a row is a different matter: it re-checks the whole stored row and fails NOT NULL on the stored NULL key, as a sibling-column update of any row stored before the rule does.
