import { PhysicalType, type LogicalType, compareNulls } from './logical-type.js';
import { compareSqlValuesFast, BINARY_COLLATION, compareNumericTotal, StorageClass } from '../util/comparison.js';
import { valueToText } from '../util/value-text.js';
import { canonicalizeInteger, integerFromDigits } from '../util/numeric-canonical.js';
import type { DeepReadonly, SqlValue } from '../common/types.js';

/**
 * `compare` shared by INTEGER, REAL and NUMERIC: NULL first, then the engine's total
 * numeric order (NaN lowest, NaN = NaN) from {@link compareNumericTotal}.
 *
 * Operands are typed `number | bigint` even for REAL, whose value space is number-only
 * per its `validate`: the shared index/PK comparators pass through raw storage-class
 * values, so a REAL column compared against an INTEGER literal past 2^53 arrives here
 * as a bigint.
 */
function compareNumericWithNulls(a: SqlValue, b: SqlValue): number {
	const nullCmp = compareNulls(a, b);
	if (nullCmp !== undefined) return nullCmp;

	return compareNumericTotal(a as number | bigint, b as number | bigint);
}

/**
 * NULL type - represents null values
 */
export const NULL_TYPE: LogicalType = {
	name: 'NULL',
	physicalType: PhysicalType.NULL,

	validate: (v) => v === null,

	compare: (a, b) => compareNulls(a, b) ?? 0,
};

/**
 * INTEGER type - whole numbers
 */
export const INTEGER_TYPE: LogicalType = {
	name: 'INTEGER',
	physicalType: PhysicalType.INTEGER,
	isNumeric: true,

	validate: (v) => {
		if (v === null) return true;
		if (typeof v === 'bigint') return true;
		if (typeof v === 'number') return Number.isInteger(v) && Number.isSafeInteger(v);
		return false;
	},

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'bigint') return canonicalizeInteger(v);
		if (typeof v === 'number') {
			// Truncate, then canonicalize: a finite whole value past the safe-integer
			// boundary widens to an exact bigint (so `1e20` stores exactly, R1), while
			// NaN/±Infinity pass through untouched for `validate` to reject with the
			// existing MISMATCH message (`BigInt()` would throw a RangeError instead).
			return canonicalizeInteger(Math.trunc(v));
		}
		if (typeof v === 'boolean') return v ? 1 : 0;
		if (typeof v === 'string') {
			const trimmed = v.trim();
			if (trimmed === '') return null;
			// Leading integer run only (mirrors parseInt's prefix leniency: '12abc' -> 12).
			// Past 2^53 rebuild from the digit string, not the rounded number — same
			// safe-integer boundary as the lexer's number() for INTEGER literals.
			const m = /^[+-]?\d+/.exec(trimmed);
			if (!m) {
				throw new TypeError(`Cannot convert '${v}' to INTEGER`);
			}
			return integerFromDigits(m[0]);
		}
		throw new TypeError(`Cannot convert ${typeof v} to INTEGER`);
	},

	compare: compareNumericWithNulls,
};

/**
 * REAL type - floating point numbers
 */
export const REAL_TYPE: LogicalType = {
	name: 'REAL',
	physicalType: PhysicalType.REAL,
	isNumeric: true,

	validate: (v) => {
		if (v === null) return true;
		return typeof v === 'number';
	},

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'number') return v;
		if (typeof v === 'bigint') return Number(v);
		if (typeof v === 'boolean') return v ? 1.0 : 0.0;
		if (typeof v === 'string') {
			const trimmed = v.trim();
			if (trimmed === '') return null;
			const parsed = parseFloat(trimmed);
			if (isNaN(parsed)) {
				throw new TypeError(`Cannot convert '${v}' to REAL`);
			}
			return parsed;
		}
		throw new TypeError(`Cannot convert ${typeof v} to REAL`);
	},

	compare: compareNumericWithNulls,
};

/**
 * TEXT type - strings
 */
