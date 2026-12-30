/**
 * Following a table's name through a list of schema events, in the order they ran.
 * They compare names exactly, since every event takes its names from the catalog.
 */

import type { DatabaseSchemaChangeEvent } from '@quereus/quereus';
import { joinKeyParts } from '../metadata/keys.js';

/** A table name in the form the catalog compares it, which ignores case. For in-memory maps only. */
export function catalogKey(schema: string, table: string): string {
	return joinKeyParts(schema.toLowerCase(), table.toLowerCase());
}

function isTableEvent(event: DatabaseSchemaChangeEvent, schema: string, table: string): boolean {
	return event.objectType === 'table' && event.schemaName === schema && event.objectName === table;
}

/**
 * The name a table had before `events`, given its name after them, and whether they
 * created it under any name along the way.
 */
export function originOfName(
	events: readonly DatabaseSchemaChangeEvent[],
	schema: string,
	table: string,
): { name: string; createdHere: boolean } {
	let name = table;
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i];
		if (!isTableEvent(event, schema, name)) continue;
		if (event.type === 'create') return { name, createdHere: true };
		if (event.oldObjectName !== undefined) name = event.oldObjectName;
	}
	return { name, createdHere: false };
}

/** The name a table has after `events`, given its name before them; `undefined` when they dropped it. */
export function nameAfter(
	events: readonly DatabaseSchemaChangeEvent[],
	schema: string,
	table: string,
): string | undefined {
	let name = table;
	for (const event of events) {
		if (event.type === 'drop' && isTableEvent(event, schema, name)) return undefined;
		if (event.objectType === 'table' && event.schemaName === schema && event.oldObjectName === name) name = event.objectName;
	}
	return name;
}
