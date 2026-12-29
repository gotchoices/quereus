import type { SqlValue } from '../common/types.js';
import { PhysicalType, type LogicalType, compareNulls } from './logical-type.js';
import { BINARY_COLLATION, compareNumericTotal } from '../util/comparison.js';
import { canonicalizeInteger } from '../util/numeric-canonical.js';
import { Temporal } from 'temporal-polyfill';

/** A time zone annotation (RFC 9557): bracketed with no `=`. Calendar and other tagged annotations always have one. */
const ZONE_ANNOTATION = /\[!?[^=\]]*\]/;

/** A sign ahead of any annotation. Text with no date has no other use for one, so it marks a UTC offset. */
const SIGN_BEFORE_ANNOTATION = /^[^[]*[+-]/;

/**
 * Parse any string ISO datetime form into a UTC PlainDateTime — the canonical
 * stored shape for DATETIME values. Zone-bearing inputs ([zone] annotation,
 * `Z` suffix, or `±HH:MM` offset) are converted to UTC through the instant they
 * name; bare ISO datetimes are treated as already-UTC wall-clock.
 *
 * Throws on a [zone] annotation that names no instant, rather than storing its
 * local reading. An offset alongside the annotation is deliberately enough:
 * `-05:00[Nowhere/Fake]` and the contradictory `-08:00[America/New_York]` both
 * fall to `Instant.from`, which takes the offset and ignores the annotation.
 */
export function parseDateTimeStringToUtcPlain(v: string): Temporal.PlainDateTime {
	// ZonedDateTime first — requires explicit [zone], so the match is unambiguous.
	// Through the instant, which also drops any calendar annotation.
	try { return Temporal.ZonedDateTime.from(v).toInstant().toZonedDateTimeISO('UTC').toPlainDateTime(); } catch { /* fall through */ }
	// Instant.from handles `Z` suffix and bare offsets like `+00:00`.
	try { return Temporal.Instant.from(v).toZonedDateTimeISO('UTC').toPlainDateTime(); } catch { /* fall through */ }
	if (ZONE_ANNOTATION.test(v)) throw new RangeError('time zone annotation does not resolve to an instant');
	// Bare PlainDateTime (no zone/offset) — assume UTC wall-clock.
	return Temporal.PlainDateTime.from(v).withCalendar('iso8601');
}

/**
 * Parse TIME input: a datetime in any form the helper above accepts, or bare
 * time-only text. Without a date a named zone has no offset to apply, so
 * time-only text carrying a zone is refused. An offset is refused too, so that
 * one rule covers both.
 */
export function parseTimeStringToUtcPlain(v: string): Temporal.PlainTime {
	try { return parseDateTimeStringToUtcPlain(v).toPlainTime(); } catch { /* fall through */ }
	if (ZONE_ANNOTATION.test(v) || SIGN_BEFORE_ANNOTATION.test(v)) throw new RangeError('not a datetime or a bare time');
	return Temporal.PlainTime.from(v);
}

/** `validate` for a string temporal type whose text form goes through `parseText`. */
const validatesAs = (parseText: (text: string) => unknown) => (v: SqlValue): boolean => {
	if (v === null) return true;
	if (typeof v !== 'string') return false;
	try {
		parseText(v);
		return true;
	} catch {
		return false;
	}
};

/**
 * `normalizeComparand` for a type whose text form goes through `parseText`, the same
 * function its `parse` uses, so that a write and a comparison cannot drift.
 *
 * NOTE: a text operand that differs per row (`text_col = dt_col`) parses per row, and the
 * memo in `comparandConverter` cannot help: 23-32 us per row for DATETIME where a scan with
 * no parse costs about 1.4 us, because its parser throws its way through up to three
 * attempts. DATE, TIME and DATETIME measured alike side by side: 67-75 us per row against
 * 2-3 us with no parse (5,000 rows, median of 5 runs). If that shows up as slow, return early
 * on text already in the canonical spelling.
 */
const normalizesTextAs = (parseText: (text: string) => SqlValue) => (v: SqlValue): SqlValue => {
	if (typeof v !== 'string') return v;
	try {
		return parseText(v);
	} catch {
		// Not a failure: text the type rejects is a legal operand, compared as text.
		return v;
	}
};

const dateFromText = (text: string): string => parseDateTimeStringToUtcPlain(text).toPlainDate().toString();

const timeFromText = (text: string): string => parseTimeStringToUtcPlain(text).toString();

const dateTimeFromText = (text: string): string => parseDateTimeStringToUtcPlain(text).toString();

/** Blank text is NULL, the same as INTEGER. Otherwise see {@link TIMESTAMP_TYPE}. */
const timestampFromText = (text: string): number | bigint | null => {
	const trimmed = text.trim();
	if (trimmed === '') return null;
	// Integer-shaped string → that integer verbatim (no unit interpretation).
	// Past 2^53 rebuild from the digit string, not the rounded number — same
	// safe-integer boundary as INTEGER_TYPE.parse.
	if (/^[+-]?\d+$/.test(trimmed)) {
		const parsed = Number(trimmed);
		if (Number.isSafeInteger(parsed)) return parsed;
		return canonicalizeInteger(BigInt(trimmed[0] === '+' ? trimmed.slice(1) : trimmed));
	}
	// ISO 8601 datetime string → epoch milliseconds. Bare datetimes are
	// treated as UTC wall-clock; offset/zone-bearing inputs convert to UTC —
	// same canonicalization DATE / DATETIME apply.
	return parseDateTimeStringToUtcPlain(trimmed).toZonedDateTime('UTC').epochMilliseconds;
};

/**
 * The date a `date_bucket` constant names and the day after it, for `bucketBounds`, or
 * undefined to decline the range rewrite.
 *
 * Only a bare date qualifies. By the time the rewrite reads the constant, comparison
 * coercion has folded all text a write accepts to a bare date, so anything else is text a
 * write rejects, which compares as text and equals no date. `PlainDate.from` still accepts
 * some of it (`'2020-01-01[Mars/Base]'`), and bounds from that would match rows the
 * comparison does not.
 */
const bareDateBucket = (kind: string, value: SqlValue): { date: string; next: string } | undefined => {
	if (kind !== 'date_bucket' || typeof value !== 'string') return undefined;
	try {
		const date = Temporal.PlainDate.from(value);
		if (date.toString() !== value) return undefined;
		return { date: value, next: date.add({ days: 1 }).toString() };
	} catch {
		return undefined;
	}
};

/**
 * DATE type - stores ISO 8601 date strings (YYYY-MM-DD)
 * Text input parses as a datetime, so the stored date is the UTC date
 */
export const DATE_TYPE: LogicalType = {
	name: 'DATE',
	physicalType: PhysicalType.TEXT,
	isTemporal: true,

	validate: validatesAs(parseDateTimeStringToUtcPlain),

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'string') {
			try {
				return dateFromText(v);
			} catch (e) {
				throw new TypeError(`Cannot convert '${v}' to DATE: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (typeof v === 'number') {
			// Unix timestamp (milliseconds)
			const instant = Temporal.Instant.fromEpochMilliseconds(v);
			return instant.toZonedDateTimeISO('UTC').toPlainDate().toString();
		}
		throw new TypeError(`Cannot convert ${typeof v} to DATE`);
	},

	normalizeComparand: normalizesTextAs(dateFromText),

	compare: (a, b) => compareNulls(a, b) ?? BINARY_COLLATION(a as string, b as string),

	supportedCollations: [],

	bucketBounds: (kind, value) => {
		const bucket = bareDateBucket(kind, value);
		return bucket && { lowerInclusive: bucket.date, upperExclusive: bucket.next };
	},
};

/**
 * TIME type - stores ISO 8601 time strings (HH:MM:SS or HH:MM:SS.sss)
 * Datetime text stores its UTC time; time-only text must be bare
 */
export const TIME_TYPE: LogicalType = {
	name: 'TIME',
	physicalType: PhysicalType.TEXT,
	isTemporal: true,

	validate: validatesAs(parseTimeStringToUtcPlain),

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'string') {
			try {
				return timeFromText(v); // ISO 8601 format: HH:MM:SS or HH:MM:SS.sss
			} catch (e) {
				throw new TypeError(`Cannot convert '${v}' to TIME: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (typeof v === 'number') {
			if (v < 0 || !Number.isFinite(v)) {
				throw new TypeError(`Cannot convert '${v}' to TIME: value must be a non-negative finite number of seconds`);
			}
			// Convert to total milliseconds for clean integer arithmetic (avoids carry bugs)
			const totalMs = Math.round(v * 1000);
			const hours = Math.floor(totalMs / 3600_000) % 24;
			const minutes = Math.floor((totalMs % 3600_000) / 60_000);
			const seconds = Math.floor((totalMs % 60_000) / 1000);
			const milliseconds = totalMs % 1000;
			const time = new Temporal.PlainTime(hours, minutes, seconds, milliseconds);
			return time.toString();
		}
		throw new TypeError(`Cannot convert ${typeof v} to TIME`);
	},

	normalizeComparand: normalizesTextAs(timeFromText),

	compare: (a, b) => compareNulls(a, b) ?? BINARY_COLLATION(a as string, b as string),

	supportedCollations: [],
};

/**
 * DATETIME type - stores ISO 8601 datetime strings in bare UTC (YYYY-MM-DDTHH:MM:SS)
 * Uses Temporal.PlainDateTime for validation and parsing
 */
export const DATETIME_TYPE: LogicalType = {
	name: 'DATETIME',
	physicalType: PhysicalType.TEXT,
	isTemporal: true,

	validate: validatesAs(parseDateTimeStringToUtcPlain),

	parse: (v) => {
		if (v === null) return null;
		if (typeof v === 'string') {
			try {
				return dateTimeFromText(v);
			} catch (e) {
				throw new TypeError(`Cannot convert '${v}' to DATETIME: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (typeof v === 'number') {
			// Unix timestamp (milliseconds) — canonicalize to bare PlainDateTime in UTC.
			const instant = Temporal.Instant.fromEpochMilliseconds(v);
			return instant.toZonedDateTimeISO('UTC').toPlainDateTime().toString();
		}
		throw new TypeError(`Cannot convert ${typeof v} to DATETIME`);
	},

	normalizeComparand: normalizesTextAs(dateTimeFromText),

	compare: (a, b) => compareNulls(a, b) ?? BINARY_COLLATION(a as string, b as string),

	supportedCollations: [],

	bucketBounds: (kind, value) => {
		const bucket = bareDateBucket(kind, value);
		// Express bounds in the column's value space (ISO datetime strings, midnight UTC).
		return bucket && {
			lowerInclusive: `${bucket.date}T00:00:00`,
			upperExclusive: `${bucket.next}T00:00:00`,
		};
	},
};

/**
 * TIMESTAMP type - an integer instant (signed 64-bit epoch value).
 *
 * The stored value is an integer whose unit the engine does not reinterpret:
 * an integer written to a TIMESTAMP column reads back exactly as written. Only
 * the string→integer direction pins a unit — an ISO 8601 datetime string
 * parses to epoch MILLISECONDS, matching the epoch-ms convention DATE and
 * DATETIME already use for their numeric inputs
 * (`Temporal.Instant.fromEpochMilliseconds`).
 */
export const TIMESTAMP_TYPE: LogicalType = {
	name: 'TIMESTAMP',
	physicalType: PhysicalType.INTEGER,
	isTemporal: true,

	validate: (v) => {
		if (v === null) return true;
		if (typeof v === 'bigint') return true;
		if (typeof v === 'number') return Number.isInteger(v);
		return false;
	},

	parse: (v) => {
		if (v === null) return null;
		// TIMESTAMP's value space is the integer domain (physicalType INTEGER), so its
		// arms canonicalize exactly like INTEGER_TYPE.parse: a safe-range bigint narrows
		// to number, a whole number past the boundary widens to an exact bigint (R1,
		// util/numeric-canonical.ts).
		if (typeof v === 'bigint') return canonicalizeInteger(v);
		if (typeof v === 'number') {
			if (!Number.isInteger(v)) {
				throw new TypeError(`Cannot convert non-integer number '${v}' to TIMESTAMP`);
			}
			return canonicalizeInteger(v);
		}
		if (typeof v === 'string') {
			try {
				return timestampFromText(v);
			} catch (e) {
				throw new TypeError(`Cannot convert '${v}' to TIMESTAMP: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		throw new TypeError(`Cannot convert ${typeof v} to TIMESTAMP`);
	},

	normalizeComparand: normalizesTextAs(timestampFromText),

	// NOTE: deliberately NOT `isNumeric`. TIMESTAMP is an instant, not a number —
	// `abs(ts)` / `round(ts)` should not typecheck on it. The cost is that
	// `sharesSeekKeySpace(TIMESTAMP, INTEGER)` is false, so a key-set seek or
	// index-nested-loop join keyed by an INTEGER-typed expression against a
	// TIMESTAMP column declines and falls back to a scan — conservative, never a
	// wrong answer. If that decline ever shows up as a real plan regression, add
	// TIMESTAMP to `isSeekKeySpaceNumeric` (its compare already ranks mixed
	// number/bigint by exact value, which is the predicate's requirement) rather
	// than flipping `isNumeric`.
	//
	// Integer storage order IS the semantic order (no semanticOrdering flag), so this
	// runs the engine's shared numeric order: mixed number/bigint by exact mathematical
	// value. Its NaN arm is inert here — validate admits only integers — but sharing one
	// comparator is what keeps the typed and storage-class orderings from drifting apart.
	compare: (a, b) => {
		const nullCmp = compareNulls(a, b);
		if (nullCmp !== undefined) return nullCmp;
		return compareNumericTotal(a as number | bigint, b as number | bigint);
	},

	supportedCollations: [],
};

/** Singular unit spellings, each of which also takes a plural `s`, and the duration field each one
 *  adds to. A spelling must come before any shorter one it starts with (`minute`, then `min`):
 *  the first that matches is taken. */
const DURATION_UNIT_FIELDS = {
	year: 'years',
	month: 'months',
	week: 'weeks',
	day: 'days',
	hour: 'hours',
	hr: 'hours',
	minute: 'minutes',
	min: 'minutes',
	second: 'seconds',
	sec: 'seconds',
} as const satisfies Record<string, keyof Temporal.DurationLike>;

type DurationUnit = keyof typeof DURATION_UNIT_FIELDS;

/** One number and its unit. A period may end the unit, but not directly before a digit:
 *  in `5 min.30 sec` it could as well start the number `.30`. */
const DURATION_PART = `(\\d+(?:\\.\\d+)?)\\s*(${Object.keys(DURATION_UNIT_FIELDS).join('|')})s?(?:\\.(?!\\d))?`;

/** What may stand between two parts: white space, a comma, `and`, or nothing. */
const DURATION_SEPARATOR = '\\s*(?:,\\s*)?(?:and\\s*)?';

const DURATION_PART_PATTERN = new RegExp(DURATION_PART, 'g');
const DURATION_TEXT_PATTERN = new RegExp(`^[+-]?\\s*${DURATION_PART}(?:${DURATION_SEPARATOR}${DURATION_PART})*$`);

/**
 * Parse human-readable duration strings into Temporal.Duration.
 * Supports formats like "1 hour", "30 minutes", "2 days 3 hours"; a leading `-` negates every part.
 * Returns null unless the whole text is understood: a value stored from only the understood parts
 * would be a valid duration, so nothing could find it afterwards.
 */
function parseHumanReadableDuration(input: string): Temporal.Duration | null {
	const normalized = input.trim().toLowerCase();
	if (!DURATION_TEXT_PATTERN.test(normalized)) return null;

	const components: Temporal.DurationLike = {};
	for (const [, amount, unit] of normalized.matchAll(DURATION_PART_PATTERN)) {
		const field = DURATION_UNIT_FIELDS[unit as DurationUnit];
		components[field] = (components[field] ?? 0) + parseFloat(amount);
	}

	try {
		const duration = Temporal.Duration.from(components);
		return normalized.startsWith('-') ? duration.negated() : duration;
	} catch {
		// Temporal takes no fractional or out-of-range fields.
		return null;
	}
}

/**
 * Total elapsed seconds of an ISO 8601 duration string, resolving calendar units
 * (years/months/weeks) against a fixed reference date so the mapping is total and
 * deterministic engine-wide. This single helper backs both `TIMESPAN_TYPE.compare`
 * and `TIMESPAN_TYPE.groupKey`, so ordering and hash-grouping identity can never
 * disagree on the reference date. Returns undefined for unparseable input.
 */
function timespanTotalSeconds(v: string): number | undefined {
	try {
		const duration = Temporal.Duration.from(v);
		// Reference date resolves calendar units (months/years have no fixed length)
		const referenceDate = Temporal.PlainDate.from('2024-01-01');
		return duration.total({ unit: 'seconds', relativeTo: referenceDate });
	} catch {
		return undefined;
	}
}

/**
 * TIMESPAN type - stores ISO 8601 duration strings
 * Uses Temporal.Duration for validation and parsing
 */
export const TIMESPAN_TYPE: LogicalType = {
	name: 'TIMESPAN',
	physicalType: PhysicalType.TEXT,
	isTemporal: true,
	// Ordered by elapsed time, not by duration text: 'PT90M' < 'PT2H' though the
	// text sorts the other way. See LogicalType.semanticOrdering.
	semanticOrdering: true,

	validate: (v) => {
		if (v === null) return true;
		if (typeof v !== 'string') return false;
		try {
			Temporal.Duration.from(v);
			return true;
		} catch {
			// Try parsing human-readable format
			return parseHumanReadableDuration(v) !== null;
		}
	},

	parse: (v) => {
		if (v === null) return null;

		if (typeof v === 'number') {
			// Interpret as seconds
			const duration = Temporal.Duration.from({ seconds: v });
			return duration.toString();
		}

		if (typeof v === 'string') {
			try {
				// Try ISO 8601 first
				const duration = Temporal.Duration.from(v);
				return duration.toString();
			} catch {
				// Try human-readable format
				const duration = parseHumanReadableDuration(v);
				if (duration) return duration.toString();
				throw new TypeError(`Cannot convert '${v}' to TIMESPAN`);
			}
		}

		throw new TypeError(`Cannot convert ${typeof v} to TIMESPAN`);
	},

	compare: (a, b) => {
		const nullCmp = compareNulls(a, b);
		if (nullCmp !== undefined) return nullCmp;

		const totalA = timespanTotalSeconds(a as string);
		const totalB = timespanTotalSeconds(b as string);
		if (totalA === undefined || totalB === undefined) {
			// If parsing fails, fall back to binary string comparison
			return BINARY_COLLATION(a as string, b as string);
		}
		return totalA < totalB ? -1 : totalA > totalB ? 1 : 0;
	},

	// Hash-grouping identity representative: equal elapsed times ('PT1H' ≡ 'PT60M')
	// must key alike, so group on the total seconds compare() ranks by. Unparseable
	// values keep their raw text (compare falls back to text for those too).
	groupKey: (v) => {
		if (typeof v !== 'string') return v;
		return timespanTotalSeconds(v) ?? v;
	},

	supportedCollations: [],
};