export const TEXT_TYPE: LogicalType = {
	name: 'TEXT',
	physicalType: PhysicalType.TEXT,
	isTextual: true,
	collationAware: true,
	supportedCollations: ['BINARY', 'NOCASE', 'RTRIM'],

	validate: (v) => {
		if (v === null) return true;
		return typeof v === 'string';
	},

	// THE one value-to-text rule (util/value-text.ts) — no storage class gets its own
	// spelling here, and nothing throws: `valueToText` is total over SqlValue, which is
	// what keeps `castCanYieldNull(TEXT_TYPE)` false.
	parse: (v) => valueToText(v),

	compare: (a, b, collation) => {
		const nullCmp = compareNulls(a, b);
		if (nullCmp !== undefined) return nullCmp;

		return (collation ?? BINARY_COLLATION)(a as string, b as string);
	},
};

/**
 * BLOB type - binary data
 */
export const BLOB_TYPE: LogicalType = {
	name: 'BLOB',
	physicalType: PhysicalType.BLOB,

	validate: (v) => {
		if (v === null) return true;
		return v instanceof Uint8Array;
	},

	parse: (v) => {
		if (v === null) return null;
		if (v instanceof Uint8Array) return v;
		if (typeof v === 'string') {
			// Text-to-binary is always literal UTF-8 — no hex sniffing. Ask for hex
			// explicitly with unhex().
			const encoder = new TextEncoder();
			return encoder.encode(v);
		}
		if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') {
			// Render through the shared value-to-text rule, then take its UTF-8 bytes.
			const encoder = new TextEncoder();
			return encoder.encode(valueToText(v));
		}
		// A JSON object/array lands here; `castFallback`'s BLOB arm renders it via
		// `valueToText` and encodes that, so `cast(<json> as blob)` is the document's
		// own text. Direct `BLOB_TYPE.parse` callers still see the rejection.
		throw new TypeError(`Cannot convert ${typeof v} to BLOB`);
	},

	compare: (a, b) => {
		const nullCmp = compareNulls(a, b);
		if (nullCmp !== undefined) return nullCmp;

		const blobA = a as Uint8Array;
		const blobB = b as Uint8Array;

		const minLen = Math.min(blobA.length, blobB.length);
		for (let i = 0; i < minLen; i++) {
			if (blobA[i] !== blobB[i]) {
				return blobA[i] < blobB[i] ? -1 : 1;
			}
		}

		return blobA.length < blobB.length ? -1 : blobA.length > blobB.length ? 1 : 0;
	},
};

/**
 * BOOLEAN type - true/false values
 */
export const BOOLEAN_TYPE: LogicalType = {
	name: 'BOOLEAN',
	physicalType: PhysicalType.BOOLEAN,

	validate: (v) => {
		if (v === null) return true;
		return typeof v === 'boolean';
	},

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'boolean') return v;
		if (typeof v === 'number') return v !== 0;
		if (typeof v === 'bigint') return v !== 0n;
		if (typeof v === 'string') {
			const lower = v.toLowerCase().trim();
			if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
			if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
			throw new TypeError(`Cannot convert '${v}' to BOOLEAN`);
		}
		throw new TypeError(`Cannot convert ${typeof v} to BOOLEAN`);
	},

	compare: (a, b) => {
		const nullCmp = compareNulls(a, b);
		if (nullCmp !== undefined) return nullCmp;

		// A key tree walks with this for any seek value, and `flag = 1` is a legal predicate:
		// a number shares booleans' storage class, so it arrives here rather than being ranked
		// by class. Answer as `=` does, or the two argument orders disagree and the tree throws.
		if (typeof a !== 'boolean' || typeof b !== 'boolean') {
			return compareSqlValuesFast(a, b, BINARY_COLLATION);
		}

		// false < true
		return a === b ? 0 : a ? 1 : -1;
	},
};

/**
 * NUMERIC type - for backward compatibility with SQLite's NUMERIC affinity
 * Tries to store as INTEGER if possible, otherwise REAL
 */
