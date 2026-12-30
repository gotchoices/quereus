import type { SqlValue, JSONValue } from '../../common/types.js';

/**
 * Safely parses a JSON string into a JavaScript value
 *
 * @param jsonString The string to parse as JSON
 * @returns The parsed value or null if parsing failed
 */
export function safeJsonParse(jsonString: SqlValue): JSONValue | null {
	if (typeof jsonString !== 'string') {
		return null;
	}
	try {
		return JSON.parse(jsonString) as JSONValue;
	} catch {
		return null;
	}
}

/**
 * Coerces a SqlValue to a JSONValue, accepting both native objects and JSON strings.
 * This is the primary entry point for json_* functions that accept JSON input.
 *
 * Returns `undefined` on parse/conversion failure (to distinguish from JSON null).
 *
 * @param input The SQL value to coerce
 * @returns The JSON value (including null for SQL NULL / JSON null), or undefined on failure
 */
export function coerceToJsonValue(input: SqlValue): JSONValue | undefined {
	if (input === null) return null;
	if (typeof input === 'string') {
		try { return JSON.parse(input) as JSONValue; } catch { return undefined; }
	}
	if (typeof input === 'object' && !(input instanceof Uint8Array)) return input as JSONValue;
	if (typeof input === 'number' || typeof input === 'boolean') return input;
	return undefined;
}

/** One step of a JSON path: a string is an object key, a number is an array index. */
export type JsonPathStep = string | number;

/** The place a JSON path leads to. `parent` is null, and `key` empty, only for the root. */
export interface JsonPathTarget {
	parent: JSONValue | null;
	key: JsonPathStep;
	value: JSONValue | undefined;
	exists: boolean;
}

/**
 * Splits a JSON path (`$.key`, `$."quoted key"`, `$[0]`, in any order) into its steps.
 * The leading `$` is optional.
 *
 * @param path The JSON path string
 * @returns The steps, empty for the root, or null if any part of the path cannot be read
 */
export function parseJsonPath(path: string): JsonPathStep[] | null {
	if (!path) return null;

	const steps: JsonPathStep[] = [];
	let position = path.startsWith('$') ? 1 : 0;
	while (position < path.length) {
		const parsed = path[position] === '.' ? parseKeyStep(path, position + 1)
			: path[position] === '[' ? parseIndexStep(path, position + 1)
			: null;
		if (parsed === null) return null;
		steps.push(parsed.step);
		position = parsed.end;
	}
	return steps;
}

