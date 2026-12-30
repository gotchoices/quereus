/**
 * Extract FDs, equivalence classes, constant bindings, and column-domain bounds
 * from declared CHECK constraints. The recognized AST shapes are syntactic and
 * decompose across `AND` conjunctions; disjunctions, NOT, subqueries, and any
 * call to a function the supplied `isDeterministic` predicate rejects are
 * conservatively skipped.
 *
 * See ticket `1-optimizer-check-derived-fds-and-domains` for the recognized
 * shape table; consumers wire the result into a TableReferenceNode's physical
 * properties via `fd-utils` helpers.
 */

import type { ConstantBinding, DomainConstraint, FunctionalDependency, GuardClause, GuardPredicate } from '../nodes/plan-node.js';
import type { RowConstraintSchema, TableSchema } from '../../schema/table.js';
import { RowOpFlag } from '../../schema/table.js';
import type { SchemaManager } from '../../schema/manager.js';
import { registeredCallIsDeterministic } from '../../schema/declaration-calls.js';
import type * as AST from '../../parser/ast.js';
import type { SqlValue } from '../../common/types.js';
import { columnIndexFromExpr, literalValue, collectColumnNames, flattenDisjunction, flipComparison, walkAstNodes } from './predicate-shape.js';
import { isValueDiscriminatingAstComparison, type DeclaredColumnInfo } from './comparison-collation.js';
import { clauseForcesColumnNonNull } from './partial-unique-extraction.js';
import { semanticOrderingsAgree } from '../../util/comparison.js';
import { inferLogicalTypeFromValue } from '../../common/type-inference.js';
import { INTEGER_TYPE, numericPromotionClass } from '../../types/builtin-types.js';
import { crossTypeCoercion } from '../../types/comparison-coercion.js';
import { comparandConverter } from '../../types/cast-semantics.js';
import type { LogicalType } from '../../types/logical-type.js';
import { columnNeverNullOnRead } from '../../vtab/capabilities.js';

/** What the extraction has to know of a column. Build it with {@link checkColumnInfo}. */
export interface CheckColumnInfo extends DeclaredColumnInfo {
	/**
	 * No stored row holds NULL in the column. Required, so that raw table columns, whose
	 * `notNull` may be unverified, are not accepted in its place.
	 */
	readonly neverNull: boolean;
}

export function checkColumnInfo(table: Pick<TableSchema, 'columns' | 'derivation'>): CheckColumnInfo[] {
	return table.columns.map((column, index) => ({
		collation: column.collation,
		logicalType: column.logicalType,
		neverNull: columnNeverNullOnRead(table, index),
	}));
}

export interface CheckExtraction {
	readonly fds: ReadonlyArray<FunctionalDependency>;
	readonly equivPairs: ReadonlyArray<readonly [number, number]>;
	readonly constantBindings: ReadonlyArray<ConstantBinding>;
	readonly domainConstraints: ReadonlyArray<DomainConstraint>;
}

/**
 * Cached schema-keyed view, replaced when the schema manager swaps the schema
 * instance (ALTER TABLE), since the cache is keyed by reference.
 *
 * NOTE: a function re-registered with a different determinism flag after an entry
 * is cached is not seen here — see backlog
 * bug-function-reregistration-leaves-stale-optimizer-facts.
 */
const cache = new WeakMap<TableSchema, CheckExtraction>();

/**
 * The determinism test for drawing a fact from a schema expression: true only for
 * a call that resolves to a registered function flagged DETERMINISTIC. An unknown
 * function answers false — nothing vouches for it, and no fact is the safe answer.
 *
 * With no schema manager (a test constructing a plan node in isolation) every call
 * answers false, so such an expression yields no fact at all.
 */
export function deterministicCallProbe(schemaManager: SchemaManager | undefined): (fnName: string, argc: number) => boolean {
	if (!schemaManager) return () => false;
	const findFunction = (name: string, nArg: number) => schemaManager.findFunction(name, nArg);
	return (fnName, argc) => registeredCallIsDeterministic(findFunction, fnName, argc) === true;
}

/**
 * Whether the planner may treat `check` as true of every stored row — the test
 * behind {@link getTrustedCheckExtraction} and the `verified` column of
 * `check_constraint_info`. Two legs:
 *
 * 1. The CHECK is verified (`check.unverified` absent, docs/module-capabilities.md
 *    § Constraint verification state).
 * 2. It calls no function `isDeterministic` rejects. Each stored row satisfied the
 *    CHECK with the value such a call returned when that row was written, so two
 *    stored rows can disagree with any fact drawn from it — it is enforced on every
 *    write but is no fact about the rows already there. `create table` refuses such
 *    a call only while `nondeterministic_schema` is off, and ALTER TABLE ADD
 *    CONSTRAINT, an added column's inline CHECK and CREATE ASSERTION never check
 *    determinism, so the gate has to live here rather than at admission.
 *
 * Subqueries are deliberately not a leg: a CHECK reading one is already never a
 * source of facts ({@link containsNonDeterministicCall}), and failing it here would
 * report `verified = 0` for every such CHECK. Whether the CHECK's shape yields any
 * fact is a separate question again ({@link extractCheckConstraints}).
 */
