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

/**
 * The complement of {@link captureKeyEquality} for two spellings of one key value — "these
 * two are DISTINCT", with NULL treated as an ordinary self-equal value, so the pair of
 * predicates partitions every row:
 *
 * ```
 * left <> right                                   -- key column never NULL on read
 * (left is not null and right is not null and left <> right)
 *   or (left is null and right is not null)
 *   or (left is not null and right is null)       -- key column can hold NULL
 * ```
 *
 * The three-term disjunction is written out rather than negating the equality because
 * neither shorter spelling exists here:
 *  - `not (left = right or (left is null and right is null))` yields UNKNOWN — and so
 *    **drops** the row — when exactly one side is NULL, which is precisely the case that
 *    must land in the distinct partition;
 *  - the parser accepts only `IS [NOT] NULL/TRUE/FALSE`, not a general `a IS b`
 *    (`isPredicate` in `parser/parser.ts` backtracks on anything else), so there is no
 *    `a is not b` to emit.
 *
 * Same nullability gate as the sibling, for the same reason: a column never NULL on read
 * keeps the plain `<>`, and constant folding (`planner/analysis/scalar-simplify.ts`)
 * reduces the disjunction to it whenever either operand is verified NOT NULL as the query
 * is planned. A caller comparing a **computed** key (a re-derived surrogate, which is NULL
 * when its formula resolves nothing) passes `true`: that NULL is a real outcome, not a
 * storage property a column declaration can rule out.
 *
 * Operands are cloned into each emitted position, so a caller may pass the same node it
 * uses elsewhere without sharing AST subtrees.
 */
export function captureKeyDistinct(left: AST.Expression, right: AST.Expression, nullable: boolean): AST.Expression {
	const ne = (): AST.Expression => ({ type: 'binary', operator: '<>', left: cloneExpr(left), right: cloneExpr(right) });
	if (!nullable) return ne();
	const isNull = (operand: AST.Expression): AST.Expression =>
		({ type: 'unary', operator: 'IS NULL', expr: cloneExpr(operand) } as AST.UnaryExpr);
	const isNotNull = (operand: AST.Expression): AST.Expression =>
		({ type: 'unary', operator: 'IS NOT NULL', expr: cloneExpr(operand) } as AST.UnaryExpr);
	const and = (l: AST.Expression, r: AST.Expression): AST.Expression => ({ type: 'binary', operator: 'AND', left: l, right: r });
	const or = (l: AST.Expression, r: AST.Expression): AST.Expression => ({ type: 'binary', operator: 'OR', left: l, right: r });
	return or(
		or(and(and(isNotNull(left), isNotNull(right)), ne()), and(isNull(left), isNotNull(right))),
		and(isNotNull(left), isNull(right)),
	);
}
