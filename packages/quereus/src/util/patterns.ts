import { createLogger } from '../common/logger.js';

const log = createLogger('util:patterns');
const errorLog = log.extend('error');

/**
 * A compiled pattern matcher: given some text, returns whether it matches the
 * pattern the matcher was compiled from. Parsing the pattern happens once; the
 * returned closure is cheap to call per row.
 */
export type PatternMatcher = (text: string) => boolean;

/** Matcher for an invalid GLOB pattern — matches nothing. */
const NEVER_MATCH: PatternMatcher = () => false;

/**
 * Small bounded (LRU) cap for each compiled-pattern cache. A workload with many
 * distinct patterns evicts the least-recently-used entry rather than growing
 * the cache unboundedly.
 *
 * NOTE: 256 is an untuned guess. If a real workload thrashes distinct patterns
 * (cache-miss rate stays high), raise the cap or make it configurable.
 */
const PATTERN_CACHE_CAP = 256;

/**
 * Wrap a `compile` function with a bounded LRU cache so the same pattern string
 * is compiled at most once (until evicted). A `Map` preserves insertion order,
 * which gives a cheap LRU: on a hit re-insert the key to mark it most-recently
 * used; on overflow evict the oldest (first) key.
 *
 * NOTE: the cache key is the pattern string alone. LIKE and GLOB each get their
 * own cache (via separate `memoizeCompile` calls) so identical strings in the
 * two different pattern languages never collide. If LIKE `ESCAPE` or
 * case-insensitive matching is ever added, the escape char / case-fold flag
 * MUST become part of the key (or key each variant into its own cache), else
 * compiled matchers will collide across those variants.
 */
function memoizeCompile(compile: (pattern: string) => PatternMatcher): (pattern: string) => PatternMatcher {
	const cache = new Map<string, PatternMatcher>();
	return (pattern: string): PatternMatcher => {
		const cached = cache.get(pattern);
		if (cached !== undefined) {
			// Mark most-recently-used.
			cache.delete(pattern);
			cache.set(pattern, cached);
			return cached;
		}
		const matcher = compile(pattern);
		cache.set(pattern, matcher);
		if (cache.size > PATTERN_CACHE_CAP) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		return matcher;
	};
}

/** `%` in LIKE, `*` in GLOB: any number of characters. Everything else in a pattern matches exactly one. */
const RUN_WILDCARD = { kind: 'run' } as const;

/** `_` in LIKE, `?` in GLOB. */
const ANY_CHARACTER = { kind: 'any' } as const;

type LiteralElement = { readonly kind: 'literal'; readonly codePoint: number };

/** Inclusive at both ends; a single member has `low === high`. */
type CodePointRange = { readonly low: number; readonly high: number };

type CharacterClass = { readonly kind: 'class'; readonly negated: boolean; readonly ranges: readonly CodePointRange[] };

/** A pattern element that matches exactly one character (code point). */
type CharacterElement = typeof ANY_CHARACTER | LiteralElement | CharacterClass;

type PatternElement = typeof RUN_WILDCARD | CharacterElement;

const NOT_FOUND = -1;

/**
 * The elements between two run wildcards, or between one and an end of the
 * pattern: a fixed number of code points. Positions are UTF-16 offsets on a code
 * point boundary.
 */
interface Segment {
	/** End of the match that begins exactly at `start`, or `NOT_FOUND`. */
	matchAt(text: string, start: number): number;
	/** End of the first match that begins at or after `from`, or `NOT_FOUND`. */
	findFrom(text: string, from: number): number;
	/** Whether the segment matches the end of the text without beginning before `from`. */
	matchesEnd(text: string, from: number): boolean;
}

function literalElement(char: string): LiteralElement {
	return { kind: 'literal', codePoint: char.codePointAt(0)! };
}

function parseLike(pattern: string): PatternElement[] {
	return Array.from(pattern, char => {
		switch (char) {
			case '%': return RUN_WILDCARD;
			case '_': return ANY_CHARACTER;
			default: return literalElement(char);
		}
	});
}