export const NUMERIC_TYPE: LogicalType = {
	name: 'NUMERIC',
	// NOTE: labelled REAL although the value space includes bigint. Harmless today —
	// nothing encodes or rounds by physicalType (the store keys off the JS value type).
	// If a storage/encoding path ever switches on physicalType, a bigint-holding NUMERIC
	// would be mislabelled here and lose precision on the way out. Set-op type merging
	// now routes every mixed builtin-numeric pair through NUMERIC, so plain
	// `select 1 union all select 2.5` reaches this — the blast radius is no longer niche.
	physicalType: PhysicalType.REAL,
	isNumeric: true,

	validate: (v) => {
		if (v === null) return true;
		return typeof v === 'number' || typeof v === 'bigint';
	},

	parse: (v) => {
		if (v === null) return null;
		// The number arm accepts non-integers unchanged (NUMERIC's real half); only
		// the bigint arm canonicalizes, narrowing a safe-range bigint to number (R1).
		if (typeof v === 'number') return v;
		if (typeof v === 'bigint') return canonicalizeInteger(v);
		if (typeof v === 'boolean') return v ? 1 : 0;
		if (typeof v === 'string') {
			const trimmed = v.trim();
			if (trimmed === '') return null;

			// Try integer first. Past 2^53 rebuild from the digit string, not the
			// rounded number — same safe-integer boundary as the lexer's number()
			// for INTEGER literals.
			if (/^[+-]?\d+$/.test(trimmed)) return integerFromDigits(trimmed);

			// Fall back to real
			const parsed = parseFloat(trimmed);
			if (isNaN(parsed)) {
				throw new TypeError(`Cannot convert '${v}' to NUMERIC`);
			}
			return parsed;
		}
		throw new TypeError(`Cannot convert ${typeof v} to NUMERIC`);
	},

	compare: compareNumericWithNulls,
};

/**
 * ANY type - accepts any value without conversion
 * Useful for dynamic data or when type is truly unknown
 * Note: Uses NULL as physical type since it can represent any type
 */
export const ANY_TYPE: LogicalType = {
	name: 'ANY',
	physicalType: PhysicalType.NULL,
	collationAware: true,

	validate: () => true, // Accept any value

	parse: (v) => v, // No conversion, store as-is

	// `compareSqlValuesFast` consults the collation only for a TEXT/TEXT pair and
	// ranks mixed storage classes by class, so honoring the handed collation is
	// total over ANY's whole value space — declared-key BTrees (memory PK/index)
	// agree with the generic operator path on a `v any collate nocase` column.
	compare: (a, b, collation) => compareSqlValuesFast(a, b, collation ?? BINARY_COLLATION),
};

/**
 * Plan-time argument gate for the numeric builtins (`abs`, `round`, `sqrt`, `floor`,
 * `ceil`, `clamp`, …), for use from `validateArgTypes`. Accepts three things:
 *
 * - a numeric type — the intended case;
 * - `ANY` — a type the planner cannot classify, e.g. a function registered without a
 *   declared `returnType`. Rejecting it at plan time would make `abs(my_udf(x))`
 *   unusable for no gain, so the decision defers to the implementation, which returns
 *   null for input it cannot use;
 * - `NULL` — `abs(null)` is null in SQL, not an error, and every numeric builtin's
 *   implementation already short-circuits a null argument.
 *
 * Textual/blob/boolean arguments are still rejected at plan time, as before.
 */
export function isNumericOrUnknownType(type: DeepReadonly<LogicalType>): boolean {
	// NOTE: identity against the singletons, matching how coercion.ts tests NULL_TYPE.
	// If a plugin ever registers its own distinct type object named 'ANY' or 'NULL'
	// (types/registry.ts), this stops recognizing it — switch to a `name` comparison then.
	return type.isNumeric === true || type === ANY_TYPE || type === NULL_TYPE;
}

/**
 * Plan-time argument gate for `sum`, `avg` and `total`: {@link isNumericOrUnknownType}
 * plus BOOLEAN, which adds as 1 / 0. Every other type (TEXT, JSON, BLOB, the temporal
 * types) is rejected — those arguments need an explicit `cast`. Values arriving through
 * an ANY argument are checked per row by the aggregate's step instead.
 */