export function checkTrusted(
	check: RowConstraintSchema,
	isDeterministic: (fnName: string, argc: number) => boolean,
): boolean {
	if (check.unverified === true) return false;
	return !check.expr || !callsRejectedFunction(check.expr, isDeterministic);
}

/**
 * The CHECK-derived facts of `tableSchema`, drawn from its trusted CHECKs only
 * ({@link checkTrusted}): a CHECK whose stored rows are not known to satisfy it, or
 * which calls a function not registered deterministic, contributes nothing. Every
 * consumer that treats the extraction as a fact about the stored rows
 * (physical-property lift, lens-prover domain enumeration) reads it here. The cache
 * stays sound across state changes because every change registers a new table record.
 *
 * `schemaManager` supplies the determinism lookup — pass the manager that owns
 * `tableSchema`. Where none is reachable the answer is the conservative floor (no
 * facts) and is deliberately NOT cached, so a later caller that does have one is
 * not handed it.
 */
export function getTrustedCheckExtraction(tableSchema: TableSchema, schemaManager: SchemaManager | undefined): CheckExtraction {
	const cached = cache.get(tableSchema);
	if (cached) return cached;

	const isDeterministic = deterministicCallProbe(schemaManager);
	const extraction = extractCheckConstraints(
		tableSchema.checkConstraints.filter(check => checkTrusted(check, isDeterministic)),
		tableSchema.columnIndexMap,
		isDeterministic,
		checkColumnInfo(tableSchema),
		new Set((tableSchema.mutationContext ?? []).map(variable => variable.name.toLowerCase())),
	);
	if (schemaManager) cache.set(tableSchema, extraction);
	return extraction;
}

/**
 * Walk each CHECK constraint and emit FD/EC/binding/domain contributions.
 * `columnIndexMap` is the table's name → index map (lowercase keys).
 * `isDeterministic` returns true when the named function with `argc` arguments
 * is registered as deterministic; a check invoking any function it rejects is
 * skipped wholesale, as is one reading a subquery.
 *
 * `columns` carries what two gates read of each column, indexed by column position:
 *
 *  - Value discrimination (declared collation + logical type). A value-level fact
 *    (FD / EC / binding / domain) is minted only when the enforcement comparison it
 *    derives from is value-discriminating ({@link isValueDiscriminatingAstComparison}) —
 *    non-BINARY collations over textual operands pass value-different rows, so their
 *    facts would over-claim.
 *  - NULL ({@link equalityClaim}). A CHECK refuses a row only when it is false, so a row
 *    for which an equality is NULL is stored without satisfying it. An equality fact is
 *    minted only when that cannot happen. A domain needs no such gate: it bounds the
 *    values that are not NULL ({@link DomainConstraint}).
 *
 * `contextVariables` holds the lower-cased names of the table's declared
 * mutation-context variables ({@link containsContextVariableRef}). Omit it where no
 * context exists, as for a hoisted assertion.
 */
export function extractCheckConstraints(
	checks: ReadonlyArray<RowConstraintSchema>,
	columnIndexMap: ReadonlyMap<string, number>,
	isDeterministic: (fnName: string, argc: number) => boolean,
	columns: ReadonlyArray<CheckColumnInfo>,
	contextVariables: ReadonlySet<string> = new Set(),
): CheckExtraction {
	const fds: FunctionalDependency[] = [];
	const equivPairs: Array<readonly [number, number]> = [];
	const constantBindings: ConstantBinding[] = [];
	const domainConstraints: DomainConstraint[] = [];

	for (const check of checks) {
		if (!check.expr) continue;
		if (!isRowInvariantCheck(check)) continue;
		// NOTE: whole-expression gate, so a mixed check loses facts a conjunct of it
		// could still support — `check (a > 0 and b = f())` drops the `a > 0` range
		// along with `b = f()`. Narrowing it to the conjunct walk below would recover
		// those; worth doing if a real schema is seen paying for it.
		if (containsNonDeterministicCall(check.expr, isDeterministic)) continue;
		walkConjunction(check.expr, columnIndexMap, columns, contextVariables, fds, equivPairs, constantBindings, domainConstraints);
	}

	return { fds, equivPairs, constantBindings, domainConstraints };
}

