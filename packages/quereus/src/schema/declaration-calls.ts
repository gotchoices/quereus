import type * as AST from '../parser/ast.js';
import { traverseAst } from '../parser/visitor.js';
import { FunctionFlags } from '../common/constants.js';
import { isAggregateFunctionSchema, isTableValuedFunctionSchema, type FunctionSchema } from './function.js';
import { resolveWindowFunction } from './window-function.js';

/** The registry lookup the gates resolve against — `SchemaManager.findFunction`. */
export type FindFunction = (name: string, nArg: number) => FunctionSchema | undefined;

/** A call in a declaration body that the write-time build is certain to refuse. */
export interface UnbuildableCall {
	node: AST.FunctionExpr | AST.FunctionSource;
	/** Worded as the builder words the same refusal, so both surfaces read alike. */
	reason: string;
}

/**
 * True for a node that opens its own query scope — a subquery or a nested DML
 * statement. Column references and aggregate calls beneath one belong to that
 * query, not to the row the enclosing schema expression is evaluated against.
 */
export function isQueryBoundary(node: AST.AstNode): boolean {
	return node.type === 'select' || node.type === 'subquery' || node.type === 'exists'
		|| node.type === 'insert' || node.type === 'update' || node.type === 'delete';
}

/** A statement that writes rows — the three node kinds {@link isQueryBoundary} also names. */
export type NestedWriteStmt = AST.InsertStmt | AST.UpdateStmt | AST.DeleteStmt;

/**
 * The first `insert` / `update` / `delete` anywhere under `expr` — a scalar or `in` /
 * `exists` subquery, a subquery's `from` source, a data-modifying CTE, a function
 * argument — or `undefined` for a body that writes nothing. A write through a view
 * is the same node kind naming the view.
 *
 * Walks the syntax tree because a column body's own column references have no scope at
 * declaration time; {@link traverseAst} reaches every expression-bearing field, so a
 * nesting position added later is covered here without change.
 */
export function findNestedWrite(expr: AST.AstNode): NestedWriteStmt | undefined {
	let found: NestedWriteStmt | undefined;
	traverseAst(expr, {
		enterNode: (node: AST.AstNode) => {
			if (found) return false;
			if (node.type === 'insert' || node.type === 'update' || node.type === 'delete') {
				found = node as NestedWriteStmt;
				return false;
			}
		},
	});
	return found;
}

/**
 * The registry entry a plain function call binds to — exact argument count first,
 * then a variadic (`-1`) registration. Mirrors `resolveFunctionSchema` in
 * `planner/building/schema-resolution.ts`, which the write-time build uses.
 */
export function resolveCallSchema(findFunction: FindFunction, name: string, argCount: number): FunctionSchema | undefined {
	return findFunction(name, argCount) ?? findFunction(name, -1);
}

/**
 * Whether `name/argCount` resolves ({@link resolveCallSchema}: exact argument count,
 * then a variadic registration) to a function carrying
 * `FunctionFlags.DETERMINISTIC` — `true` or `false` — or `undefined` when nothing
 * resolves.
 *
 * The one place the flag is read off a resolved call. Callers differ on what an
 * unresolved name means: a declaration-time gate skips it (the build refuses the
 * unknown name elsewhere), while a fact drawn for the optimizer treats it as
 * non-deterministic — nothing vouches for it. Keeping that choice at each call
 * site rather than here is deliberate.
 */
export function registeredCallIsDeterministic(findFunction: FindFunction, name: string, argCount: number): boolean | undefined {
	const schema = resolveCallSchema(findFunction, name, argCount);
	if (!schema) return undefined;
	return (schema.flags & FunctionFlags.DETERMINISTIC) !== 0;
}

/** Just enough of `SchemaManager` for a probe to resolve a call against the registry. */
export interface FunctionRegistry {
	findFunction(name: string, nArg: number): FunctionSchema | undefined;
}

