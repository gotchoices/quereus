description: Turning an existing table into a maintained one can delete rows that other tables still reference, and nothing stops it or records that those references may now be broken, so later queries can silently skip the broken references.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`attachMaintainedDerivation`: the reconcile cascade after the try/catch)
  - packages/quereus/src/core/database-materialized-views.ts (`propagateRefreshChanges`, `enforceRecordAndCascade` — the pipeline refresh uses)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions`)
  - packages/quereus/test/runtime/maintained-parent-fk.spec.ts
  - docs/mv-constraints.md, docs/module-capabilities.md (§ What unchecked maintenance marks: "Not covered yet")
repro: verified
----
`alter table m set maintained as <body>` (attach or re-attach) reconciles `m`'s stored rows to the body's rows with one `'replace-all'` write. The changes that write realizes are sent to maintained tables built on `m` (`_maintainRowTimeCoveringStructures` + `_flushDeferredMaintenance`), but never through parent-side referential enforcement. So a row the reconcile deletes (or whose key it changes) that another table's foreign key references:

- with `foreign_keys` on: no RESTRICT error and no CASCADE / SET NULL / SET DEFAULT — the child is left orphaned;
- with `foreign_keys` off: the child is orphaned and its foreign key is not marked unverified, unlike every other maintenance write (see `constraint-trust-marks-unchecked-maintenance-writes`).

In both cases `foreign_key_info('c').verified` stays 1 while an orphan exists, and the optimizer folds an anti-join over that key to empty: a wrong query result.

Repro (ran it, both option values give the same output):

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1);
create table m (id integer primary key, v integer);
insert into m values (1, 1), (2, 2);
create table c (cid integer primary key, m_id integer references m(id));
insert into c values (10, 2);
alter table m set maintained as select id, v from src;   -- succeeds; m now holds only id 1
select verified from foreign_key_info('c');              -- 1
select count(*) as n from c where not exists (select 1 from m where m.id = c.m_id);  -- 0, should be 1
```

Expected: the attach treats the reconcile's realized diff like every other maintenance write of `m` — the same parent-side enforcement a `refresh` already runs (`propagateRefreshChanges`: change-log recording, parent-side enforcement, the cascade). With the option on, the default RESTRICT fails the attach statement (rolling back its writes and restoring the prior catalog record); with it off, the referencing keys the change can orphan are marked unverified before the cascade.

Points the fix has to settle:

- The cascade currently runs after the try/catch that restores the prior catalog record on failure, so a RESTRICT error raised there would leave the new derivation registered while the statement's writes roll back. The enforcement has to run where a failure restores the prior record, or the failure path has to cover it.
- Read but not run: the attach's changes are also not recorded in the change log, so assertions and watchers do not see them, where a refresh's are. Whether the attach should record them belongs in the same decision; one shared "propagate a privileged write's diff" path for refresh and attach is the natural shape.
- An unwind's re-attach (`_isSchemaUnwinding`) should stay exempt, as it is from the bulk scan.