/**
 * Row-invariant gate: a CHECK only contributes value facts when every stored
 * row image is guaranteed to satisfy it — i.e. it is enforced on every path a
 * row can enter the table. Two check-level legs, both required (they describe
 * when the whole check runs):
 *
 * 1. The operation mask covers both INSERT and UPDATE. Enforcement filters by
 *    `shouldCheckConstraint(constraint, operation)` (constraint-builder.ts),
 *    so e.g. a `check on insert (...)` never runs on UPDATE and an UPDATE can
 *    legally store a violating row. DELETE membership is irrelevant — a
 *    delete adds no row image. Pre-existing rows are covered by the one
 *    existing-row CHECK scan every installing path shares
 *    (`validateChecksOverExistingRows`, schema/constraint-builder.ts — ADD
 *    CONSTRAINT, ADD COLUMN, maintained tables), or by the CHECK's own
 *    verification state where nothing scanned them. That scan applies the
 *    mask, per-conjunct `old.` and `new.`-reading screens of THIS gate, so nothing
 *    is lifted here that it did not validate; change one, change the other. The
 *    context-variable leg below narrows only the lift.
 *
 * 2. Not deferred. A deferred check is enforced at commit, so
 *    same-transaction reads can observe violating rows. No SQL today can set
 *    these flags on a stored table CHECK (the parser rejects DEFERRABLE on
 *    CHECK constraints); this leg is defensive against hand-built or future
 *    schemas.
 *
 * The third leg — no `old.<col>` row-image reference — is screened
 * per-AND-conjunct inside {@link walkConjunction} rather than here:
 * `old.a = b` is a transition constraint over the previous row image, not a
 * predicate on stored rows — and OLD is registered nullable / NULL on the
 * INSERT path, so even a default-mask `check (old.a = b)` admits rows
 * violating the same-row reading. But under SQL ternary logic `C1 AND C2` is
 * FALSE whenever C2 is FALSE regardless of C1, so each `old.`-free conjunct
 * independently holds over stored rows and may extract normally even when a
 * sibling conjunct references OLD. The per-conjunct argument does NOT extend
 * through OR — an `old.` ref anywhere inside a non-AND conjunct (e.g. one
 * disjunct of an implication form) kills that whole conjunct.
 * `new.<col>` stays allowed: NEW is the stored row image, so NEW-qualified
 * references are same-row (see `columnIndexFromExpr`, whose bare-name
 * resolution deliberately tolerates the qualifier).
 *
 * The fourth leg — no read of a declared mutation-context variable — is screened
 * per-AND-conjunct the same way, for the same ternary-logic reason
 * ({@link containsContextVariableRef}). Such a conjunct constrains a per-statement
 * value, so it is no fact about the stored row, whether or not a column shares the
 * variable's name: `check (who > 0)` over a same-named column says nothing about
 * that column, and `check (a = b + who)` does not make `b` determine `a`.
 *
 * Exported for the ALTER-side existing-row CHECK scan
 * (`validateRowInvariantChecksOverExistingRows` in `schema/constraint-builder.ts`),
 * which validates a CHECK iff THIS says it is a row invariant — a partial-mask check (`on insert`, `on update`) lets a row be
 * legally stored in violation of it, so existing rows owe it nothing and the
 * optimizer lifts nothing from it.
 */
export function isRowInvariantCheck(check: RowConstraintSchema): boolean {
	const requiredOps = RowOpFlag.INSERT | RowOpFlag.UPDATE;
	if ((check.operations & requiredOps) !== requiredOps) return false;
	return !(check.deferrable || check.initiallyDeferred);
}

/**
 * True when any node in `expr`'s subtree is a column reference qualified with
 * the `old` row-image marker (`old.a` parses as
 * `ColumnExpr { name: 'a', table: 'old' }`). `walkAstNodes` discovers children
 * reflectively, so guard disjuncts, compound operands, between bounds, and
 * in-lists are all covered — so an `old.` ref inside any non-AND structure
 * (OR disjunct, BETWEEN bound, IN list, compound operand) screens out the
 * entire conjunct it appears in. Conservative edge: a table literally named
 * `old` using self-qualified `old.col` refs also matches, though enforcement folds
 * those to the row the operation judges rather than the OLD image. Skipping the
 * conjunct stays sound, since that only forgoes its facts.
 *
 * NOTE: the existing-row scan skips that conjunct too, three-part `main."old".col`
 * included, so ALTER accepts a violating row on a table named `old`; no fact is lifted, so
 * the row stays visible. If that table name matters, test `schema === undefined` here.
 *
 * Exported for the existing-row CHECK scan (`storedRowPredicate` in
 * `schema/constraint-builder.ts`), which screens conjuncts with THIS predicate so
 * the set it validates can never be narrower than the set lifted here.
 */
export function containsOldRowImageRef(expr: AST.Expression): boolean {
	for (const node of walkAstNodes(expr)) {
		if (node.type === 'column' && (node as AST.ColumnExpr).table?.toLowerCase() === 'old') {
			return true;
		}
	}
	return false;
}

/**
 * True when any node in `expr`'s subtree is named like a declared mutation-context
 * variable and is spelled in a way no fact may be drawn from ({@link readsContextVariable}).
 * Like {@link containsOldRowImageRef} this is depth-blind: a bare name inside a subquery
 * may really bind to the subquery's own source, in which case a conjunct is skipped
 * needlessly. That is sound, since skipping a conjunct only forgoes its facts.
 */
function containsContextVariableRef(expr: AST.Expression, contextVariables: ReadonlySet<string>): boolean {
	for (const node of walkAstNodes(expr)) {
		if (readsContextVariable(node, contextVariables)) return true;
	}
	return false;
}

/**
 * `new.<name>` is the one spelling a fact is drawn from when a variable has that name.
 * Enforcement reads a same-named column through a self-qualified `<table>.<name>` too
 * (`stripSelfQualifierInSchemaExpression`), but that spelling is still screened.
 * `context.<name>` with an undeclared name fails the set lookup, so a table literally
 * named `context` keeps the facts of its self-qualified columns.
 *
 * NOTE: accepted tradeoff — rows stored while <table>.<name> read the variable were never validated against the column, so no fact is lifted from this spelling even though enforcement now reads the column; revisit if a re-validation of stored rows ever exists.
 */
