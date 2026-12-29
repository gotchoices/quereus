// The pure half of the release guard's second check: whether `BUILTIN_SEMANTICS_EDITION` was
// raised since the last release. It takes the two texts of the file that declares the constant,
// so `semantics-edition.test.mjs` can call it without git. `release-guard.js` does the rest.

/** The edition `source` declares, or undefined when it declares none that can be read. */
function readEdition(source) {
	const match = /^export const BUILTIN_SEMANTICS_EDITION = (\d+);/m.exec(source);
	return match ? Number(match[1]) : undefined;
}

/** The `N: …` lines of the constant's history comment, as `{ edition, text }`. */
function readHistory(source) {
	return [...source.matchAll(/^ \* +(\d+): (.+)$/gm)]
		.map(([, edition, text]) => ({ edition: Number(edition), text: `${edition}: ${text.trim()}` }));
}

/**
 * Compares the edition at the last release with the one in the working tree.
 *
 * `previousSource` is null when the last release has no such file. The result's `status` is:
 * - `unreadable`: the working tree declares no edition
 * - `no-baseline`: the last release has no file, or one that declares no edition
 * - `raised` (with the history lines added since), `equal` or `lowered`
 */
function compareEditions(previousSource, currentSource) {
	const current = readEdition(currentSource);
	const previous = previousSource === null ? undefined : readEdition(previousSource);
	if (current === undefined) return { status: 'unreadable', previous };
	if (previous === undefined) return { status: 'no-baseline', current };
	if (current < previous) return { status: 'lowered', previous, current };
	if (current === previous) return { status: 'equal', previous, current };
	const history = readHistory(currentSource)
		.filter(({ edition }) => edition > previous && edition <= current)
		.map(({ text }) => text);
	return { status: 'raised', previous, current, history };
}

module.exports = { compareEditions };
