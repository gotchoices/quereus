---
description: Asked what a statement reads, the engine lists columns of a view that nothing in the answer depends on, so an application hides whole records because of one private note; in a few query shapes it also leaves out columns the answer does depend on. Make the list follow what the result can depend on.
architecture: docs/change-scope.md
files:
  - packages/quereus/src/planner/analysis/change-scope.ts   # `collectColumnReads`, `buildColumnSet`, `AnalyzeReadsOptions`
  - packages/quereus/src/planner/analysis/result-columns.ts   # new; full text below
  - packages/quereus/src/planner/analysis/required-columns.ts   # the similar analysis for scans; stays separate, cross-reference in its header
  - packages/quereus/src/planner/analysis/write-site-analysis.ts   # `analyzeReads` caller; `targetReads` relies on `'all'` meaning "no column referenced"
  - packages/quereus/test/optimizer/change-scope-analyzer.spec.ts   # § column tracking
  - packages/quereus/test/optimizer/write-scope-analyzer.spec.ts
  - docs/change-scope.md
  - docs/write-scope.md
difficulty: medium
repro: verified
---

`Statement.getChangeScope()` reports, per table, the columns a statement reads. `collectColumnReads` answers by collecting every `ColumnReferenceNode` anywhere in the plan. That is wrong in both directions. Everything below was run on HEAD (after v6.4.0).

# What happens today

Tables: `T (id integer primary key, name text null, secret text null, n integer null)` and `U (id integer primary key, tid integer null, note text null, x integer null)`. Views: `V` as in the original report (`select s.name as name, s.secret as secret from (select t.id as id, t.name as name, t.secret as secret from T t) s`), `V2` = `select name, max(secret) as secret, count(*) as c from T group by name`, `V3` = `select 't' as k, name, secret, n from T union all select 'u', note, note, x from U`.

**Too wide (the report).** The report's own statement, `select name from V`, already answers `T[name]`: `ruleProjectionPruning` now looks through aliases. The rest still reproduces:

| Statement | Today | Needed |
|---|---|---|
| `select name from V where name = 'a'` | `T[id,name,secret]` | `T[name]` |
| `select name from V2` | `T[name,secret]` | `T[name]` |
| `select name from V3` | `T[n,name,secret] U[note,x]` | `T[name] U[note]` |
| `select count(*) from V` | `T[name,secret]` | no column's value; see *A table needed for its rows only* |