function readsContextVariable(node: AST.AstNode, contextVariables: ReadonlySet<string>): boolean {
	if (node.type === 'identifier') {
		const ref = node as AST.IdentifierExpr;
		return !ref.schema && contextVariables.has(ref.name.toLowerCase());
	}
	if (node.type !== 'column') return false;
	const ref = node as AST.ColumnExpr;
	// The walk also yields the result columns of an `in (select …)`, which share this
	// node type but carry `expr` rather than a name; their `expr` is walked on its own.
	if (typeof ref.name !== 'string' || !contextVariables.has(ref.name.toLowerCase())) return false;
	// A schema-qualified `main.new.a` is a three-part table reference, not the row image.
	return ref.schema !== undefined || ref.table?.toLowerCase() !== 'new';
}

function walkConjunction(
	expr: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	contextVariables: ReadonlySet<string>,
	fds: FunctionalDependency[],
	equivPairs: Array<readonly [number, number]>,
	constantBindings: ConstantBinding[],
	domainConstraints: DomainConstraint[],
): void {
	const stack: AST.Expression[] = [expr];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (cur.type === 'binary' && (cur as AST.BinaryExpr).operator === 'AND') {
			const b = cur as AST.BinaryExpr;
			stack.push(b.left, b.right);
			continue;
		}
		// Per-conjunct `old.`-screen: a conjunct referencing the OLD row image is
		// a transition constraint, not a stored-row invariant — skip it while
		// letting sibling conjuncts extract (see isRowInvariantCheck doc).
		if (containsOldRowImageRef(cur)) continue;
		// Per-conjunct context screen: same shape, same reasoning (see isRowInvariantCheck doc).
		if (containsContextVariableRef(cur, contextVariables)) continue;
		recognize(cur, columnIndexMap, columns, fds, equivPairs, constantBindings, domainConstraints);
	}
}

function recognize(
	expr: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	fds: FunctionalDependency[],
	equivPairs: Array<readonly [number, number]>,
	constantBindings: ConstantBinding[],
	domainConstraints: DomainConstraint[],
): void {
	if (expr.type === 'binary') {
		const b = expr as AST.BinaryExpr;
		switch (b.operator) {
			case '=':
			case '==': {
				handleEquality(b.left, b.right, columnIndexMap, columns, fds, equivPairs, constantBindings);
				return;
			}
			case '<':
			case '<=':
			case '>':
			case '>=': {
				handleInequality(b, columnIndexMap, columns, domainConstraints);
				return;
			}
			case 'OR': {
				handleImplication(b, columnIndexMap, columns, fds);
				return;
			}
			default:
				return;
		}
	}
	if (expr.type === 'between') {
		const bt = expr as AST.BetweenExpr;
		if (bt.not) return;
		const colIdx = columnIndexFromExpr(bt.expr, columnIndexMap);
		if (colIdx === undefined) return;
		const lo = comparedLiteral(bt.lower, colIdx, columns);
		const hi = comparedLiteral(bt.upper, colIdx, columns);
		if (lo === undefined || hi === undefined) return;
		// Per-bound gate, mirroring emitBetween's per-bound collation resolution.
		if (!isValueDiscriminatingAstComparison(bt.expr, bt.lower, columnIndexMap, columns)
			|| !isValueDiscriminatingAstComparison(bt.expr, bt.upper, columnIndexMap, columns)) return;
		domainConstraints.push({
			kind: 'range',
			column: colIdx,
			min: lo,
			max: hi,
			minInclusive: true,
			maxInclusive: true,
		});
		return;
	}
	if (expr.type === 'in') {
		const inExpr = expr as AST.InExpr;
		if (!inExpr.values || inExpr.subquery) return;
		const colIdx = columnIndexFromExpr(inExpr.expr, columnIndexMap);
		if (colIdx === undefined) return;
		const values: SqlValue[] = [];
		for (const v of inExpr.values) {
			const lit = comparedLiteral(v, colIdx, columns);
			if (lit === undefined) return;
			// Per-value gate (conservative: emitIn resolves the condition operand's
			// collation, but textuality of each listed value participates in the
			// non-textual escape).
			if (!isValueDiscriminatingAstComparison(inExpr.expr, v, columnIndexMap, columns)) return;
			values.push(lit);
		}
		if (values.length === 0) return;
		domainConstraints.push({ kind: 'enum', column: colIdx, values });
		return;
	}
}

/**
 * The value that a comparison of a `columnType` column with the literal `value` compares the
 * stored value with: `value` after the conversion enforcement and queries apply to it.
 * `undefined` when the comparison says nothing about the stored value itself:
 *
 *  - the column is the side that converts (`text_col <= 5` compares the number its text names);
 *  - `value` is NULL or converts to NULL (`n >= ''`). The comparison is then unknown for every
 *    row, and a CHECK admits unknown.
 *
 * An IN list converts as a group (`comparisonGroupCoercions`). Asking about each of its values
 * alone gives the same value or `undefined`, never another value.
 */
export function comparedValue(value: SqlValue, columnType: LogicalType): SqlValue | undefined {
	const coercion = crossTypeCoercion(columnType, inferLogicalTypeFromValue(value));
	if (coercion?.side === 'left') return undefined;
	const compared = coercion ? comparandConverter(coercion.target)(value) : value;
	return compared === null ? undefined : compared;
}

