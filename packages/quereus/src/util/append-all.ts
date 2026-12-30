/**
 * Appends every element of `source` to `target`, in order.
 *
 * Use it instead of `target.push(...source)` wherever `source` can hold one element per
 * row: a spread passes each element as an argument on the call stack, which overflows at
 * roughly 120,000 elements with Node's default stack size.
 */
export function appendAll<T>(target: T[], source: readonly T[]): void {
	for (const item of source) target.push(item);
}