/** Returns undefined if a character class holds a reversed range such as `[z-a]`. */
function parseGlob(pattern: string): PatternElement[] | undefined {
	const chars = [...pattern];
	const lastBracket = chars.lastIndexOf(']');
	const elements: PatternElement[] = [];
	let i = 0;
	while (i < chars.length) {
		const char = chars[i++];
		if (char === '*') {
			elements.push(RUN_WILDCARD);
		} else if (char === '?') {
			elements.push(ANY_CHARACTER);
		} else if (char === '[') {
			const negated = chars[i] === '^';
			const firstMember = negated ? i + 1 : i;
			// A `]` in the first member's place is a member, so the closing one comes later.
			if (lastBracket <= firstMember) {
				elements.push(literalElement(char)); // unclosed: an ordinary `[`
				continue;
			}
			const close = chars.indexOf(']', firstMember + 1);
			const ranges = parseClassMembers(chars.slice(firstMember, close));
			if (ranges === undefined) return undefined;
			elements.push({ kind: 'class', negated, ranges });
			i = close + 1;
		} else {
			elements.push(literalElement(char));
		}
	}
	return elements;
}

/**
 * Reads class members left to right. A `-` between two members makes a range; a
 * `-` anywhere else is a member itself. Returns undefined for a reversed range.
 */
function parseClassMembers(members: readonly string[]): CodePointRange[] | undefined {
	const ranges: CodePointRange[] = [];
	let i = 0;
	while (i < members.length) {
		const isRange = i + 2 < members.length && members[i + 1] === '-';
		const low = members[i].codePointAt(0)!;
		const high = isRange ? members[i + 2].codePointAt(0)! : low;
		if (low > high) return undefined;
		ranges.push({ low, high });
		i += isRange ? 3 : 1;
	}
	return ranges;
}

/** Always returns one more list than there are run wildcards; any of them may be empty. */
function splitAtRunWildcards(elements: readonly PatternElement[]): CharacterElement[][] {
	let current: CharacterElement[] = [];
	const parts = [current];
	for (const element of elements) {
		if (element.kind === 'run') {
			current = [];
			parts.push(current);
		} else {
			current.push(element);
		}
	}
	return parts;
}

function createSegment(elements: readonly CharacterElement[]): Segment {
	const word = literalWord(elements);
	return word === undefined ? characterSegment(elements) : wordSegment(word);
}

/** The text a segment spells, or undefined if string searches cannot stand in for matching by code point. */
function literalWord(elements: readonly CharacterElement[]): string | undefined {
	let word = '';
	for (const element of elements) {
		if (element.kind !== 'literal') return undefined;
		word += String.fromCodePoint(element.codePoint);
	}
	// String searches compare UTF-16 units, so an unpaired surrogate would match half of a character.
	return /[\ud800-\udfff]/u.test(word) ? undefined : word;
}

function wordSegment(word: string): Segment {
	return {
		matchAt: (text, start) => text.startsWith(word, start) ? start + word.length : NOT_FOUND,
		findFrom: (text, from) => {
			const start = text.indexOf(word, from);
			return start < 0 ? NOT_FOUND : start + word.length;
		},
		matchesEnd: (text, from) => text.length - word.length >= from && text.endsWith(word),
	};
}

function characterSegment(elements: readonly CharacterElement[]): Segment {
	const matchAt = (text: string, start: number): number => matchCharacters(elements, text, start);
	return {
		matchAt,
		findFrom: (text, from) => {
			// NOTE: accepted tradeoff — tries every character as a start, which is slower than a regular
			// expression for a pattern such as `%zz_%` over a long text; kept for simplicity. If such patterns
			// show up in profiles, jump between candidates with `indexOf` on the segment's literal beginning.
			let start = from;
			while (start < text.length) {
				const codePoint = text.codePointAt(start)!;
				// Most starts fail on the first element; testing it here saves them the call.
				if (matchesCharacter(elements[0], codePoint)) {
					const end = matchAt(text, start);
					if (end !== NOT_FOUND) return end;
				}
				start += codePointLength(codePoint);
			}
			return NOT_FOUND;
		},
		matchesEnd: (text, from) => {
			const start = stepBack(text, elements.length);
			return start >= from && matchAt(text, start) !== NOT_FOUND;
		},
	};
}

function matchCharacters(elements: readonly CharacterElement[], text: string, start: number): number {
	let position = start;
	for (const element of elements) {
		if (position >= text.length) return NOT_FOUND;
		const codePoint = text.codePointAt(position)!;
		if (!matchesCharacter(element, codePoint)) return NOT_FOUND;
		position += codePointLength(codePoint);
	}
	return position;
}