/** {@link comparedValue} of a literal AST operand against column `column`; `undefined` also for a non-literal. */
function comparedLiteral(
	expr: AST.Expression,
	column: number,
	columns: ReadonlyArray<DeclaredColumnInfo>,
): SqlValue | undefined {
	const literal = literalValue(expr);
	const columnType = columns[column]?.logicalType;
	if (literal === undefined || columnType === undefined) return undefined;
	return comparedValue(literal, columnType);
}

/**
 * Whether comparing columns `a` and `b` converts one of them. If so, `check (a = b)` accepts
 * two different stored values (5 and `'05'`), so the pair holds no common value and neither
 * column determines the other.
 */
function columnPairConverts(
	a: number,
	b: number,
	columns: ReadonlyArray<DeclaredColumnInfo>,
): boolean {
	return typesConvert(columns[a]?.logicalType, columns[b]?.logicalType);
}

/** Whether a comparison of these types converts one side. An unknown type counts as converting. */
function typesConvert(left: LogicalType | undefined, right: LogicalType | undefined): boolean {
	return left === undefined || right === undefined || crossTypeCoercion(left, right) !== null;
}

/**
 * Semantic-ordering gate for a **cross-column** CHECK-derived fact (invariant
 * OPT-051): a mixed pair such as `d timespan` / `s text` shares no notion of
 * "same value" — `check (d = s)` accepts a row holding 'PT1H' and 'PT60M', so
 * mirror FDs, an equivalence pair, or a one-way determination between them are
 * all false. Admits only "neither side semantic" or "both the SAME semantic
 * type". An absent `logicalType` counts as non-semantic. Reasoning:
 * `docs/optimizer-fd.md` § "Semantic-ordering gate on cross-column facts".
 *
 * Deliberately local rather than shared with the three plan-node call sites of
 * {@link semanticOrderingsAgree} — those work on `ScalarPlanNode`, this one on
 * declared column metadata, the same split the collation gate carries
 * (`isValueDiscriminatingEquality` / `isValueDiscriminatingAstComparison`).
 */
function columnPairSemanticsAgree(
	a: number,
	b: number,
	columns: ReadonlyArray<DeclaredColumnInfo>,
): boolean {
	return semanticOrderingsAgree(columns[a]?.logicalType, columns[b]?.logicalType);
}

/**
 * What an equality between columns, literals and expressions says about every row it was
 * enforced on. Each kind is a value claim, so every FD built from one is
 * `kind: 'determination'`: a CHECK constrains values, never row counts.
 */
type EqualityClaim =
	/** The two columns hold the same value. */
	| { readonly kind: 'same'; readonly left: number; readonly right: number }
	/** The column compares equal to `value` under its own comparison. */
	| { readonly kind: 'pinned'; readonly column: number; readonly value: SqlValue }
	/** The value of column `by` determines the value of `column`. */
	| { readonly kind: 'determined'; readonly by: number; readonly column: number };

/**
 * The claim of `check (left = right)`, or `undefined` when the check supports none. The
 * operands must compare by value, and the comparison must never be NULL for a stored row.
 */
function equalityClaim(
	left: AST.Expression,
	right: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
): EqualityClaim | undefined {
	if (!isValueDiscriminatingAstComparison(left, right, columnIndexMap, columns)) return undefined;

	const lIdx = columnIndexFromExpr(left, columnIndexMap);
	const rIdx = columnIndexFromExpr(right, columnIndexMap);
	if (lIdx !== undefined && rIdx !== undefined) return columnPairClaim(lIdx, rIdx, columns);
	if (lIdx !== undefined) return columnOperandClaim(lIdx, right, columnIndexMap, columns);
	if (rIdx !== undefined) return columnOperandClaim(rIdx, left, columnIndexMap, columns);
	return undefined;
}

function columnPairClaim(
	left: number,
	right: number,
	columns: ReadonlyArray<CheckColumnInfo>,
): EqualityClaim | undefined {
	if (left === right || !columns[left]?.neverNull || !columns[right]?.neverNull) return undefined;
	if (columnPairConverts(left, right, columns)) return undefined;
	// Cross-column fact — gated on semantic ordering (OPT-051). A mixed pair would pin the
	// text column to a spelling no row stores once a binding is closed over the class.
	if (!columnPairSemanticsAgree(left, right, columns)) return undefined;
	return { kind: 'same', left, right };
}

/** {@link equalityClaim} of `column = operand`, where `operand` is not a bare column. */
function columnOperandClaim(
	column: number,
	operand: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
): EqualityClaim | undefined {
	if (!columns[column]?.neverNull) return undefined;
	const value = comparedLiteral(operand, column, columns);
	// Deliberately not gated on semantic ordering: a pin claims only that the column
	// compares equal to the literal under its own comparison (OPT-051).
	if (value !== undefined) return { kind: 'pinned', column, value };

	const read = collectColumnNames(operand, columnIndexMap);
	if (read.size !== 1) return undefined;
	const [by] = read;
	if (by === column || !columnPairSemanticsAgree(by, column, columns)) return undefined;
	// A conversion of the column lets one operand value accept several stored ones:
	// `check (t = a + 1)` stores both '6' and '6.0' in a text `t` for `a = 5`.
	const operandType = neverNullType(operand, columnIndexMap, columns);
	if (operandType === undefined || typesConvert(columns[column].logicalType, operandType)) return undefined;
	return { kind: 'determined', by, column };
}