export function isSummableType(type: DeepReadonly<LogicalType>): boolean {
	// NOTE: identity against the singleton, same caveat as isNumericOrUnknownType.
	return isNumericOrUnknownType(type) || type === BOOLEAN_TYPE;
}

/** The builtin numeric value space an arithmetic operand belongs to — see {@link numericPromotionClass}. */
export type NumericPromotionClass = 'INTEGER' | 'REAL' | 'NUMERIC';

/**
 * Which builtin numeric value space a numeric type's values inhabit, for arithmetic
 * result-type promotion (`BinaryOpNode.generateType`). Keyed on `physicalType` so a
 * plugin-registered numeric type (a REAL-stored `LENGTH`, say) promotes by what it is
 * stored as rather than falling through to INTEGER because its name is neither REAL nor
 * NUMERIC.
 *
 * MUST agree with `buildConformanceCheck` (`types/representation.ts`), which decides the
 * same question for R2: NUMERIC is matched by NAME because it shares REAL's
 * `physicalType` and only its name says it admits `bigint` (same caveat as the NOTE
 * there); otherwise REAL- and INTEGER-physical types take those classes.
 *
 * Returns `undefined` for a non-numeric type and for an `isNumeric` type stored any other
 * way (TEXT, BOOLEAN, OBJECT, NULL): no builtin numeric class describes its values, so
 * arithmetic over it can announce nothing narrower than ANY.
 */
export function numericPromotionClass(type: DeepReadonly<LogicalType>): NumericPromotionClass | undefined {
	if (type.isNumeric !== true) return undefined;
	if (type.name === 'NUMERIC') return 'NUMERIC';
	switch (type.physicalType) {
		case PhysicalType.REAL: return 'REAL';
		case PhysicalType.INTEGER: return 'INTEGER';
		default: return undefined;
	}
}

/**
 * The stored form of a quantity type (`LogicalType.isQuantity`): its promotion class,
 * which registration (`TypeRegistry.registerType`) restricts to INTEGER or REAL.
 * `undefined` for a type that is not a quantity — including a hand-built type object
 * that sets the flag over a stored form registration would refuse (TEXT, NUMERIC), which
 * is then treated as a plain number.
 */
export function quantityClass(type: DeepReadonly<LogicalType>): 'INTEGER' | 'REAL' | undefined {
	if (type.isQuantity !== true) return undefined;
	const cls = numericPromotionClass(type);
	return cls === 'INTEGER' || cls === 'REAL' ? cls : undefined;
}

/** True for a quantity type stored as REAL, whose arithmetic and sums must yield a `number`. */
export function isRealStoredQuantity(type: DeepReadonly<LogicalType>): boolean {
	return quantityClass(type) === 'REAL';
}

/**
 * The quantity type an arithmetic expression keeps, or `undefined` when it announces the
 * builtin `promoted` type (what `promoteNumericArithmetic` gave for the operand classes).
 * Both operands must already have a numeric promotion class. See docs/types-inference.md
 * § Binary operator result types for the rule table.
 *
 * The result is the operand's own object, never a copy: the write path and
 * `mergeSetOpColumnType` compare types by identity.
 */
export function quantityArithmeticResult(
	operator: string,
	left: LogicalType,
	right: LogicalType,
	promoted: DeepReadonly<LogicalType>,
): LogicalType | undefined {
	const candidate = measurePreservingOperand(operator, left, right);
	if (!candidate) return undefined;
	// An INTEGER-stored quantity holds only whole values, so it survives only where the
	// builtin promotion already promises an integer (`cents / 2`, `cents * 1.5` do not).
	// A REAL-stored one always survives: the evaluator computes it in floating point.
	if (quantityClass(candidate) === 'REAL' || numericPromotionClass(promoted) === 'INTEGER') {
		return candidate;
	}
	return undefined;
}

