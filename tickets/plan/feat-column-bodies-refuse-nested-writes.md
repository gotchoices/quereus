description: A column default, check constraint or generated column whose expression holds an insert, update or delete is accepted when nondeterministic_schema is on, and then runs that write each time a row is inserted or checked. It should be refused when declared, whatever the option says, as views already are.
architecture: docs/determinism.md#the-nondeterministic_schema-option
files: packages/quereus/src/planner/building/reject-stored-body-writes.ts, packages/quereus/src/planner/building/ddl.ts, packages/quereus/src/planner/building/alter-table.ts, docs/determinism.md
----

# Column defaults, checks and generated columns refuse nested writes

Reported from SiteCAD (its ticket `drop-sitecads-stored-write-refusal-once-quereus-refuses-dml-in-column-bodies`, blocked on this). Decided by Nate on 2026-12-03: Quereus refuses DML in these bodies whatever `nondeterministic_schema` says. SiteCAD turns the option on for every database (lamina's `lensWrites: true`) and keeps its own duplicate refusal until a release carries this.

## The rule

A column default, check constraint or generated column whose expression holds an `insert`, `update` or `delete` (at any depth, e.g. `(select count(*) from (delete from E where id = 12 returning id) x)`) is refused when it is declared: `create table`, `alter table … add column` / `add constraint`, and `apply schema`. `nondeterministic_schema` relaxes whether those expressions must be deterministic, not this rule. Same treatment and wording style as `stored-bodies-refuse-nested-writes` gave views, materialized views, maintained tables and assertions.

## Measured on 5.9.0 (SiteCAD, 2026-12-03)

Over a table `E` with rows 11, 12, 13:

| Definition | Option off | Option on |
|---|---|---|
| generated column holding a delete | accepted at create, refused at first insert (non-deterministic) | accepted; first insert deletes row 12 |
| default holding a delete | refused at create | accepted; first insert deletes the row |
| check holding a delete | refused at first use | accepted; first insert deletes the row |
| view, MV, maintained table, assertion, partial index | refused | refused |

Re-check on the current release before starting; nothing on the board since suggests it changed.

## Tests

For each of default, check and generated column, with the option on and off: via `create table`, via `alter table add column` (default, generated) / `add constraint` (check), and via `declare schema` + `apply schema`. Each is refused at declaration and the target row survives. The `rejectStoredBodyWrites` walk can likely be reused on the planned expression.