**Too narrow (found while researching; breaks the document's promise that a scope never describes less than the query may read).** A star is passed through without any column reference, so under an operator that mints new attribute ids or drops the branch's ids, its columns are lost:

| Statement | Today | Missed |
|---|---|---|
| `select id, tid, note, x from U union all select * from T where name = 'a'` | `T[name]` | `id, secret, n` |
| `with c as (select * from T where id > 1) select name from c` | `T[id]` | `name` |
| `with c as (select * from T where id > 1) select * from c` | `T[id]` | `name, secret, n` |
| `insert into W select * from T where name = 'a'` (`getWriteScope().reads`) | `T[name]` | `id, secret, n` |

Without a filter these report `'all'`, only because "no reference at all" becomes `'all'`.

# Design

Replace the collection with a top-down walk that pushes demand (output column positions of a relation) from the statement's result to the table references. The code site is one, so both directions are fixed by the same change. No optimizer change.

The module below was prototyped and wired in, then removed from the tree. With it:

- An oracle ran 74 queries over filled `T` and `U`, changed each column of each reported table in turn, and re-ran the query. Every column that moved the result was listed. Today's code misses columns in 3 of the 74.
- The existing specs that use a scope passed: change-scope-analyzer, write-scope-analyzer, required-columns, logic/change-scope, external-change-watch, external-row-change-ingestion, mv-behind, mv-chain-watch, parameter-key-spellings, parameter-types, delta-executor-watch, and all `*write-scope*` and `*lens*` specs. The full suite, lint and store mode were **not** run.

Two points the ticket's original sketch missed, both found by running:

- **Do not count an expression node only once.** Decorrelating `(select max(note) from U where U.tid = T.id)` puts the same `ColumnReferenceNode` object into the aggregate's group key and the join's condition. With a visited set, the second use is skipped and `U.tid` is lost.
- **The window operator needs its own rule.** Demanding its whole source lists columns that today's code does not (`n` for `select name from (select name, row_number() over (order by secret) rn from T) q`).

```ts
/**
 * Result-column analysis: for every table reference in a logical plan, the table columns
 * the statement's result can depend on. Backs `TableWatch.columns` (docs/change-scope.md
 * § `columns` semantics).
 *
 * Not the question `required-columns.ts` answers. That one asks what a scan must fill
 * so every expression the finished plan *evaluates* has its input; an unused projection
 * is still evaluated, so its inputs count there. Here they do not.
 *
 * A top-down walk pushes *demand* — output column positions of a relation — from the
 * statement's result towards the tables. An operator not modelled in `visitRelation` demands
 * every column of its relational inputs and counts every expression it holds, which is
 * what keeps the analysis sound when an operator is added without updating this file.
 *
 * A column reference that none of its operator's own inputs publishes (a correlated
 * reference, or an id an optimizer rewrite left pointing deeper) is demanded of every
 * relation that publishes the id, so an unresolved reference widens, never narrows.
 */
import type { PlanNode, RelationalPlanNode } from '../nodes/plan-node.js';
import { isRelationalNode } from '../nodes/plan-node.js';
import { PlanNodeCharacteristics } from '../framework/characteristics.js';
import { ColumnReferenceNode, TableReferenceNode } from '../nodes/reference.js';
import { ProjectNode } from '../nodes/project-node.js';
import { FilterNode } from '../nodes/filter.js';
import { SortNode } from '../nodes/sort.js';
import { LimitOffsetNode } from '../nodes/limit-offset.js';
import { AliasNode } from '../nodes/alias-node.js';
import { AssertedKeysNode } from '../nodes/asserted-keys-node.js';
import { RetrieveNode } from '../nodes/retrieve-node.js';
import { WindowNode } from '../nodes/window-node.js';
import { AggregateNode } from '../nodes/aggregate-node.js';
import { JoinNode } from '../nodes/join-node.js';
import { SetOperationNode } from '../nodes/set-operation-node.js';
import { CTENode } from '../nodes/cte-node.js';
import { CTEReferenceNode } from '../nodes/cte-reference-node.js';
import { ExistsNode } from '../nodes/subquery.js';
import { ReturningNode } from '../nodes/returning-node.js';
import { ConstraintCheckNode } from '../nodes/constraint-check-node.js';
import { DmlExecutorNode } from '../nodes/dml-executor-node.js';
import { UpdateNode } from '../nodes/update-node.js';
import { DeleteNode } from '../nodes/delete-node.js';

/** Column positions of each table reference the result depends on. A reached table needed for its rows only maps to an empty set. */
export function computeResultColumns(root: PlanNode): Map<TableReferenceNode, ReadonlySet<number>> {
	return new ResultColumnWalk().run(root);
}

class ResultColumnWalk {
	private readonly demanded = new Map<PlanNode, Set<number>>();
	private readonly unresolvedIds = new Set<number>();
	private readonly pending = new Set<PlanNode>();

	run(root: PlanNode): Map<TableReferenceNode, ReadonlySet<number>> {
		if (isRelationalNode(root)) this.demandAll(root);
		else this.countExpression(root, []);
		this.drain();

		const result = new Map<TableReferenceNode, ReadonlySet<number>>();
		for (const [node, columns] of this.demanded) {
			if (node instanceof TableReferenceNode) result.set(node, columns);
		}
		return result;
	}

	private drain(): void {
		while (this.pending.size > 0) {
			const [node] = this.pending;
			this.pending.delete(node);
			this.visitRelation(node as RelationalPlanNode, this.demanded.get(node)!);
		}
	}

	private demand(node: RelationalPlanNode, positions: Iterable<number>): void {
		let have = this.demanded.get(node);
		let grew = false;
		if (!have) {
			have = new Set();
			this.demanded.set(node, have);
			grew = true;
			for (const id of this.unresolvedIds) {
				const index = node.getAttributeIndex().get(id);
				if (index !== undefined) have.add(index);
			}
		}
		for (const position of positions) {
			if (!have.has(position)) {
				have.add(position);
				grew = true;
			}
		}
		if (grew) this.pending.add(node);
	}

	private demandAll(node: RelationalPlanNode): void {
		this.demand(node, node.getAttributes().keys());
	}

	/**
	 * Demand everything `node`, an expression held by an operator reading `inputs`, reads.
	 * Not memoized by node: a decorrelated subquery shares one expression node between a
	 * group key and a join condition, and each operator must resolve it against its own inputs.
	 */
	private countExpression(node: PlanNode, inputs: readonly RelationalPlanNode[]): void {
		if (node instanceof ColumnReferenceNode) {
			this.demandId(node.attributeId, inputs);
			return;
		}
		for (const child of node.getChildren()) {
			if (!isRelationalNode(child)) this.countExpression(child, inputs);
			else if (node instanceof ExistsNode) this.demand(child, []);
			else this.demandAll(child);
		}
	}

	private demandId(id: number, inputs: readonly RelationalPlanNode[]): void {
		let resolved = false;
		for (const input of inputs) {
			const index = input.getAttributeIndex().get(id);
			if (index === undefined) continue;
			this.demand(input, [index]);
			resolved = true;
		}
		if (resolved || this.unresolvedIds.has(id)) return;
		this.unresolvedIds.add(id);
		for (const node of [...this.demanded.keys()] as RelationalPlanNode[]) {
			const index = node.getAttributeIndex().get(id);
			if (index !== undefined) this.demand(node, [index]);
		}
	}

	private visitRelation(node: RelationalPlanNode, demanded: ReadonlySet<number>): void {
		if (node instanceof TableReferenceNode) return;

		// Operators that emit their input's columns at the same positions.
		if (node instanceof FilterNode || node instanceof SortNode || node instanceof LimitOffsetNode
			|| node instanceof AliasNode || node instanceof AssertedKeysNode || node instanceof RetrieveNode
			|| node instanceof CTENode || node instanceof CTEReferenceNode) {
			this.demand(node.source as RelationalPlanNode, demanded);
			this.countHeldExpressions(node, [node.source as RelationalPlanNode]);
			return;
		}
		if (node instanceof ProjectNode) {
			this.demand(node.source, []);
			node.projections.forEach((projection, i) => {
				if (demanded.has(i) || PlanNodeCharacteristics.subtreeHasSideEffects(projection.node)) {
					this.countExpression(projection.node, [node.source]);
				}
			});
			return;
		}
		if (node instanceof AggregateNode) {
			this.demand(node.source, []);
			for (const key of node.groupBy) this.countExpression(key, [node.source]);
			node.aggregates.forEach((aggregate, i) => {
				if (demanded.has(node.groupBy.length + i) || PlanNodeCharacteristics.subtreeHasSideEffects(aggregate.expression)) {
					this.countExpression(aggregate.expression, [node.source]);
				}
			});
			return;
		}
		if (node instanceof WindowNode) {
			// source columns ++ one column per function; partition, order and arguments always count.
			const sourceCount = node.source.getAttributes().length;
			this.demand(node.source, [...demanded].filter(i => i < sourceCount));
			this.countHeldExpressions(node, [node.source]);
			return;
		}
		if (node instanceof JoinNode) {
			// left ++ right ++ existence flags (left alone for semi/anti). A flag depends on the
			// condition, which always counts.
			const leftCount = node.left.getAttributes().length;
			const rightCount = node.joinType === 'semi' || node.joinType === 'anti' ? 0 : node.right.getAttributes().length;
			this.demand(node.left, [...demanded].filter(i => i < leftCount));
			this.demand(node.right, [...demanded].filter(i => i >= leftCount && i < leftCount + rightCount).map(i => i - leftCount));
			this.countHeldExpressions(node, [node.left, node.right]);
			return;
		}
		if (node instanceof SetOperationNode && node.op === 'unionAll' && !node.hasSurfacedFlags) {
			this.demand(node.left, demanded);
			this.demand(node.right, demanded);
			return;
		}
		// Write operators carry the target's row through without the result depending on it;
		// what they read, they read in expressions. An insert is not listed: it stores every
		// column of its source.
		if (node instanceof UpdateNode || node instanceof DeleteNode || node instanceof ConstraintCheckNode
			|| node instanceof DmlExecutorNode || node instanceof ReturningNode) {
			const inputs = node.getChildren().filter(isRelationalNode);
			for (const input of inputs) this.demand(input, []);
			this.countHeldExpressions(node, inputs);
			return;
		}
		const inputs = node.getChildren().filter(isRelationalNode);
		for (const input of inputs) this.demandAll(input);
		this.countHeldExpressions(node, inputs);
	}

	private countHeldExpressions(node: PlanNode, inputs: readonly RelationalPlanNode[]): void {
		for (const child of node.getChildren()) {
			if (!isRelationalNode(child)) this.countExpression(child, inputs);
		}
	}
}
```

Wiring in `collectColumnReads`, per table reference:

- take `computeResultColumns(plan).get(ref)`;
- if that is empty or absent but some `ColumnReferenceNode` in the plan names one of the table's attributes, use the positions in `ref.tableSchema.primaryKeyDefinition`;
- collect those referenced ids with a visited set: a plan is a graph with shared nodes, and a chain of `with` queries that each read the previous one twice is otherwise walked 2^depth times (see `collectTableReferences` in `relation-key.ts`; the old visitor had no such set);
- if still empty, leave the entry unset, so `buildColumnSet` answers `'all'` as now.

Keep the `wholeRowOutputs` block that turns a whole table forwarded to the output into `'all'`. `buildColumnSet` must return the names sorted: `change-scope-analyzer.spec.ts` § *Serialization round-trip* compares order, and the walk no longer finds columns in a stable order.

# Decisions

- **A table needed for its rows only** lists its primary key columns. An empty set was rejected: a host that compares the list with the columns a change touched would never fire on an insert or delete. A key-only list is what `select id from T` already reports, so every host handles that shape. A table with an empty primary key stays `'all'`. A table of which the plan references no column at all (`select count(*) from T`) also stays `'all'`, as `docs/change-scope.md` documents and `write-site-analysis.ts` `targetReads` relies on.
- **Write scope narrows too**, through the shared `analyzeReads`; that is also what repairs its `insert ... select *` row above. An insert demands its whole source because it stores every column. Update, delete, constraint check, executor and returning count only the expressions they hold, so the target row passing through them is not a read.
- **Only the column list changes.** Table list, `scope`, `nonDeterministicSources` and `unboundParameters` are computed as before, so a random function in an unused column is still reported.
- **`with` queries (not recursive) and window sources are narrowed**, beyond what the report asked: each passes columns through by position. Distinct, deduplicating set operations, recursive `with`, and any operator not listed keep every column of their inputs.
- **A left join on the other side's whole key, with none of its columns used,** still counts its condition. Left out as optional; document it as an imprecision.
- **Pruning at run time** is not part of this.

An unused expression that would raise an error (say, a failing cast) is no longer counted. The optimizer may already drop such an expression, so whether the error occurs is not part of the contract. Say so in the document.

# TODO

- Add `planner/analysis/result-columns.ts` and wire it into `collectColumnReads`; drop the old visitor's attribute map and correct the comments there that describe it. Check `AnalyzeReadsOptions.wholeRowOutputs`, whose comment explains write scope by the old behaviour.
- Add a sentence to the header of `required-columns.ts` pointing to the new file and saying how the questions differ.
- Tests in `change-scope-analyzer.spec.ts`: one table-driven test of exact column lists for the rows above plus the decisions (rows only, empty primary key, `count(*)`), and one oracle test as described under *Design* over about 20 queries. Include in the oracle: a correlated scalar aggregate, the `union all` and `with` star cases, a window, an outer join, `exists`, `distinct`, `except`, a recursive `with`, order with limit, and having. Keep it to a few seconds; the 74-query script took about 20.
- One write-scope test: `insert into W select * from T where name = 'a'` reads every column of `T`.
- Update `docs/change-scope.md`: `columns` semantics, step 2 of *How the analyzer derives each field*, and *Known imprecisions* (operators that keep every column; the left join; key columns standing for "rows only"). Update the `reads` bullet in `docs/write-scope.md`.
- Run `yarn build`, `yarn lint` and `yarn test`.
