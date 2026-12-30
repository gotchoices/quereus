/**
 * What the materialized views in a persisted catalog read, worked out from the catalog entries
 * alone. It answers for views the database has not loaded, whose definitions nobody has planned
 * (see `StoreModuleSchemaSync.nameUnloadedReaders`).
 */

import { Parser, collectTableRefsInAst } from '@quereus/quereus';
import { classifyCatalogKey, parseMaterializedViewCatalogKey, parseTableCatalogKey, parseViewCatalogKey } from './key-builder.js';

/** The names a view reads, lowercased and without their schema, or `'anything'` if that is unknown. */
type ReadNames = ReadonlySet<string> | 'anything';

/** A stored definition: its own unqualified name and the tables and views its body names. */
interface StoredBody {
	name: string;
	/** Unqualified lowercased name by the reference as written (`schema.name`, or `name`). */
	refs: ReadonlyMap<string, string>;
}

/** The part of a qualified `schema.name` after the schema; schema names hold no dot (see `buildDataStoreName`). */
function unqualified(name: string): string {
	return name.slice(name.indexOf('.') + 1);
}

/** Parse a persisted view or materialized view; `undefined` if `ddl` is not one. */
function parseStoredBody(ddl: string): StoredBody | undefined {
	// Any statements after the first define the table's indexes.
	const [stmt] = new Parser().parseAll(ddl);
	const written = (schema: string | undefined, name: string): string =>
		(schema ? `${schema}.${name}` : name).toLowerCase();
	switch (stmt?.type) {
		case 'createTable':
			return stmt.maintained && {
				name: stmt.table.name.toLowerCase(),
				refs: collectTableRefsInAst(stmt.maintained.select, written),
			};
		case 'createView':
		case 'createMaterializedView':
			return { name: stmt.view.name.toLowerCase(), refs: collectTableRefsInAst(stmt.select, written) };
		default:
			return undefined;
	}
}

/**
 * The materialized views of one reading of the catalog and the names each reads.
 *
 * Names are compared without their schema. An unqualified name resolves through schemas that may
 * not be loaded, so which table it means cannot be decided here, and treating every table of that
 * name as read costs at most a needless recompute.
 */
export class StoredViewReads {
	/** Qualified lowercased `schema.mv` names. */
	readonly viewNames: readonly string[];

	private readonly materializedViews = new Map<string, string>();
	private readonly plainViews = new Map<string, string>();
	/** Every table and view in the catalog, by qualified and by unqualified name. */
	private readonly qualifiedNames = new Set<string>();
	private readonly unqualifiedNames = new Set<string>();
	/** Filled on demand: a session that loads every view never needs a body parsed here. */
	private readonly reads = new Map<string, ReadNames>();

	constructor(entries: Iterable<{ key: Uint8Array; ddl: string }>) {
		for (const { key, ddl } of entries) {
			const name = this.addEntry(key, ddl);
			if (name === undefined) continue;
			this.qualifiedNames.add(name);
			this.unqualifiedNames.add(unqualified(name));
		}
		this.viewNames = [...this.materializedViews.keys()];
	}

	/** Whether materialized view `view` may read a table or view called one of `names` (lowercased, no schema). */
	mayRead(view: string, names: ReadonlySet<string>): boolean {
		let reads = this.reads.get(view);
		if (!reads) this.reads.set(view, reads = this.collectReads(view));
		if (reads === 'anything') return names.size > 0;
		for (const name of names) if (reads.has(name)) return true;
		return false;
	}

	private addEntry(key: Uint8Array, ddl: string): string | undefined {
		switch (classifyCatalogKey(key)) {
			// Nothing reads from an assertion, and its name is not one a view's body can mean.
			case 'assertion':
			case 'meta': return undefined;
			case 'table': return parseTableCatalogKey(key);
			case 'view': {
				const name = parseViewCatalogKey(key);
				this.plainViews.set(name, ddl);
				return name;
			}
			case 'materializedView': {
				const name = parseMaterializedViewCatalogKey(key);
				this.materializedViews.set(name, ddl);
				return name;
			}
		}
	}

	/**
	 * The view's own name (its stored table can be written like any other), the names in its body,
	 * and those in the bodies of the plain views it reaches. Another materialized view is not
	 * followed: what the view reads is that one's stored table.
	 *
	 * A name the catalog does not hold is that of a lens view, say, whose own reads are unknown.
	 */
	private collectReads(view: string): ReadNames {
		const names = new Set<string>();
		const bodies = new Map([[view, this.materializedViews.get(view)]]);
		// The map grows while it is walked; a view already in it is not walked twice.
		for (const [qualifiedName, ddl] of bodies) {
			const body = this.parseBody(qualifiedName, ddl);
			if (!body) return 'anything';
			names.add(body.name);
			for (const [written, name] of body.refs) {
				const known = written === name ? this.unqualifiedNames : this.qualifiedNames;
				if (!known.has(written)) return 'anything';
				names.add(name);
				for (const plain of this.plainViewsCalled(written, name)) bodies.set(plain, this.plainViews.get(plain));
			}
		}
		return names;
	}

	private parseBody(qualifiedName: string, ddl: string | undefined): StoredBody | undefined {
		if (ddl === undefined) return undefined;
		try {
			return parseStoredBody(ddl);
		} catch (e) {
			console.warn(
				`[StoreModule] The stored definition of '${qualifiedName}' did not parse, so any write is taken to `
					+ `affect the materialized views that use it: ${e instanceof Error ? e.message : String(e)}`,
			);
			return undefined;
		}
	}

	/** The plain views a reference can mean: the one it qualifies, or those of that name in any schema. */
	private plainViewsCalled(written: string, name: string): string[] {
		if (written !== name) return this.plainViews.has(written) ? [written] : [];
		return [...this.plainViews.keys()].filter(view => unqualified(view) === name);
	}
}