/**
 * Step 1 of {@link quantityArithmeticResult}: the quantity operand whose measure the
 * operation keeps. A plain number is a pure scale factor (`len * 2`, `len / 2`), adding or
 * taking a remainder needs the same quantity on both sides, and everything else — a
 * product or quotient of quantities, a plain number divided by one, two different
 * quantities — has no known measure.
 */
function measurePreservingOperand(operator: string, left: LogicalType, right: LogicalType): LogicalType | undefined {
	const leftIsQuantity = quantityClass(left) !== undefined;
	const rightIsQuantity = quantityClass(right) !== undefined;
	if (leftIsQuantity && rightIsQuantity) {
		// By name, not identity: a schema read back from persistence can hold a second
		// LogicalType object for the same registered type.
		if (left.name.toUpperCase() !== right.name.toUpperCase()) return undefined;
		return operator === '+' || operator === '-' || operator === '%' ? left : undefined;
	}
	if (leftIsQuantity) {
		return operator === '*' || operator === '/' || operator === '%' ? left : undefined;
	}
	if (rightIsQuantity) {
		return operator === '*' ? right : undefined;
	}
	return undefined;
}

/**
 * The three builtin types whose values share one numeric seek key space. Tested by
 * IDENTITY against the registry singletons, deliberately not by `type.isNumeric`:
 * a plugin-registered numeric type supplies its own `compare`, which is what a
 * memory-table BTree over such a column is ordered by, while the probe side keys by
 * storage class. The two need not agree, and a seek has no residual able to repair an
 * under-fetch, so plugin types stay out.
 */
function isSeekKeySpaceNumeric(type: DeepReadonly<LogicalType>): boolean {
	return type === INTEGER_TYPE || type === REAL_TYPE || type === NUMERIC_TYPE;
}

/**
 * True when two declared logical types share ONE seek key space: any two values of
 * those types that `=` calls equal produce the same index key under every backend, so
 * an index seek keyed by a value of one type may be issued against a column declared
 * the other without missing a row.
 *
 * Identical types always qualify. Beyond that, exactly the three builtin numeric types
 * qualify against each other, because a numeric key's identity is its VALUE and not the
 * JavaScript representation (`number` vs `bigint`) that happens to hold it — and all
 * three layers that must agree on that already do:
 *
 *  - the hash/semi-join membership check (`util/key-serializer.ts`'s `canonicalNumeric`)
 *    puts `number`, `bigint` and `boolean` under one `n:` tag and routes integer-valued
 *    numbers through `BigInt(n)`, so `5`, `5.0` and `5n` all serialize to `n:5`;
 *  - the in-memory index/PK BTrees are ordered by the column type's own `compare`, and
 *    INTEGER / REAL / NUMERIC all rank a mixed `number`/`bigint` pair by true magnitude
 *    (`compareNumericTotal`, `util/comparison.ts`);
 *  - the persistent store's key bytes use a single numeric tag (`encodeNumeric`,
 *    `@quereus/store`'s `common/encoding.ts`) so integers and reals interleave by
 *    magnitude: `5n` and `5.0` encode identically, `9007199254740993n` and
 *    `9007199254740992` do not.
 *
 * No conversion of the key value is implied or wanted. Coercing the key into the target
 * column's type would be WRONG: `INTEGER_TYPE.parse(1.5)` truncates to `1`, minting a key
 * for a value the comparison does not consider equal — harmless over-fetch where a
 * residual re-check follows, but a wrong answer on the plan-time literal `IN` path, which
 * reports the predicate fully handled and keeps no residual.
 *
 * BOOLEAN is deliberately absent even though `canonicalNumeric`, the store's `encodeValue`
 * and `BOOLEAN_TYPE.compare` all fold booleans into the numeric key space. A rewrite keyed
 * by a boolean column has no use case that would justify auditing it; widen this if one
 * shows up as a slow plan.
 *
 * This answers only the CROSS-type question. Whether byte equality equals value equality
 * WITHIN one type is a separate question, answered by `hasSemanticOrdering`
 * (`util/comparison.ts`) — callers must keep applying both.
 */
