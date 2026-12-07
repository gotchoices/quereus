import type * as AST from '../../parser/ast.js';
import type { TableSchema } from '../../schema/table.js';
import { columnNeverNullOnRead } from '../../vtab/capabilities.js';
import { cloneExpr } from './scope-transform.js';

/**
 * One identifying key column of a capture correlation, with whether its stored
 * rows can hold NULL there. Key membership does not imply NOT NULL (docs/schema.md
 * § Primary-key nullability), and key comparison treats NULL as a value equal to
 * itself — so a capture reader correlating on a key column that can hold NULL must
 * use the NULL-safe equality {@link captureKeyEquality} emits, or a row keyed NULL
 * is silently unaddressable.
 */
export interface KeyColumnInfo {
	readonly name: string;
	/**
	 * True when a read of the column can yield NULL (`!columnNeverNullOnRead`): it is
	 * declared nullable, or declared NOT NULL over stored rows not known to satisfy it.
	 */
	readonly nullable: boolean;
}

/**
 * Look one correlation key column up on its base schema (case-insensitively). An
 * unknown column (defensive — every caller resolves the name off validated
 * schema/advertisement metadata) reads as **nullable**, so a correlation over it
 * falls back to the NULL-safe form: semantically identical for a NOT NULL column,
 * merely less index-friendly. The one gate on {@link captureKeyEquality}'s shape for
 * correlations planned per statement — the decomposition write fan-out, join-view
 * writes and lens enforcement — so they cannot drift apart on it.
 *
 * Reads the verification state as of plan time (`columnNeverNullOnRead`): a column
 * declared NOT NULL whose stored rows are not known to satisfy it can hold a NULL key
 * the plain `=` cannot address. A plan built on that answer is dropped when the
 * column's state changes (`table_modified`). The lens read body is compiled once at
 * deploy and outlives such a change, so it does not call this
 * (`buildKeyEquiJoin` in `schema/lens-compiler.ts`).
 */
export function keyColumnInfo(schema: TableSchema, name: string): KeyColumnInfo {
	const index = schema.columns.findIndex(c => c.name.toLowerCase() === name.toLowerCase());
	return { name, nullable: index < 0 || !columnNeverNullOnRead(schema, index) };
}

/**
 * Per-key-column equality for correlating two spellings of one key value — a
 * capture (`__vmupd_keys`) reader to its target row, and equally a decomposition
 * lens's stitch-key correlations (the get body's `anchor ⋈ member` ON condition
 * and EAV entity subquery in `schema/lens-compiler.ts`, and the write fan-out's
 * anchor EXISTS correlation in `decomposition.ts`), and a lens's commit-time
 * primary-key count (`synthesizeUniqueCountExpr` in `lens-enforcement.ts`, NULL-safe
 * only for a primary key — a `unique` there keeps the NULL-distinct plain `=`):
 *
 * ```
 * left = right                                    -- key column never NULL on read
 * left = right or (left is null and right is null) -- key column can hold NULL
 * ```
 *
 * The nullability gate exists because SQL `=` yields UNKNOWN when either operand
 * is NULL: a key column that can hold NULL needs the NULL-safe disjunction (NULL is
 * a self-equal key value), while one that never does keeps the plain `=`, which
 * stays index-friendly where a disjunction can cost the engine a seek. Sibling
 * implementation: `planner/analysis/key-filter.ts` emits the same per-column
 * shape for a residual key filter's null-key form (as plan nodes rather than AST),
 * alongside a plain-`=` seek form it binds whenever the key tuple has no NULL.
 *
 * Operands are cloned into each emitted position, so a caller may pass the same
 * node it uses elsewhere without sharing AST subtrees.
 *
 * NOTE: the gate reads nullability as read ({@link keyColumnInfo}), which a database
 * run under `pragma default_column_nullability = nullable` makes true of every key
 * column, so every capture correlation takes the disjunction — including the ones a
 * NOT NULL default would have left as a seekable `=`. Constant folding reduces the
 * disjunction to the plain `=` whenever either operand is verified NOT NULL as read when
 * the query is planned (`planner/analysis/scalar-simplify.ts`), so the cost remains only
 * where both operands read nullable — under that pragma, every key column. Correct either
 * way, but if view writes under that pragma ever show up as slow, narrow the gate to the
 * *reachable* nullability (a key column with a NOT NULL check, or one the body's
 * predicate already excludes NULL on).
 */
export function captureKeyEquality(left: AST.Expression, right: AST.Expression, nullable: boolean): AST.Expression {
	const eq: AST.Expression = { type: 'binary', operator: '=', left: cloneExpr(left), right: cloneExpr(right) };
	if (!nullable) return eq;
	const bothNull: AST.Expression = {
		type: 'binary',
		operator: 'AND',
		left: { type: 'unary', operator: 'IS NULL', expr: cloneExpr(left) } as AST.UnaryExpr,
		right: { type: 'unary', operator: 'IS NULL', expr: cloneExpr(right) } as AST.UnaryExpr,
	};
	return { type: 'binary', operator: 'OR', left: eq, right: bothNull };
}