/**
 * The determinism test for a gate that only ever *declines* work — constant
 * folding, the materialized-view rewrite, the lens prover's deploy-time
 * evaluation: a call counts as deterministic unless a registration says
 * otherwise, so an unknown name (which the build refuses elsewhere, so the call
 * can never run) does not make the gate decline. Matches
 * `SchemaManager.findNonDeterministicCall`, which offends only on a resolved
 * `deterministic: false`.
 *
 * Contrast `deterministicCallProbe` (`planner/analysis/check-extraction.ts`),
 * which *draws a fact* and so counts an unknown name as non-deterministic —
 * nothing vouches for it.
 */
export function permissiveDeterminismProbe(registry: FunctionRegistry): (name: string, argCount: number) => boolean {
	return (name, argCount) => registeredCallIsDeterministic((n, nArg) => registry.findFunction(n, nArg), name, argCount) !== false;
}

/**
 * The first call under a CHECK / GENERATED body that the write-time build would
 * refuse no matter what row is written:
 *
 * - a plain call the registry cannot resolve by name and argument count;
 * - a window call naming no registered window function (window calls resolve
 *   against their own registry, so their inner call is not looked up as a plain one);
 * - an aggregate call outside every subquery — the body is evaluated per row, so
 *   the build refuses it there, while `(select count(*) from …)` is legitimate;
 * - a subquery's `from f(…)` naming no registered table-valued function
 *   (`buildTableFunctionCall` resolves it the same way and refuses a scalar one).
 *
 * Purely a resolution check — it walks the AST because the body's own column
 * references have no scope yet, and it never inspects table references, so a
 * subquery naming a table created later is still accepted.
 */
export function findUnbuildableCall(expr: AST.AstNode, findFunction: FindFunction): UnbuildableCall | undefined {
	let found: UnbuildableCall | undefined;
	let subqueryDepth = 0;
	const windowCalls = new Set<AST.FunctionExpr>();
	traverseAst(expr, {
		enterNode: (node: AST.AstNode) => {
			if (found) return false;
			if (node.type === 'windowFunction') {
				const call = (node as AST.WindowFunctionExpr).function;
				windowCalls.add(call);
				if (!resolveWindowFunction(call.name)) {
					found = { node: call, reason: `Unknown window function: ${call.name}` };
					return false;
				}
			} else if (node.type === 'function' && !windowCalls.has(node as AST.FunctionExpr)) {
				found = checkPlainCall(node as AST.FunctionExpr, findFunction, subqueryDepth === 0);
				if (found) return false;
			} else if (node.type === 'functionSource') {
				found = checkTableFunctionSource(node as AST.FunctionSource, findFunction);
				if (found) return false;
			}
			if (isQueryBoundary(node)) subqueryDepth += 1;
		},
		exitNode: (node: AST.AstNode) => {
			if (isQueryBoundary(node)) subqueryDepth -= 1;
		},
	});
	return found;
}

function checkPlainCall(call: AST.FunctionExpr, findFunction: FindFunction, atRowLevel: boolean): UnbuildableCall | undefined {
	const schema = resolveCallSchema(findFunction, call.name, call.args.length);
	if (!schema) {
		return { node: call, reason: `Function not found: ${call.name}/${call.args.length}` };
	}
	if (atRowLevel && isAggregateFunctionSchema(schema)) {
		return { node: call, reason: `Aggregate function ${call.name} not allowed in this context` };
	}
	return undefined;
}

function checkTableFunctionSource(source: AST.FunctionSource, findFunction: FindFunction): UnbuildableCall | undefined {
	const name = source.name.name;
	const argCount = source.args.length;
	const schema = resolveCallSchema(findFunction, name, argCount);
	if (!schema) {
		return { node: source, reason: `Function not found: ${name}/${argCount}` };
	}
	if (!isTableValuedFunctionSchema(schema)) {
		return { node: source, reason: `Function ${name}/${argCount} is not a table-valued function` };
	}
	return undefined;
}
