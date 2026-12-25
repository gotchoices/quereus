description: When turning a table into a maintained one is undone (rolled back, or failed after the switch), the table stays marked as maintained and up to date while holding its old rows, so it silently disagrees with its own definition from then on.
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts      # attachMaintainedDerivation: between its first try/catch and the `linkAndPropagateAttach` try
  - packages/quereus/src/runtime/emit/materialized-view.ts              # refreshMaintainedTable / markStaleIfPresent: the remedy refresh already uses
  - packages/quereus/src/core/database-materialized-views.ts            # settleBehindMark: already finds a view again by its `behind` object
  - packages/quereus/src/core/database-transaction.ts                   # onUndo contract
  - packages/quereus/test/maintained-table-attach-detach.spec.ts        # tests go here
  - packages/quereus/test/maintained-table-refresh-revalidation.spec.ts # ~734: the refresh's existing rollback tests
  - packages/quereus/test/logic/50.4-declare-schema-apply-restore.sqllogic # ~1309-1387: fails if the unwind exemption is missing
  - docs/materialized-views.md                                          # line 229 describes refresh's undo; attach has no counterpart
difficulty: medium
repro: verified
----
# An undone attach leaves the derivation live over the pre-attach rows

Promoted from `backlog/` by the fix pass on `bug-uncommitted-attach-is-adopted-with-old-rows`: that ticket cannot meet its requirement after a rollback without this one.

`alter table m set maintained as <body>`, and the fill behind `create table … maintained as`, switch the catalog record to a maintained table and stage `m`'s new rows in the transaction. Under the default (`permissive`) DDL transaction policy the catalog switch survives a rollback, which is documented. The rows do not. `m` is then a live, non-stale maintained table whose rows are not what its body derives, later source writes are applied on top of the wrong base, and the query rewrite trusts it.

`refresh materialized view` has the same problem and handles it: `refreshMaintainedTable` registers `db._onTransactionUndo(() => markStaleIfPresent(...))`, which marks the table stale when its work is undone. The attach registers nothing.

## Reproductions (memory backend)

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1), (2, 100);
create table m (id integer primary key, v integer);
insert into m values (1, 1);
```

Each ends with `m` maintained, `derivation.stale === false`, holding `(1, 1)` only.

1. `begin; alter table m set maintained as select id, v from src; rollback;`, and the same with `savepoint s` / `rollback to savepoint s`.
2. A consumer fails inside the attach: first `create table m2 (id integer primary key, v integer, check (v < 50)) maintained as select id, v from m;`, then the attach, in autocommit or in a transaction.
3. A commit-time assertion rejects it: first `create assertion m_small check (not exists (select 1 from m where v > 50));`, then the attach.
4. `drop table m; begin; create table m (…) maintained as select id, v from src; rollback;` leaves `m` empty.

**A second arm in refresh, found and verified in this pass.** Refresh's undo action looks the view up by name, so a rename in the same transaction loses it:

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1);
create materialized view m as select id from src where v <> 5;
alter table src alter column v set data type text;   -- m is stale
insert into src values (2, 2);
begin; refresh materialized view m; alter table m rename to m2; rollback;
-- m2: stale = false, rows [1]; the body yields 1, 2
```

## The change

One helper used by both attach and refresh, which marks a maintained table stale if the work done so far in the transaction is undone. It was prototyped in the attach and then removed. With it, every attach case above ends stale and a `refresh materialized view` restores the right rows.

- **Where the attach registers it.** After the first `try`/`catch` (the reconcile) and before the `try` around `linkAndPropagateAttach`. The attach's savepoint is still open there. A failure in the cascade rolls that savepoint back, which runs the action (reproduction 2). A release moves the action to the enclosing layer, where a rollback or a failed commit runs it (1, 3, 4). No catch block needs its own marking.
- **How it finds the table.** By the identity of `derivation.behind`, which a rename keeps, as `settleBehindMark` does. If no view has that object, fall back to the schema and name noted at registration. The fallback covers a detach and re-attach in the same transaction, which gives the derivation a new `behind`. At worst the fallback marks a view that did not need it, which costs one refresh.
- **Not during a schema unwind** (`db._isSchemaUnwinding()`). When `apply schema` fails, its unwind re-attaches the derivation the table had before the apply, and the rollback restores the rows that derivation described, so the view is current. Without this exemption `50.4-declare-schema-apply-restore.sqllogic` fails at line 1380.

The helper replaces `markStaleIfPresent`. Keep that function's `NOTE:` about over-staling, which applies to both callers. `materialized-view.ts` imports from `materialized-view-helpers.ts`, so the helper belongs in the latter, or on the MV manager next to `settleBehindMark`, sharing its lookup.

## What was run with the prototype

The full `@quereus/quereus` suite: 7179 passing. The one failure was a timing sentinel, reported in `tickets/.pre-existing-error.md`. Only the attach had been changed; refresh still used its own by-name action.

## TODO

- Add the shared helper; register it from `attachMaintainedDerivation` and `refreshMaintainedTable`; delete `markStaleIfPresent`.
- Tests in `maintained-table-attach-detach.spec.ts`: explicit rollback, rollback to a savepoint, consumer failure, assertion failure, rollback after a rename. Each asserts that `m` is stale and that a refresh makes it correct. Table-drive them; the setup is shared.
- One test for refresh, rename, rollback beside the existing refresh rollback tests.
- `docs/materialized-views.md`: say that undoing an attach leaves the table maintained but stale, near the attach section (~190), as line 229 does for refresh. Extend the `refreshMaintainedTable` and `attachMaintainedDerivation` doc comments to match.
- `yarn workspace @quereus/quereus run lint` and `run test`; then `yarn build`, because `@quereus/store`'s tests load the engine from `dist`.
