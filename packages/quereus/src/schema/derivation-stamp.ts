/**
 * The derivation stamp: a string describing exactly what a maintained table's stored rows
 * were computed from — its definition, the plan facts the rows relied on, and the versions of
 * the functions, collations and types the body calls. Two stamps are equal exactly when rows
 * produced under one may be served under the other. A backing host that keeps stamps stores
 * the stamp staged with each full re-derivation (`BackingHost.stageDerivationStamp`) and treats
 * it as opaque. See docs/mv-backing-host.md § Derivation stamp.
 */

import type { Database } from '../core/database.js';
import { FunctionFlags } from '../common/constants.js';
import type { BackingShape } from '../runtime/emit/materialized-view-helpers.js';
import { keyEnforcementCollations } from '../planner/analysis/semantic-dependencies.js';
import { isBuiltinLogicalType } from '../types/registry.js';
import { normalizeCollationName } from '../util/comparison.js';
import type { FunctionSchema } from './function.js';
import type { LogicalType } from '../types/logical-type.js';
import { isMaintainedTable, splitQualifiedSourceName, type MaintainedTableSchema } from './derivation.js';
import { generateMaintainedTableDDL, generateTableDDL, generateViewDDL } from './ddl-generator.js';

/**
 * Covers everything built in, so that every stamp taken under older behaviour stops matching.
 * `@quereus/store`, which keeps no stamps, stores it in the entries by which it trusts stored rows.
 *
 * Its value at a release must be higher than at the release before if any change in between can
 * give a query, a view body, a check, a default or a piece of saved SQL text another result over
 * the same stored rows. One step per release is enough: the first such change raises it, later
 * ones add their ticket to the same history line. When in doubt, raise it: a step too many costs
 * one computation of each stored view, a step too few keeps wrong rows with no message. The full
 * rule, with what does not count, is in docs/releasing.md § The semantics edition.
 *
 * History, one line for each number (`scripts/release-guard.js` prints these lines):
 *   1: derivation-stamp-staged-by-full-rederivation (introduced)
 *   2: bug-bound-nan-parameter-reaches-comparisons-and-storage, bug-join-over-union-reads-first-legs-repeated-column, or-of-overlapping-ranges-returns-rows-twice, bug-join-reordering-permutes-select-star-columns, bug-grouping-over-a-lateral-function-merges-different-groups, bug-like-and-glob-wildcards-stop-at-a-line-break, bug-qualified-star-over-an-unaliased-view-fails, bug-saved-sql-loses-parentheses-that-change-its-meaning, bug-two-totals-with-different-question-marks-show-the-same-value, bug-a-check-that-compares-a-date-with-text-makes-queries-lose-rows, bug-a-duration-that-is-only-partly-understood-is-stored-as-the-part, bug-a-filter-on-a-column-computed-from-another-loses-rows, bug-a-minus-sign-before-a-joined-text-negates-the-whole-text, bug-a-query-under-with-recursive-that-does-not-name-itself-gives-wrong-rows, bug-a-reordered-join-drops-on-conditions, bug-a-window-query-ignores-its-final-order-by, bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear, bug-distinct-in-a-windowed-total-is-ignored, bug-limit-inside-a-part-of-a-union-is-ignored-or-applied-to-the-whole, bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly, bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns, bug-looking-up-the-latest-value-at-a-time-returns-the-wrong-row-or-none, bug-a-second-equality-in-a-join-to-a-parent-table-is-ignored, bug-json-functions-change-text-that-looks-like-json, bug-json-set-drops-a-write-when-a-parent-level-is-missing, bug-json-each-returns-no-rows-for-an-index-after-a-key, bug-a-question-mark-in-a-like-pattern-is-not-literal, bug-a-date-function-ignores-a-null-step-and-answers-the-date-unchanged
 *   3: committed-reads-are-not-answered-from-a-materialized-view, distinct-reaches-materialized-view-substitution
 *
 * NOTE: accepted tradeoff — a hand-maintained integer, not the package version. Reading the
 * package version at runtime needs a build-time code generation step on every target platform
 * (browser, React Native), and every patch release would then force one full recompute per
 * maintained table. The cost is the discipline of raising this. That failed once (nothing raised
 * it from 1 through v6.4.0), so the release guard now asks; revisit if a result change ships
 * without a raise in spite of that.
 */
export const BUILTIN_SEMANTICS_EDITION = 3;

/** The stamp's inputs, rendered in this key order with every list sorted, so equal inputs
 *  always render the same string. */
interface DerivationStampInputs {
	format: 1;
	edition: number;
	/** Canonical DDL of the maintained table: declared columns, key, constraints, module and
	 *  args, tags, body. A constraint added in a new release changes the stamp, so rows
	 *  validated under the old declaration are not reused under the new one. */
	definition: string;
	/** Qualified source tables of the optimized plan (a join eliminated through a verified
	 *  foreign key drops out, so a change in verification state shows here). */
	sources: string[];
	sourceViews: string[];
	/** Canonical DDL of every source table and source view. What the body computes depends on
	 *  their declarations too — the collation of a column the body only filters on, a view's
	 *  body — and a module without a persistent catalog re-declares them each session over the
	 *  same stored rows, so a changed declaration must change the stamp. */
	sourceDefinitions: string[];
	/** The proved or lineage key's column indices, in order. */
	key: number[];
	coarsened: boolean;
	unverifiedNotNull: number[];
	/** `name/argc@version` or `name/argc@replicable`; built-ins omitted (the edition covers them). */
	functions: string[];
	/** `NAME@version` or `NAME@replicable`; built-in collations omitted. */
	collations: string[];
	/** `NAME@version`; built-in types omitted. */
	types: string[];
}

