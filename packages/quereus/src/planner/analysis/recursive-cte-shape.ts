import type * as AST from '../../parser/ast.js';
import { traverseAst } from '../../parser/visitor.js';
import { quereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';

/**
 * Which members of a `with recursive` clause recurse, and which queries of such a member's body
 * start the recursion and which repeat. Read from the syntax tree alone, so the CTE builder, the
 * resolver of a write's target and the write-through scope analysis get one answer. The rules as
 * a user meets them are in docs/sql-select-cte.md § 3.7.2.
 */

type Compound = NonNullable<AST.SelectStmt['compound']>;
type CompoundSelect = AST.SelectStmt & { compound: Compound };
type UnionOperator = Extract<Compound['op'], 'union' | 'unionAll'>;

/**
 * The body of a CTE that recurses, split for `RecursiveCTENode`. The clauses that belong to the
 * whole body and not to one of its queries — `with`, `with schema`, `limit`, `offset` — are on
 * neither part; the builder applies them. An `order by` sorts the starting rows and stays there.
 */
export interface RecursiveCteShape {
	/** The starting queries, as one statement. */
	readonly base: AST.SelectStmt;
	/** The queries that read the CTE's own rows, as one statement. */
	readonly step: AST.QueryExpr;
	/** False when the recursion keeps one copy of equal rows. */
	readonly isUnionAll: boolean;
}

/**
 * True when `cte` recurses: its clause says `recursive`, and a query after the first one of its
 * compound body reads its own unqualified name. In the first query, and in the `with`, `order by`
 * and `limit` of the whole body, that name means an outer table, view or earlier member.
 */
export function isRecursiveCte(recursive: boolean, cte: AST.CommonTableExpr): boolean {
	return recursiveBody(recursive, cte) !== undefined;
}

/**
 * The split body of `cte`, or `undefined` when it does not recurse ({@link isRecursiveCte}).
 * Raises when it recurses in a form that one recursion cannot compute.
 */
export function splitRecursiveCte(recursive: boolean, cte: AST.CommonTableExpr): RecursiveCteShape | undefined {
	const body = recursiveBody(recursive, cte);
	if (!body) return undefined;

	const { compound, withClause: _with, schemaPath: _path, limit: _limit, offset: _offset, ...first } = body;
	const { op } = compound;
	if (op !== 'union' && op !== 'unionAll') rejectNonUnion(cte, compound);
	rejectMembershipFlags(cte, compound);

	const { starting, recursive: step } = splitChain(compound.select, op, cte);
	if (!step) quereusError(`Recursive CTE '${cte.name}' has no recursive query`, StatusCode.INTERNAL);
	return {
		base: starting ? { ...first, compound: { op, select: starting } } : first,
		step,
		isUnionAll: op === 'unionAll',
	};
}

/** The body of `cte` when it recurses. */
function recursiveBody(recursive: boolean, cte: AST.CommonTableExpr): CompoundSelect | undefined {
	const { query } = cte;
	if (!recursive || !isCompound(query)) return undefined;
	const name = cte.name.toLowerCase();
	return !declares(query.withClause, name) && readsCte(query.compound.select, name) ? query : undefined;
}

interface ChainParts {
	readonly starting?: AST.QueryExpr;
	readonly recursive?: AST.QueryExpr;
}

/**
 * Splits `query`, the part of a body to the right of an `op`, into its starting and its recursive
 * queries, each kind joined again by `op`.
 *
 * A chain without parentheses is nested to the right, `a op (b op step)`. A nested link can be
 * taken apart when `op` already decides about duplicates for everything below it: any union
 * below `union`, only `union all` below `union all`. What cannot be taken apart is one query, of
 * the kind its reads make it, and is evaluated as written.
 */
function splitChain(query: AST.QueryExpr, op: UnionOperator, cte: AST.CommonTableExpr): ChainParts {
	const name = cte.name.toLowerCase();
	if (!isBareChain(query) || !(query.compound.op === 'unionAll' || query.compound.op === op)) {
		if (isBareChain(query) && query.compound.op === 'union') rejectMixedUnion(query, cte);
		return readsCte(query, name) ? { recursive: query } : { starting: query };
	}

	const { compound, ...head } = query;
	rejectMembershipFlags(cte, compound);
	const kind = readsCte(head, name) ? 'recursive' : 'starting';
	const rest = splitChain(compound.select, op, cte);
	const sameKind = rest[kind];
	return { ...rest, [kind]: sameKind ? { ...head, compound: { op, select: sameKind } } : head };
}

/** True for a compound without a clause of its own that covers all its queries. */
function isBareChain(query: AST.QueryExpr): query is CompoundSelect {
	return isCompound(query)
		&& !query.withClause && !query.schemaPath && !query.orderBy && !query.limit && !query.offset;
}

function isCompound(query: AST.QueryExpr): query is CompoundSelect {
	return query.type === 'select' && query.compound !== undefined;
}

function rejectNonUnion(cte: AST.CommonTableExpr, compound: Compound): never {
	const op = compound.op.toUpperCase();
	quereusError(
		`Recursive CTE '${cte.name}' reads its own rows to the right of ${op}. A recursion only adds rows, so it must be joined on with UNION or UNION ALL. Without parentheses, ${op} covers every query after it.`,
		StatusCode.ERROR,
		undefined,
		compound.select,
	);
}

/** Refuses `exists left as f` on an operator that joins the recursion: its rows have no such column. */
function rejectMembershipFlags(cte: AST.CommonTableExpr, compound: Compound): void {
	const flag = compound.existence?.[0];
	if (!flag) return;
	quereusError(
		`Recursive CTE '${cte.name}' cannot have the membership column '${flag.name}': 'exists ${flag.branch} as' is not supported on a UNION that joins a recursion.`,
		StatusCode.UNSUPPORTED,
		undefined,
		compound.select,
	);
}

/** Refuses a `union` below a `union all` that covers starting and recursive queries both. */
function rejectMixedUnion(chain: CompoundSelect, cte: AST.CommonTableExpr): void {
	const covered = splitChain(chain, 'union', cte);
	if (!covered.starting || !covered.recursive) return;
	quereusError(
		`Recursive CTE '${cte.name}' has a UNION that covers a starting and a recursive query but not the queries before it. Without parentheses, 'a union all b union step' means 'a union all (b union step)'. Put the starting queries in parentheses, '(a union all b) union step', or use one operator throughout.`,
		StatusCode.ERROR,
		undefined,
		chain,
	);
}

/**
 * True when `root` reads the CTE `name` (lowercase) visible around it: a `from` entry with that
 * name and no schema, at any depth, that no nested `with` hides. Binds names as `buildFrom` and
 * `buildWithClause` do.
 */
function readsCte(root: AST.AstNode, name: string): boolean {
	let found = false;
	traverseAst(root, {
		enterNode: node => {
			if (found) return false;
			if (node.type === 'table') {
				const { table } = node as AST.TableSource;
				found = !table.schema && table.name.toLowerCase() === name;
				return;
			}
			const withClause = withClauseOf(node);
			if (!declares(withClause, name)) return;
			found = readsCteBeforeHidingIt(withClause, name);
			return false;
		},
	});
	return found;
}

/**
 * Whether a clause that declares `name` reads the outer CTE of that name before its own member
 * hides it: in the members before that one, and in that one's body — for a member that recurses
 * only in its first query, since a later one reads the member itself.
 */
function readsCteBeforeHidingIt(withClause: AST.WithClause, name: string): boolean {
	const hiding = withClause.ctes.findIndex(cte => cte.name.toLowerCase() === name);
	const member = withClause.ctes[hiding];
	const recursion = recursiveBody(withClause.recursive, member);
	return withClause.ctes.slice(0, hiding).some(cte => readsCte(cte.query, name))
		|| readsCte(recursion ? { ...recursion, compound: undefined } : member.query, name);
}

function declares(withClause: AST.WithClause | undefined, name: string): withClause is AST.WithClause {
	return withClause !== undefined && withClause.ctes.some(cte => cte.name.toLowerCase() === name);
}

function withClauseOf(node: AST.AstNode): AST.WithClause | undefined {
	switch (node.type) {
		case 'select':
		case 'insert':
		case 'update':
		case 'delete':
			return (node as AST.SelectStmt | AST.InsertStmt | AST.UpdateStmt | AST.DeleteStmt).withClause;
		default:
			return undefined;
	}
}
