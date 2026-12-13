/**
 * Recover the (schema, table) pair from a flat lowercased base key
 * `` `${schema}.${table}` ``. Splits on the FIRST dot only, so a quoted
 * table name that legally contains a dot (e.g. `"a.b"` → key `main.a.b`)
 * survives intact. NOTE: a dotted *schema* name is still ambiguous; dotted
 * schema names are effectively unreachable in practice and intentionally
 * unsupported — see bug-core-fq-name-split-mis-routes-dotted-table-names.
 */
export function splitBaseKey(base: string): [schema: string, table: string] {
	const dot = base.indexOf('.');
	if (dot < 0) return ['', base]; // defensive: no schema segment
	return [base.slice(0, dot), base.slice(dot + 1)];
}

/**
 * Whether a flat lowercased `schema.object` key belongs to `schemaName`. Splits
 * rather than prefix-matching so it inherits {@link splitBaseKey}'s first-dot rule
 * (a quoted object name may legally contain a dot).
 */
export function baseKeyIsInSchema(base: string, schemaName: string): boolean {
	return splitBaseKey(base)[0] === schemaName.toLowerCase();
}

/**
 * Every key of `keys` that belongs to `schemaName`, as a snapshot. Callers sweep a map
 * they are about to delete from, so the snapshot is the point — it is what lets them
 * delete while iterating. Spells out {@link baseKeyIsInSchema}'s test rather than
 * calling it, so `schemaName` is lowercased once instead of once per key.
 */
export function baseKeysInSchema(keys: Iterable<string>, schemaName: string): string[] {
	const lower = schemaName.toLowerCase();
	const out: string[] = [];
	for (const key of keys) {
		if (splitBaseKey(key)[0] === lower) out.push(key);
	}
	return out;
}
