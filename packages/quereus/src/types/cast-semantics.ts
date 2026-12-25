import type { SqlValue } from '../common/types.js';
import type { ScalarType } from '../common/datatype.js';
import type { LogicalType, ParseFunction } from './logical-type.js';
import { TEXT_TYPE, BLOB_TYPE } from './builtin-types.js';
import { valueToText } from '../util/value-text.js';

/**
 * What a CAST produces when the target type's `parse` rejects the operand, or defines none.
 *
 * CAST stays lenient and never throws, but every arm must yield a value that
 * actually inhabits the target type — otherwise the cast advertises a logical
 * type it does not produce and 'junk' ends up stored in a DATE column.
 *
 * The SQLite-compatible arms below (0 / 0.0 / {@link valueToText} / its UTF-8 bytes)
 * each satisfy their own type's `validate`. Everything else falls to the default,
 * where the type itself is asked. `parse` reads its input as *source text*, so
 * it can reject a value that already IS a valid member of the target type — a
 * bare JS string is a legitimate JSON string scalar even though
 * `JSON_TYPE.parse('hello')` throws on it as invalid JSON syntax. Keeping the
 * operand only when `validate` vouches for it preserves that case (and with it
 * `json_col = 'not json'` evaluating to false rather than erroring), while a
 * value that inhabits no part of the target type yields NULL — the cast has no
 * result.
 *
 * NOTE: `validate` is optional on LogicalType, so a custom registered type that
 * omits it makes every parse failure NULL. Every built-in defines one; if a
 * plugin type ever needs the operand preserved, give it a `validate` rather than
 * loosening this to "no validate ⇒ keep".
 */
export function castFallback(value: SqlValue, type: LogicalType): SqlValue {
	switch (type.name) {
		case 'INTEGER':
			return 0;
		case 'REAL':
			return 0.0;
		case 'NUMERIC':
			return 0;
		case 'TEXT': {
			// Unreachable in practice — `TEXT_TYPE.parse` is `valueToText`, which is total
			// and so never throws its way here. Kept because the arm is about the TEXT
			// *target*, not about today's TEXT type object: a plugin type registered under
			// the name TEXT, or a future parse that does reject something, must still land
			// on the one value-to-text rule rather than on the default arm's NULL.
			return valueToText(value);
		}
		case 'BLOB': {
			const text = valueToText(value);
			return text === null ? null : new TextEncoder().encode(text);
		}
		default:
			return type.validate?.(value) === true ? value : null;
	}
}

/**
 * What `cast(<value> as type)` produces: the target type's `parse`, falling back to
 * {@link castFallback} when it rejects the operand. CAST stays lenient and never throws.
 *
 * THE one definition of "convert to this type the way CAST does". `emitCast` is the
 * expression-level caller; `emitIn`'s membership evaluation converts a per-row subquery
 * value where the plan-time coercion (`insertCrossTypeCoercion`) has no fixed operand to
 * wrap; `makeComparisonGroup` (`runtime/emit/operand-comparator.ts`) converts a per-row
 * *copy* of a comparison builtin's argument, where wrapping the operand would corrupt the
 * value that builtin returns.
 *
 * A type with no `parse` defines no conversion, so it takes {@link castFallback}'s default
 * arm rather than passing the operand through: passing it through would advertise the target
 * type over a value that does not inhabit it — `cast(42 as contentref)` yielding the integer
 * 42 in a TEXT-physical expression — which is the very shape castFallback exists to prevent.
 * `contentref` is the first such type reachable as a CAST target (NULL, the only other
 * builtin without `parse`, the parser rejects as one).
 *
 * Every caller runs per row — per *pair* in a nested-loop join on `int_col = text_col` — so a
 * rejected operand must not cost an exception where that is avoidable: `parse.tryParse`
 * ({@link ParseFunction}) is preferred when the type's parse has one, as INTEGER, REAL and
 * NUMERIC do. Measured on that join with prose in the text column, throwing cost about
 * 27 us per pair.
 *
 * NOTE: a target without `tryParse` still pays one *thrown* exception per rejected operand
 * (`json_col in (select free_text from big_table)`). If one shows up in a profile, build its
 * parse with `parseFromTry`; JSON would first need a non-throwing syntax check.
 */
export function lenientCast(value: SqlValue, type: LogicalType): SqlValue {
	if (value === null) return null;
	// No conversion to run; ask the target whether the operand already inhabits it.
	if (!type.parse) return castFallback(value, type);

	const { tryParse }: ParseFunction = type.parse;
	if (tryParse) {
		const parsed = tryParse(value);
		return parsed === undefined ? castFallback(value, type) : parsed;
	}

	try {
		return type.parse(value);
	} catch {
		// CAST failures in SQL return 0 for numeric targets, '' for text, etc.
		// This matches SQLite's lenient CAST behavior.
		return castFallback(value, type);
	}
}