export function sharesSeekKeySpace(a: DeepReadonly<LogicalType>, b: DeepReadonly<LogicalType>): boolean {
	// Name rather than identity for the same-type arm, preserving the behaviour of the
	// `logicalType.name` comparison this predicate replaced at both seek gates.
	if (a.name === b.name) return true;
	return isSeekKeySpaceNumeric(a) && isSeekKeySpaceNumeric(b);
}

/**
 * The storage class (`util/comparison.ts`'s {@link StorageClass}, the class
 * `compareSqlValuesFast` ranks by) that every value of a column declared `type` must
 * belong to — `'every'` for ANY, whose values may be of any class, and `undefined` when
 * the engine does not vouch for the type.
 *
 * This answers the question a seek against an UNTYPED key list has to ask: which keys
 * could possibly equal a value this column holds? For the typed/ANY pairs that REACH
 * `rule-key-set-seek`, `=` converts neither operand, so the comparison ranks raw values
 * by storage class and a key outside the column's own class can equal nothing in it.
 * Confining a seek's keys to this class is therefore answer-preserving, which is what
 * makes an untyped pair admissible at all.
 *
 * "that reach" is load-bearing, and `crossTypeCoercion` is NOT the reason: it returns a
 * coercion for plenty of typed/ANY pairs, because `isComparandSource` deliberately counts
 * ANY (measured: `crossTypeCoercion(TIMESTAMP, ANY)` converts the ANY side by TIMESTAMP's
 * `normalizeComparand`, and a JSON side converts it to JSON). What keeps such a pair out
 * is the synthetic cast that coercion mints: it fails `extractEquiPairs`' bare-column
 * test, so the conjunct demotes to the runtime set probe and never becomes a semi join
 * the rule can see (measured: a `ts_col in (select any_col …)` forms no join at all).
 *
 * The premise is that a `T`-declared column really does hold only `T`-class values. The
 * write path enforces it (`insert into t(id integer) values ('150')` stores the integer
 * 150, `values ('abc')` fails), and every comparator the memory backend keys its BTrees
 * with already assumes it: `createTypedComparator` (`util/comparison.ts`) ranks a
 * storage-class mismatch BY CLASS and consults the type's own `compare` only within one
 * class — because that `compare` is written for its own type's values and can be
 * arbitrarily coarse on anything else (`INTEGER_TYPE.compare('abc', 1)` is 0).
 *
 * Matched by NAME, not by singleton identity: a schema round-tripped through persistence
 * may hold a non-singleton instance (same caveat as `textCoercionTarget`,
 * `types/comparison-coercion.ts`), and an identity miss here would silently cost the
 * optimization on exactly the store-backed tables that want it most.
 *
 * BOOLEAN, every plugin-registered type, and every type carrying a semantic ordering or
 * a `normalizeComparand` are all `undefined` here, for the reasons {@link sharesSeekKeySpace}
 * already sets out: their `compare` (or their conversion) is their own, and the probe side
 * does not share it. A seek has no residual able to repair an under-fetch, so they stay out.
 *
 * They stay out *as the TARGET*, which is the only position `rule-key-set-seek` applies
 * this predicate to. A BOOLEAN KEY column against an ANY target is admitted, and
 * soundly: the structure the seek walks is the ANY column's, ordered by ANY's own
 * comparator, which is total across storage classes and needs no confinement — the key
 * side's `compare` never enters. (Measured: `any_col in (select bool_col …)` seeks and
 * returns the rows the scan does.)
 */
export function declaredValueClass(type: DeepReadonly<LogicalType>): StorageClass | 'every' | undefined {
	switch (type.name) {
		case INTEGER_TYPE.name:
		case REAL_TYPE.name:
		case NUMERIC_TYPE.name:
			return StorageClass.NUMERIC;
		case TEXT_TYPE.name: return StorageClass.TEXT;
		case BLOB_TYPE.name: return StorageClass.BLOB;
		case ANY_TYPE.name: return 'every';
		default: return undefined;
	}
}