/** Reads the key that starts at `start`, just after its dot. */
function parseKeyStep(path: string, start: number): { step: string; end: number } | null {
	if (path[start] === '"') {
		const endQuote = path.indexOf('"', start + 1);
		return endQuote === -1 ? null : { step: path.substring(start + 1, endQuote), end: endQuote + 1 };
	}
	const match = path.substring(start).match(/^[^[.\s]+/);
	return match && { step: match[0], end: start + match[0].length };
}

/** Reads the index that starts at `start`, just after its opening bracket. */
function parseIndexStep(path: string, start: number): { step: number; end: number } | null {
	const endBracket = path.indexOf(']', start);
	if (endBracket === -1) return null;
	const index = parseInt(path.substring(start, endBracket).trim(), 10);
	return Number.isInteger(index) && index >= 0 ? { step: index, end: endBracket + 1 } : null;
}

/** Whether `container` is of the kind `step` goes into: an array for an index, an object for a key. */
function acceptsStep(container: JSONValue, step: JsonPathStep): boolean {
	return typeof container === 'object' && container !== null && Array.isArray(container) === (typeof step === 'number');
}

/** The member of `container` at `step`, or undefined when it has none. Inherited properties are not members. */
function readJsonMember(container: JSONValue, step: JsonPathStep): JSONValue | undefined {
	return Object.prototype.hasOwnProperty.call(container, step)
		? (container as Record<JsonPathStep, JSONValue>)[step]
		: undefined;
}

/**
 * Sets the member of `container` at `step`. An index past the end of an array fills the gap with nulls.
 *
 * @param container An array when `step` is an index, an object when it is a key
 */
export function writeJsonMember(container: JSONValue, step: JsonPathStep, value: JSONValue): void {
	if (Array.isArray(container)) {
		const index = step as number;
		// NOTE: no limit on the padding, so `$[1000000000]` can exhaust memory; if paths ever come from
		// untrusted input, refuse an index too far past the end here.
		while (container.length < index) container.push(null);
		container[index] = value;
	} else if (step === '__proto__') {
		// A plain assignment would set the prototype and lose the key
		Object.defineProperty(container, step, { value, writable: true, enumerable: true, configurable: true });
	} else {
		(container as Record<string, JSONValue>)[step] = value;
	}
}

/**
 * Finds the place a JSON path leads to, for reading or for modification.
 *
 * A value that is present is never replaced on the way: a step that meets a scalar, a JSON
 * null or a container of the other kind ends the search.
 *
 * @param data The JSON data structure to traverse; written into only with `createParents`
 * @param path The JSON path string
 * @param createParents Whether to create the missing levels before the last step
 * @returns The place, or null if the path cannot be read or its parent cannot be reached.
 *   `data` is then unchanged.
 */
export function resolveJsonPathForModify(
	data: JSONValue,
	path: string,
	createParents: boolean = false
): JsonPathTarget | null {
	const steps = parseJsonPath(path);
	if (steps === null) return null;
	if (steps.length === 0) return { parent: null, key: '', value: data, exists: true };

	const lastIndex = steps.length - 1;
	let parent = data;
	for (let i = 0; i < lastIndex; i++) {
		if (!acceptsStep(parent, steps[i])) return null;
		let child = readJsonMember(parent, steps[i]);
		if (child === undefined) {
			if (!createParents) return null;
			child = typeof steps[i + 1] === 'number' ? [] : {};
			writeJsonMember(parent, steps[i], child);
		}
		parent = child;
	}

	const key = steps[lastIndex];
	if (!acceptsStep(parent, key)) return null;
	const value = readJsonMember(parent, key);
	return { parent, key, value, exists: value !== undefined };
}

/**
 * Converts an SQL value to a JSON-compatible value for insertion or modification
 *
 * Handles type conversion for SQL types that don't directly map to JSON:
 * - BigInt: Converts to number if in safe range, otherwise to string
 * - Blob: Converts to null as blobs can't be represented in JSON
 * - NaN/Infinity: Converts to null
 *
 * A string stays a string, whatever it spells: a value of type JSON is already an object,
 * array or scalar when a function runs, so text that parses as JSON is still text.
 *
 * An object is returned by reference. It can be a cell of a stored row or a constant shared
 * by all rows, so a caller that writes into the result must copy it (`deepCopyJson`).
 *
 * @param value The SQL value to convert
 * @returns A JSON-compatible value
 */
export function prepareJsonValue(value: SqlValue): JSONValue {
	if (typeof value === 'bigint') {
		if (value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER) {
			return Number(value);
		}
		return value.toString();
	}
	if (value instanceof Uint8Array) {
		return null;
	}
	if (typeof value === 'number' && !Number.isFinite(value)) {
		return null;
	}
	return value;
}

/**
 * Creates a deep copy of JSON-compatible data
 *
 * @param data The data to copy
 * @returns A deep copy of the input data
 */
export function deepCopyJson(data: JSONValue): JSONValue {
	if (data === null || typeof data !== 'object') {
		return data;
	}
	if (Array.isArray(data)) {
		return data.map(deepCopyJson);
	}
	// `fromEntries` defines each key; assigning `copy['__proto__']` would set the prototype and lose the key
	return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, deepCopyJson(value)]));
}

/**
 * Determines the SQLite JSON type name for a JavaScript value
 *
 * @param value The value to check
 * @returns The SQLite JSON type name ('null', 'true', 'false', 'integer', 'real', 'text', 'array', 'object')
 */
export function getJsonType(value: JSONValue): string {
	if (value === null) return 'null';
	switch (typeof value) {
		case 'boolean': return value ? 'true' : 'false';
		case 'number': return Number.isInteger(value) ? 'integer' : 'real';
		case 'string': return 'text';
		case 'object':
			if (Array.isArray(value)) return 'array';
			return 'object';
		default: return 'null';
	}
}

/**
 * Evaluates a simple JSON path against data
 *
 * A simplified version of path evaluation that handles basic paths
 * but doesn't support all features of resolveJsonPathForModify.
 *
 * @param data The JSON data to query
 * @param path The path to evaluate
 * @returns The value at the path or undefined if not found
 */
export function evaluateJsonPathBasic(data: JSONValue, path: string): JSONValue | undefined {
	if (!path || path === '$') return data;

	const parts = path.startsWith('$.') ? path.substring(2).split('.') :
					path.startsWith('$') ? path.substring(1).split('.') :
					path.split('.');

	let current = data;
	for (const part of parts) {
		if (current === null || current === undefined) return undefined;

		const arrayMatch = part.match(/^\s*\[(\d+)\]\s*$/);
		if (arrayMatch) {
			const index = parseInt(arrayMatch[1], 10);
			if (Array.isArray(current) && index >= 0 && index < current.length) {
				current = current[index];
			} else {
				return undefined;
			}
		} else if (typeof current === 'object' && current !== null && !Array.isArray(current) && Object.prototype.hasOwnProperty.call(current, part)) {
			current = (current as Record<string, JSONValue>)[part];
		} else {
			return undefined;
		}
	}
	return current;
}