/**
 * Build the conversion of one comparison operand to `type`, for one comparison site: the
 * type's {@link LogicalType.normalizeComparand} when it has one, otherwise {@link lenientCast}.
 *
 * THE one definition of "convert a comparison operand". Every comparison coercion comes
 * through here (the planner's synthetic casts in `emitCast`, `makeComparisonGroup`,
 * `inMembershipKeys`), while a user-written `cast(x as t)` stays on `lenientCast`: there
 * unparseable text has no result, but in a comparison it still compares as text.
 *
 * The one-entry memo exists because a parameter, or a literal argument of `greatest`, hands
 * the same string to this site for a whole scan. Without it an unindexed `t = ?` over DATETIME
 * measured 23-32 us per row against about 1.4 us with no parse (5,000 rows, median of 5 runs).
 * Sharing the memo across rows and executions is safe because the hook is a pure function of
 * its input, so a remembered answer cannot go stale.
 */
export function comparandConverter(type: LogicalType): (value: SqlValue) => SqlValue {
	const normalize = type.normalizeComparand;
	if (!normalize) return value => lenientCast(value, type);

	let lastInput: string | undefined;
	let lastOutput: SqlValue = null;
	return value => {
		if (typeof value !== 'string') return normalize(value);
		if (value !== lastInput) {
			lastOutput = normalize(value);
			lastInput = value;
		}
		return lastOutput;
	};
}

/**
 * The conversion a `CastNode` to `type` runs: {@link comparandConverter} for a synthetic
 * cast, which reconciles a comparison operand, and {@link lenientCast} for a user-written
 * one, which is CAST. `emitCast` runs it per row, and a change scope runs it on a bound
 * parameter so the watched key is the value the comparison actually matches.
 */
export function castConverter(type: LogicalType, synthetic: boolean): (value: SqlValue) => SqlValue {
	return synthetic ? comparandConverter(type) : value => lenientCast(value, type);
}

/**
 * Can `cast(<non-null operand> as type)` produce NULL? Answers the static
 * nullability of a converting CAST ({@link import('../planner/nodes/scalar.js').CastNode}).
 *
 * TEXT and BLOB are total over non-null operands: TEXT's `parse` IS
 * {@link valueToText}, which converts every storage class without throwing, BLOB's
 * converts every class it accepts and throws otherwise, and {@link castFallback}'s
 * arms for them (`valueToText` / its UTF-8 bytes) always yield a value from a
 * non-null operand. Every other target can reach
 * NULL — INTEGER / REAL / NUMERIC `parse` map the empty string to null, and
 * `castFallback`'s default arm nulls any operand the target will not validate.
 *
 * Identity comparison, so a plugin type registered under a TEXT-ish alias is
 * treated as nullable-producing. That is the safe direction: over-reporting
 * nullability only costs a not-null-dependent optimization or a rejected NOT NULL
 * declaration, while under-reporting it would let a NULL reach a NOT NULL column.
 */
export function castCanYieldNull(type: LogicalType): boolean {
	return type !== TEXT_TYPE && type !== BLOB_TYPE;
}

/**
 * The ScalarType a conversion to `target` advertises for an operand of
 * `operandType` — THE one derivation of "what does the converted value look like
 * statically". {@link import('../planner/nodes/scalar.js').CastNode} is the
 * plan-time caller; `makeComparisonGroup` (`runtime/emit/operand-comparator.ts`)
 * is the emit-time one, so an emit-time comparison key resolves its collation and
 * comparator routing off exactly the types a plan-time cast would have produced.
 *
 * A converting CAST is nullable even from a non-null operand: `cast('' as integer)`
 * is null because INTEGER's parse maps the empty string to null, and a conversion
 * that fails outright yields null rather than the unconverted operand. A cast to
 * the operand's own type converts nothing, and TEXT/BLOB convert every non-null
 * operand ({@link castCanYieldNull}), so both keep the operand's nullability.
 *
 * Collation survives only into a textual target: a number or a JSON document has
 * no collation to compare under.
 */
export function castedScalarType(operandType: ScalarType, target: LogicalType): ScalarType {
	return {
		typeClass: 'scalar',
		logicalType: target,
		nullable: operandType.nullable
			|| (target !== operandType.logicalType && castCanYieldNull(target)),
		isReadOnly: operandType.isReadOnly,
		collationName: target.isTextual ? operandType.collationName : undefined,
		collationSource: target.isTextual ? operandType.collationSource : undefined,
	};
}