/** Arithmetic that is never NULL over two integers. `/` and `%` are NULL for a zero divisor. */
const NULL_FREE_INTEGER_OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*']);

/**
 * The type of the value `expr` gives for a stored row, when that value can never be NULL.
 * `undefined` when it can be, or when `expr` is not one of the shapes read here: a column
 * that is never NULL, a literal, integer `+ - *`, a CASE with an ELSE, and COLLATE around
 * any of them. Arithmetic on REAL is not among them, since a result that is not finite is
 * NULL (`BinaryOpNode.generateType` announces the same).
 */
function neverNullType(
	expr: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
): LogicalType | undefined {
	const typeOf = (operand: AST.Expression) => neverNullType(operand, columnIndexMap, columns);
	const column = columnIndexFromExpr(expr, columnIndexMap);
	if (column !== undefined) return columns[column]?.neverNull ? columns[column].logicalType : undefined;

	switch (expr.type) {
		case 'literal': {
			const value = literalValue(expr);
			return value === undefined || value === null ? undefined : inferLogicalTypeFromValue(value);
		}
		case 'collate':
			return typeOf((expr as AST.CollateExpr).expr);
		case 'binary': {
			const { operator, left, right } = expr as AST.BinaryExpr;
			if (!NULL_FREE_INTEGER_OPERATORS.has(operator)) return undefined;
			return isIntegerClass(typeOf(left)) && isIntegerClass(typeOf(right)) ? INTEGER_TYPE : undefined;
		}
		case 'case': {
			// The conditions may be NULL: such an arm is only not taken.
			const { whenThenClauses, elseExpr } = expr as AST.CaseExpr;
			if (!elseExpr) return undefined;
			const type = typeOf(elseExpr);
			return whenThenClauses.every(clause => typeOf(clause.then) === type) ? type : undefined;
		}
		default:
			return undefined;
	}
}

function isIntegerClass(type: LogicalType | undefined): boolean {
	return type !== undefined && numericPromotionClass(type) === 'INTEGER';
}

function handleEquality(
	left: AST.Expression,
	right: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	fds: FunctionalDependency[],
	equivPairs: Array<readonly [number, number]>,
	constantBindings: ConstantBinding[],
): void {
	const claim = equalityClaim(left, right, columnIndexMap, columns);
	if (!claim) return;
	switch (claim.kind) {
		case 'same':
			fds.push({ determinants: [claim.left], dependents: [claim.right], kind: 'determination' });
			fds.push({ determinants: [claim.right], dependents: [claim.left], kind: 'determination' });
			equivPairs.push([claim.left, claim.right]);
			return;
		case 'pinned':
			fds.push({ determinants: [], dependents: [claim.column], kind: 'determination' });
			constantBindings.push({ attrs: [claim.column], value: { kind: 'literal', value: claim.value } });
			return;
		case 'determined':
			fds.push({ determinants: [claim.by], dependents: [claim.column], kind: 'determination' });
			return;
	}
}

function handleInequality(
	b: AST.BinaryExpr,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	domainConstraints: DomainConstraint[],
): void {
	// A text-typed range under a non-BINARY enforcement collation over-claims
	// (consumers compare domain bounds under BINARY) — same gate as equalities.
	if (!isValueDiscriminatingAstComparison(b.left, b.right, columnIndexMap, columns)) return;

	// Normalize so the column is on the left.
	const lIdx = columnIndexFromExpr(b.left, columnIndexMap);
	const rIdx = columnIndexFromExpr(b.right, columnIndexMap);

	let colIdx: number | undefined;
	let lit: SqlValue | undefined;
	let op: string;

	if (lIdx !== undefined) {
		lit = comparedLiteral(b.right, lIdx, columns);
		colIdx = lIdx;
		op = b.operator;
	} else if (rIdx !== undefined) {
		lit = comparedLiteral(b.left, rIdx, columns);
		colIdx = rIdx;
		op = flipComparison(b.operator);
	} else {
		return;
	}

	if (lit === undefined || colIdx === undefined) return;

	switch (op) {
		case '>=':
			domainConstraints.push({ kind: 'range', column: colIdx, min: lit, minInclusive: true, maxInclusive: false });
			return;
		case '>':
			domainConstraints.push({ kind: 'range', column: colIdx, min: lit, minInclusive: false, maxInclusive: false });
			return;
		case '<=':
			domainConstraints.push({ kind: 'range', column: colIdx, max: lit, minInclusive: false, maxInclusive: true });
			return;
		case '<':
			domainConstraints.push({ kind: 'range', column: colIdx, max: lit, minInclusive: false, maxInclusive: false });
			return;
	}
}

/**
 * Recognize an implication-form CHECK: `(¬g_1) OR (¬g_2) OR ... OR (body)`.
 *
 * All but the last disjunct must parse as a negated equality / is-null clause
 * (e.g. `status <> 'active'`, `a is not null`); the last is the implied body,
 * recognized as a guarded equality only. Bails out (skipping the whole CHECK)
 * if any preceding disjunct is not a recognized guard-negation shape.
 *
 * Domain contributions are NOT lifted from implication-form CHECKs — a range
 * or enum that holds only under a guard isn't safely consumable until the
 * guard activation path also threads through domains.
 */
