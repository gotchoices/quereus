import { PhysicalType, type LogicalType } from './logical-type.js';

/**
 * `contentref` — the engine's standard reference type: a column whose values name content the
 * table's storage module keeps outside the row (docs/module-content-store.md § Declaring a
 * reference type). Being a built-in, it needs no registration, resolves whether
 * `strict_type_names` is on or off, and makes one table definition portable across every module
 * that has a content store. A module may still register a reference type of its own beside it;
 * the two differ only in who checks that a value is a well-formed reference.
 *
 * **It checks that a value is text and nothing more.** The engine fixes no reference format —
 * each store derives references its own way — so `validate` cannot tell a reference from any
 * other string. Text that is not a reference is accepted into a row and refused when it is
 * *read*, by the store's `stat` or `read`.
 *
 * Every absent member of the declaration below is deliberate:
 *
 * - **No `parse`.** `validateAndParse` (`types/validation.ts`) parses first and validates
 *   second, so with no `parse` a number, a blob or a JSON document written to the column
 *   reaches `validate` untouched and raises `StatusCode.MISMATCH` rather than being
 *   stringified into something reference-shaped. `cast(x as contentref)` is lenient instead of
 *   erroring, as every CAST is: text passes through unchanged (only the announced type
 *   differs) and a non-text operand yields NULL via `castFallback`, because a cast must not
 *   fabricate a reference.
 * - **No `collationAware` and no `isTextual`.** `pkKeyCollationName`
 *   (`planner/analysis/comparison-collation.ts`) then hard-codes `'BINARY'` for such a column,
 *   so a reference primary-key or index member keys byte for byte whatever the table's key
 *   collation is — and `resolvePkKeyCollations` in `@quereus/store` delegates to that same
 *   function, so the persisted key bytes cannot disagree with the engine's comparator. Given no
 *   reference grammar, the engine assumes the strictest one it could be given: two references
 *   differing only in case are two different references.
 * - **`supportedCollations: []`.** `validateCollationForType` (`schema/table.ts`) then refuses
 *   any non-BINARY `collate` on the column. For an *index* member the hard-coded BINARY above
 *   is the only gate, not a backstop — `SchemaManager.buildIndexSchema` applies no type gate.
 * - **No `version`.** Derivation stamps skip the engine's own types, whose behaviour is
 *   versioned with the engine; membership in `BUILTIN_LOGICAL_TYPES` is what makes
 *   `isBuiltinLogicalType` true, so a maintained table over a `contentref` column keeps its
 *   stamp. Registered outside that array it would have needed one, or every such table would
 *   recompute its rows on every open.
 * - **No `compare`.** Generic storage-class plus BINARY comparison already *is* this type's
 *   semantic order, so `semanticOrdering` stays unset and the cheaper generic comparators are
 *   used.
 *
 * NOTE: the name is reserved to the engine by documentation, not by code. The type registry is
 * process-wide and `db.registerType({ name: 'contentref', … })` replaces this definition for
 * every `Database` in the realm, with only the registry's existing overwrite warning — built-in
 * names are not protected generally, and protecting one of them arbitrarily is worse than
 * documenting it. If a module is ever found shipping its own definition under this name, make
 * `registerType` refuse replacing a built-in reference type.
 */
export const CONTENT_REFERENCE_TYPE: LogicalType = {
	// NOTE: the one built-in whose `name` is spelled lower-case (the spelling
	// docs/module-content-store.md § The standard type prints). The registry keys on
	// `toUpperCase()`, so resolution is unaffected, but the raw name is what `schema/catalog.ts`
	// persists as a column's `type` and what `schema/ddl-generator.ts` emits. Every name
	// comparison against those today upper-cases both sides (`computeColumnAttributeChange`,
	// `backingTypeMatches`); if one is ever added that does not, a `contentref` column reads as
	// drifted from its own catalog entry.
	name: 'contentref',
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	validate: v => v === null || typeof v === 'string',
};