/**
 * The derivation stamp for `record`, whose body was planned into `shape` (its
 * {@link BackingShape.semanticDeps} in particular), or `undefined` when the table has no stamp
 * — its rows can then never be reused. No stamp when the body calls a function that is not
 * deterministic, or an application function carrying neither `version` nor `replicable`; or
 * uses an application collation (in the body or the table's key) carrying neither; or an
 * application logical type without a `version`.
 */
export function computeDerivationStamp(db: Database, record: MaintainedTableSchema, shape: BackingShape): string | undefined {
	const deps = shape.semanticDeps;
	const functions = functionTokens(db, deps.functions);
	const collations = collationTokens(db, [...deps.collations, ...keyEnforcementCollations(record)]);
	const types = typeTokens(deps.types);
	const sourceDefinitions = sourceDefinitionsOf(db, shape);
	if (!functions || !collations || !types || !sourceDefinitions) return undefined;
	const inputs: DerivationStampInputs = {
		format: 1,
		edition: BUILTIN_SEMANTICS_EDITION,
		definition: generateMaintainedTableDDL(record),
		sources: [...shape.sourceTables].sort(),
		sourceViews: [...shape.sourceViews].sort(),
		sourceDefinitions,
		key: shape.primaryKey.map(k => k.index),
		coarsened: shape.coarsenedKey !== undefined,
		unverifiedNotNull: [...shape.unverifiedNotNull].sort((a, b) => a - b),
		functions,
		collations,
		types,
	};
	return JSON.stringify(inputs);
}

/** Sorted canonical DDL of `shape`'s source tables and views, or `undefined` when one is not in
 *  the catalog (the shape is then not of this catalog, and nothing can vouch for it). */
function sourceDefinitionsOf(db: Database, shape: BackingShape): string[] | undefined {
	const sm = db.schemaManager;
	const definitions: string[] = [];
	for (const qualified of shape.sourceTables) {
		const { schemaName, name } = splitQualifiedSourceName(qualified);
		const table = sm.getTable(schemaName, name);
		if (!table) return undefined;
		definitions.push(isMaintainedTable(table) ? generateMaintainedTableDDL(table) : generateTableDDL(table));
	}
	for (const qualified of shape.sourceViews) {
		const { schemaName, name } = splitQualifiedSourceName(qualified);
		const view = sm.getView(schemaName, name);
		if (!view) return undefined;
		definitions.push(generateViewDDL(view));
	}
	return definitions.sort();
}

/** Sorted, de-duplicated tokens of every application function, or `undefined` when one
 *  cannot be stamped. A non-deterministic built-in also yields `undefined` (reachable under
 *  `pragma nondeterministic_schema`): the edition does not make `random()` reproducible. */
function functionTokens(db: Database, functions: Iterable<FunctionSchema>): string[] | undefined {
	const tokens = new Set<string>();
	for (const fn of functions) {
		if ((fn.flags & FunctionFlags.DETERMINISTIC) === 0) return undefined;
		if (db._isBuiltinFunction(fn)) continue;
		const qualifier = semanticQualifier(fn.version, fn.replicable === true);
		if (qualifier === undefined) return undefined;
		tokens.add(`${fn.name.toLowerCase()}/${fn.numArgs}@${qualifier}`);
	}
	return [...tokens].sort();
}

/** Sorted, de-duplicated tokens of every application collation, or `undefined` when one cannot
 *  be stamped. A collation registered over a built-in name is an application collation. */
function collationTokens(db: Database, names: Iterable<string>): string[] | undefined {
	const tokens = new Set<string>();
	for (const raw of names) {
		const name = normalizeCollationName(raw);
		if (db._isBuiltinCollation(name)) continue;
		const qualifier = semanticQualifier(db._collationVersion(name), db._isCollationReplicable(name));
		if (qualifier === undefined) return undefined;
		tokens.add(`${name}@${qualifier}`);
	}
	return [...tokens].sort();
}

/** Sorted, de-duplicated tokens of every application logical type, or `undefined` when one
 *  carries no version. */
function typeTokens(types: Iterable<LogicalType>): string[] | undefined {
	const tokens = new Set<string>();
	for (const type of types) {
		if (isBuiltinLogicalType(type)) continue;
		if (type.version === undefined) return undefined;
		tokens.add(`${type.name.toUpperCase()}@${type.version}`);
	}
	return [...tokens].sort();
}

/** A version when there is one — it is the more specific claim — else `replicable` when the
 *  object never changes, else `undefined` (nothing says when its output changes). */
function semanticQualifier(version: string | undefined, replicable: boolean): string | undefined {
	if (version !== undefined) return version;
	return replicable ? 'replicable' : undefined;
}