function matchesCharacter(element: CharacterElement, codePoint: number): boolean {
	switch (element.kind) {
		case 'any': return true;
		case 'literal': return element.codePoint === codePoint;
		case 'class': return isInRanges(element.ranges, codePoint) !== element.negated;
	}
}

function isInRanges(ranges: readonly CodePointRange[], codePoint: number): boolean {
	for (const { low, high } of ranges) {
		if (codePoint >= low && codePoint <= high) return true;
	}
	return false;
}

/** UTF-16 units a code point takes in a string. */
function codePointLength(codePoint: number): number {
	return codePoint > 0xffff ? 2 : 1;
}

/** Offset of the last `count` code points of the text, or `NOT_FOUND` if it has fewer. */
function stepBack(text: string, count: number): number {
	let position = text.length;
	for (let i = 0; i < count; i++) {
		if (position === 0) return NOT_FOUND;
		const endsInPair = position > 1 && text.codePointAt(position - 2)! > 0xffff;
		position -= endsInPair ? 2 : 1;
	}
	return position;
}

/**
 * Builds the matcher both pattern languages share. Each middle segment takes the
 * first place it is found, which never has to be reconsidered: the run wildcard
 * after it can absorb whatever a later place would have skipped. So the time is
 * at most proportional to text length times pattern length, where a backtracking
 * regular expression takes exponential time in the number of wildcards.
 */
function createMatcher(elements: readonly PatternElement[]): PatternMatcher {
	const parts = splitAtRunWildcards(elements);
	const first = createSegment(parts[0]);
	if (parts.length === 1) return text => first.matchAt(text, 0) === text.length;

	const last = createSegment(parts[parts.length - 1]);
	const middle = parts.slice(1, -1).filter(part => part.length > 0).map(createSegment);
	return text => {
		let position = first.matchAt(text, 0);
		for (const segment of middle) {
			if (position === NOT_FOUND) return false;
			position = segment.findFrom(text, position);
		}
		return position !== NOT_FOUND && last.matchesEnd(text, position);
	};
}

/**
 * Compile a SQL LIKE pattern into a matcher.
 * Supports SQL LIKE patterns:
 * - % matches any sequence of characters (including empty sequence)
 * - _ matches any single character
 * Every other character matches itself.
 */
function compileLike(pattern: string): PatternMatcher {
	return createMatcher(parseLike(pattern));
}

/**
 * Compile a SQL GLOB pattern into a matcher.
 * Supports SQL GLOB patterns:
 * - * matches any sequence of characters (including empty sequence)
 * - ? matches any single character
 * - [abc], [a-c], [^abc] match one character in, or not in, a class
 */
function compileGlob(pattern: string): PatternMatcher {
	const elements = parseGlob(pattern);
	if (elements === undefined) {
		errorLog('Invalid GLOB pattern, a character class holds a reversed range: %s', pattern);
		return NEVER_MATCH;
	}
	return createMatcher(elements);
}

/**
 * Compile (memoized) a LIKE pattern into a reusable matcher. Prefer this over
 * {@link simpleLike} when matching many texts against a pattern that is known
 * once (e.g. a literal-constant pattern captured at emit time): compile once,
 * call the returned matcher per row.
 */
export const compileLikeMatcher = memoizeCompile(compileLike);

/**
 * Compile (memoized) a GLOB pattern into a reusable matcher. See
 * {@link compileLikeMatcher}.
 */
export const compileGlobMatcher = memoizeCompile(compileGlob);

/**
 * Simple LIKE pattern matching. Compilation is memoized, so repeated calls with
 * the same pattern reuse a single compiled matcher.
 *
 * @param pattern The LIKE pattern
 * @param text The text to match against
 * @returns true if the text matches the pattern, false otherwise
 */
export function simpleLike(pattern: string, text: string): boolean {
	return compileLikeMatcher(pattern)(text);
}

/**
 * Simple GLOB pattern matching. Compilation is memoized, so repeated calls with
 * the same pattern reuse a single compiled matcher.
 *
 * @param pattern The GLOB pattern
 * @param text The text to match against
 * @returns true if the text matches the pattern, false otherwise
 */
export function simpleGlob(pattern: string, text: string): boolean {
	return compileGlobMatcher(pattern)(text);
}