function handleImplication(
	root: AST.BinaryExpr,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	fds: FunctionalDependency[],
): void {
	const disjuncts = flattenDisjunction(root);
	if (disjuncts.length < 2) return;

	const guardClauses: GuardClause[] = [];
	for (let i = 0; i < disjuncts.length - 1; i++) {
		const clause = recognizeNegatedGuard(disjuncts[i], columnIndexMap, columns);
		if (!clause) return;
		guardClauses.push(clause);
	}
	if (guardClauses.length === 0) return;

	const body = disjuncts[disjuncts.length - 1];
	const guard: GuardPredicate = { clauses: guardClauses };
	recognizeGuardedBody(body, guard, columnIndexMap, columns, fds);
}

/**
 * Recognize one disjunct as the negation of an equality, is-null, or range
 * shape and return the corresponding guard clause. Returns undefined for any
 * other shape.
 *
 * Patterns recognized:
 *   col <> literal       ⇒ eq-literal {col, literal}
 *   col1 <> col2         ⇒ eq-column {col1, col2}
 *   col IS NOT NULL      ⇒ is-null {col, negated: false}
 *   col IS NULL          ⇒ is-null {col, negated: true}
 *   col <  literal       ⇒ range {col, min: lit, minInc: true,  maxInc: false} (i.e. col >= lit)
 *   col <= literal       ⇒ range {col, min: lit, minInc: false, maxInc: false} (i.e. col >  lit)
 *   col >  literal       ⇒ range {col, max: lit, maxInc: true,  minInc: false} (i.e. col <= lit)
 *   col >= literal       ⇒ range {col, max: lit, maxInc: false, minInc: false} (i.e. col <  lit)
 *
 * `lit op col` shapes are flipped via `flipComparison` so the column ends up
 * on the left before the negation table above is applied. The literal is the
 * value enforcement compares ({@link comparedValue}); where there is none (a
 * NULL literal included) the disjunct is not recognized. Nor is a `col1 <> col2`
 * pair that converts, since a guard clause says that the two values are equal.
 */
function recognizeNegatedGuard(
	expr: AST.Expression,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
): GuardClause | undefined {
	if (expr.type === 'unary') {
		const u = expr as AST.UnaryExpr;
		if (u.operator === 'IS NULL' || u.operator === 'IS NOT NULL') {
			const col = columnIndexFromExpr(u.expr, columnIndexMap);
			if (col === undefined) return undefined;
			// `col is not null` disjunct ⇒ guard is `col is null` (negated of "is null" is false).
			// Negating `c is not null` gives `c is null`, so the implied guard is `c is null`.
			// In our scheme: { kind: 'is-null', column: c, negated: false } means "guard: c is null".
			return u.operator === 'IS NOT NULL'
				? { kind: 'is-null', column: col, negated: false }
				: { kind: 'is-null', column: col, negated: true };
		}
		return undefined;
	}
	if (expr.type !== 'binary') return undefined;
	const b = expr as AST.BinaryExpr;
	const op = b.operator;
	if (op === '<>' || op === '!=') {
		const lIdx = columnIndexFromExpr(b.left, columnIndexMap);
		const rIdx = columnIndexFromExpr(b.right, columnIndexMap);
		if (lIdx !== undefined && rIdx !== undefined) {
			if (lIdx === rIdx || columnPairConverts(lIdx, rIdx, columns)) return undefined;
			return { kind: 'eq-column', left: lIdx, right: rIdx };
		}
		if (lIdx !== undefined) {
			const lit = comparedLiteral(b.right, lIdx, columns);
			if (lit === undefined) return undefined;
			return { kind: 'eq-literal', column: lIdx, value: lit };
		}
		if (rIdx !== undefined) {
			const lit = comparedLiteral(b.left, rIdx, columns);
			if (lit === undefined) return undefined;
			return { kind: 'eq-literal', column: rIdx, value: lit };
		}
		return undefined;
	}
	if (op === '<' || op === '<=' || op === '>' || op === '>=') {
		// Normalize so the column is on the left.
		const lIdx = columnIndexFromExpr(b.left, columnIndexMap);
		const rIdx = columnIndexFromExpr(b.right, columnIndexMap);
		let colIdx: number | undefined;
		let lit: SqlValue | undefined;
		let normOp: string;
		if (lIdx !== undefined) {
			lit = comparedLiteral(b.right, lIdx, columns);
			colIdx = lIdx;
			normOp = op;
		} else if (rIdx !== undefined) {
			lit = comparedLiteral(b.left, rIdx, columns);
			colIdx = rIdx;
			normOp = flipComparison(op);
		} else {
			return undefined;
		}
		if (lit === undefined || colIdx === undefined) return undefined;
		switch (normOp) {
			case '<':
				return { kind: 'range', column: colIdx, min: lit, minInclusive: true, maxInclusive: false };
			case '<=':
				return { kind: 'range', column: colIdx, min: lit, minInclusive: false, maxInclusive: false };
			case '>':
				return { kind: 'range', column: colIdx, max: lit, maxInclusive: true, minInclusive: false };
			case '>=':
				return { kind: 'range', column: colIdx, max: lit, maxInclusive: false, minInclusive: false };
		}
		return undefined;
	}
	return undefined;
}

/**
 * Recognize the body of an implication-form CHECK as a guarded equality. We
 * accept the equality shapes that `handleEquality` accepts, but emit the
 * resulting FDs with the supplied `guard` attached and do NOT contribute
 * equivalence pairs or constant bindings — equivalences/bindings are
 * unconditional facts.
 *
 * Guard *scopes* (recognizeNegatedGuard) are deliberately not gated on value
 * discrimination: enforcement evaluates them under declared collations, and the
 * discharge gate in `buildPredicateFacts` keeps filter rows within that scope.
 */
function recognizeGuardedBody(
	body: AST.Expression,
	guard: GuardPredicate,
	columnIndexMap: ReadonlyMap<string, number>,
	columns: ReadonlyArray<CheckColumnInfo>,
	fds: FunctionalDependency[],
): void {
	if (body.type !== 'binary') return;
	const b = body as AST.BinaryExpr;
	if (b.operator !== '=' && b.operator !== '==') return;

	const claim = equalityClaim(b.left, b.right, columnIndexMap, columnsUnderGuard(guard, columns));
	if (!claim) return;
	switch (claim.kind) {
		case 'same':
			// Tag the mirror pair as a genuine column value-equality so a downstream
			// guard-activation (FilterNode) can soundly lift it as an EC — a one-way
			// `col = expr` body (below) or an index-derived guarded mirror is NOT
			// tagged and is never lifted (ticket fd-guarded-activation-key-bag-overclaim).
			fds.push({ determinants: [claim.left], dependents: [claim.right], guard, valueEquality: true, kind: 'determination' });
			fds.push({ determinants: [claim.right], dependents: [claim.left], guard, valueEquality: true, kind: 'determination' });
			return;
		case 'pinned':
			fds.push({ determinants: [], dependents: [claim.column], guard, kind: 'determination' });
			return;
		case 'determined':
			fds.push({ determinants: [claim.by], dependents: [claim.column], guard, kind: 'determination' });
			return;
	}
}

/**
 * `columns` as they are in the rows `guard` selects: a clause that no NULL satisfies makes its
 * column never NULL there, so `check (a is null or a = b)` needs only `b` to be so by itself.
 */
function columnsUnderGuard(guard: GuardPredicate, columns: ReadonlyArray<CheckColumnInfo>): CheckColumnInfo[] {
	return columns.map((info, column) =>
		guard.clauses.some(clause => clauseForcesColumnNonNull(clause, column)) ? { ...info, neverNull: true } : info);
}

/**
 * True when `expr` calls any function for which `isDeterministic(name, argc)`
 * returns false, or contains a subquery. Used to skip whole CHECK expressions
 * that we cannot reason about safely.
 */
export function containsNonDeterministicCall(
	expr: AST.Expression,
	isDeterministic: (fnName: string, argc: number) => boolean,
): boolean {
	for (const node of walkAstNodes(expr)) {
		if (node.type === 'subquery' || node.type === 'exists') return true;
	}
	return callsRejectedFunction(expr, isDeterministic);
}

/**
 * True when `expr` makes a plain function call `isDeterministic` rejects — the
 * function-only half of {@link containsNonDeterministicCall}, which
 * {@link checkTrusted} needs without the subquery half. See
 * {@link findRejectedFunctionCall} for the call itself.
 *
 * A window function's inner call is skipped: window calls resolve against their own
 * registry (`resolveWindowFunction`), not `findFunction`, so probing one would read
 * as an unknown function every time — `rank`, `lag` and friends are registered
 * nowhere else. Skipping withholds nothing: a window call reaches a fact-drawing
 * expression only through a subquery, which already costs the whole CHECK or
 * assertion its facts, and no fact shape recognizes a window call. Its arguments
 * are still walked, so `sum(random()) over (…)` is rejected on `random`. Mirrors
 * `findUnbuildableCall`'s `windowCalls` set (schema/declaration-calls.ts).
 */
function callsRejectedFunction(
	expr: AST.Expression,
	isDeterministic: (fnName: string, argc: number) => boolean,
): boolean {
	return findRejectedFunctionCall(expr, isDeterministic) !== undefined;
}

/**
 * The first plain function call in `expr` that `isDeterministic` rejects, or undefined
 * when there is none — {@link callsRejectedFunction} with the offending node, for a
 * caller whose refusal names the function (the row-derived-surrogate declaration gate in
 * `schema/lens-compiler.ts`). Subqueries are walked into but are not themselves an
 * offence, which is what separates this from {@link containsNonDeterministicCall}: a
 * declaration whose whole point is a lookup subquery cannot use that one.
 */
export function findRejectedFunctionCall(
	expr: AST.Expression,
	isDeterministic: (fnName: string, argc: number) => boolean,
): AST.FunctionExpr | undefined {
	const windowCalls = new Set<AST.AstNode>();
	for (const node of walkAstNodes(expr)) {
		if (node.type === 'windowFunction') {
			windowCalls.add((node as AST.WindowFunctionExpr).function);
			continue;
		}
		if (node.type !== 'function' || windowCalls.has(node)) continue;
		const fn = node as AST.FunctionExpr;
		if (!isDeterministic(fn.name, fn.args?.length ?? 0)) return fn;
	}
	return undefined;
}
