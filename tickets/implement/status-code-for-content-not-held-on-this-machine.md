description: When a row points at large content that has not reached this machine yet, reading that content needs an error an application can recognise, different from "no such thing", "damaged" and "busy, try again". A maintainer has to choose whether that error gets a status code of its own or shares an existing one.
prereq: content-store-contract-and-table-routing
architecture: docs/errors.md
files:
  - packages/quereus/src/common/types.ts          # StatusCode enum (l.119-151); gains one member under option A only
  - packages/quereus/src/common/errors.ts         # the new error class, beside ContentCorruptError
  - packages/quereus/src/vtab/content-store.ts    # ContentLocality (type-only import); the doc comment on ContentStore.read names the new error
  - packages/quereus/src/index.ts                 # export the class on the errors line (l.22)
  - docs/errors.md                                # class bullet; under option A also a row in "Commonly Used Codes"
  - docs/module-content-store.md                  # add the error to § Errors and § What a store guarantees; remove its line from § Current limitations
difficulty: easy
needs: decision
question: Does "this machine does not hold that content yet" get a status code of its own, or share an existing code and be recognised by error class?
options:
  - A: Add status code UNAVAILABLE (31) and an error class ContentUnavailableError that carries it. → implement
  - B: Add only the class ContentUnavailableError, on the existing NOTFOUND code, recognised by class as RelationNotFoundError is. → implement
recommend: A — no existing code means it, and the documented responses to the nearest codes (retry, treat as missing) are wrong for it.
if-nothing: No deadline. The store test suite and the memory-table content store stay parked, and each storage module keeps its own error for this state.
reversible: costly — once released, callers match the number; removing or renumbering a status code needs a major release.
confidence: high — the docs define BUSY as "retry the transaction" and NOTFOUND as a missing named entity; only the name UNAVAILABLE is taste.
checked: 2026-12-11
decision: A
decided: Nathan Allan, 2026-12-12
----

Blocked category: the specification is silent on a design question of consequence. It unblocks when a maintainer picks option A or B. Both options send this ticket to `implement/`, and the body below is the complete specification for each, so no further planning is needed.

## Background, for a reader with no context

The ticket `content-store-contract-and-table-routing` lets a table row hold a short text reference to large content (a photo, a video) that the table's storage module keeps outside the row. A host program reads the content through the table's content store: `store.read(ref)` yields the bytes as a stream. On a store that spans several machines, a row can arrive by replication before the bytes it references do. A read of that reference then cannot produce the bytes. The design's rule 6 says this state is "its own answer, distinct from not found, corrupt and busy": the content exists or may exist, it is not on this machine now, and it may arrive later.

That ticket adds the error for corrupt content (`ContentCorruptError`, on the existing `StatusCode.CORRUPT`) and leaves this one out, because its status code is not settled by anything written down. The source design said the choice is the maintainer's.

## What the specification says today

- `docs/errors.md` (l.71) says the `StatusCode` enum (`packages/quereus/src/common/types.ts:119`) "mirrors SQLite's result codes". That holds for values 0 to 28; the enum already has two members SQLite does not: `SYNTAX = 29` and `UNSUPPORTED = 30`. The next free value is 31. No other file enumerates the members, so adding one changes that file and the docs only.
- `docs/errors.md` defines `BUSY` (5) as "Concurrent update conflict. Retry the transaction." and `NOTFOUND` (12) as "Table, schema, assertion, or other named entity not found."
- `docs/errors.md` and `packages/quereus/src/common/errors.ts:86-105` define `RelationNotFoundError`: it carries `NOTFOUND`, and callers are told "Match on the class or `name`, not on `code`: `StatusCode.NOTFOUND` is shared with several unrelated absent-object errors". The same bullet says consumers use that class "to conclude that 'no such row' is an observed fact rather than a failed lookup".
- `docs/errors.md` is in the Stable tier (`docs/.stability.json`), so a member added to `StatusCode` is a public name that a later release cannot remove without a major version.
- In `packages/*/src`, five sites branch on a caught error's numeric status code, and they match `BUSY`, `CONSTRAINT`, `MISMATCH` and `UNSUPPORTED` (`packages/quereus-isolation/src/isolation-module.ts:1714`, `:1724`, `:1999`; `packages/quereus/src/runtime/emit/alter-table.ts:2092`; `packages/quereus/src/vtab/rollback-states.ts:107`). Nothing in any package, tests included, compares a code with `NOTFOUND`.

## What both options share

The class, its fields and its use are the same under both; only the `code` differs.

```ts
// packages/quereus/src/common/errors.ts
import type { ContentLocality } from '../vtab/content-store.js';

/**
 * The content a reference names is not held on this machine and was not fetched: the result
 * of reading content that is on another machine, only partly here, or unknown to this
 * machine. The content may arrive later. It is not a conflict, so retrying the transaction
 * does not help, and it is not proof that the content does not exist.
 */
export class ContentUnavailableError extends QuereusError {
	readonly ref: string;
	/** What this machine knew about the content when the read gave up. Never 'here'. */
	readonly locality: Exclude<ContentLocality, 'here'>;

	constructor(ref: string, locality: Exclude<ContentLocality, 'here'>, message?: string, cause?: Error) {
		super(message ?? `Content '${ref}' is not available on this machine (${locality})`, <CODE>, cause);
		this.name = 'ContentUnavailableError';
		this.ref = ref;
		this.locality = locality;
		Object.setPrototypeOf(this, ContentUnavailableError.prototype);
	}
}
```

- `cause` is the module's own error, when it has one (a network timeout, a peer that refused). The module's detail stays there; the engine's class says only which state the caller is in.
- `locality` is the reason in a form a caller can act on, using the three values of `ContentStat.locality` other than `'here'`: `'partial'` (some bytes are here, the requested range needs bytes that are not), `'elsewhere'` (another machine is known to hold it, and it was not fetched: the caller asked for `from: 'here'`, or the wait ran out), `'unknown'` (this machine knows nothing about it: a reference from another store, content reclaimed, or content not announced yet). A caller already knows what it asked for (`from`, `waitMs`), so those are not repeated on the error.
- A store on one machine always reports `'unknown'`.
- Export the class from `packages/quereus/src/index.ts` on the existing errors line.
- In `packages/quereus/src/vtab/content-store.ts`, extend the doc comment on `ContentStore.read` with: "Bytes this machine does not hold, and did not fetch, end the read with `ContentUnavailableError`."
- In `docs/module-content-store.md`: name the class in § What a store guarantees (items D6 and U1 of the contract ticket's list) and in § Errors, and delete the line about it from § Current limitations.

## Option A: a status code of its own (recommended)

- `packages/quereus/src/common/types.ts`: add `UNAVAILABLE = 31,` after `UNSUPPORTED = 30`.
- `<CODE>` in the class is `StatusCode.UNAVAILABLE`.
- `docs/errors.md`, "Error Class Hierarchy": add the bullet

  > **`ContentUnavailableError`** — Thrown by a content store when a read names content this machine does not hold and did not fetch: content that is on another machine, only partly here, or unknown to this machine. Uses `StatusCode.UNAVAILABLE` and sets `name = 'ContentUnavailableError'`. Carries `ref` and `locality` (`'partial'`, `'elsewhere'` or `'unknown'`); the storage module's own error, if any, is the `cause`. The content may arrive later, so a caller shows a placeholder or reads again later. It is not a write conflict and retrying the transaction does not help. Experimental; see [Content References and Content Stores](module-content-store.md).

- `docs/errors.md`, "Commonly Used Codes": add the row

  > | `UNAVAILABLE` | Not available here | 31 | The thing asked for exists or may exist, but this machine does not hold it now, and it may arrive later. Not a conflict: retrying the transaction does not help. Used by `ContentUnavailableError`. |

- `docs/errors.md`, § StatusCode Reference, the sentence "The `StatusCode` enum … mirrors SQLite's result codes" (l.71): add that `SYNTAX`, `UNSUPPORTED` and `UNAVAILABLE` are Quereus's own and have no SQLite counterpart.

Why this is recommended: a caller, a log line or a protocol that keeps only the number can tell this state from a missing table and from a write conflict, which is what rule 6 asks for. The name is general on purpose, so a later "known but not on this machine" answer for something other than content can use the same code.

## Option B: a class on an existing code

- No change to `StatusCode`.
- `<CODE>` in the class is `StatusCode.NOTFOUND`.
- `docs/errors.md`, "Error Class Hierarchy": the same bullet as option A, with the second sentence replaced by "Uses `StatusCode.NOTFOUND` and sets `name = 'ContentUnavailableError'`. Match on the class or `name`, not on `code`: the content is not known to be missing, and `NOTFOUND` is shared with unrelated errors."
- `docs/errors.md`: in the `RelationNotFoundError` bullet, add "content not held on this machine" to the list of things that share `NOTFOUND`; in the `NOTFOUND` row of "Commonly Used Codes", change the description to "Table, schema, assertion, or other named entity not found; also content not held on this machine (`ContentUnavailableError`)."

Why `NOTFOUND` is the least wrong existing code: the docs already tell callers that `NOTFOUND` alone identifies nothing and that the class is what to match, so no caller is entitled to act on the bare number. `BUSY` is documented as "retry the transaction", which is the wrong response. `IOERR` and `CANTOPEN` are documented as storage failures. `ERROR` says nothing at all.

What option B costs: anything that keeps only the number (a log, a wire message, a caller in another language binding) cannot tell "the content has not arrived" from "no such table", and rule 6 holds only for callers that match the class. The existing `NOTFOUND` class is one that consumers read as proof of absence, and "not here yet" is the opposite conclusion under the same number.

## Edge cases & interactions

- **Two copies of the engine package in one bundle.** `instanceof` fails across copies; `error.name === 'ContentUnavailableError'` still works. The docs bullet says "class or `name`", as the `RelationNotFoundError` bullet does. Verified by inspection of the constructor (`this.name` is set).
- **`locality` of `'here'`.** Not constructible: the parameter type excludes it. Verified by the type.
- **An error raised mid-read.** The store has already yielded a correct prefix; the error ends the iteration and nothing follows it. That is the store's obligation (item D6), checked by `content-store-conformance-suite`, not here.
- **A read with `length` 0.** Completes without consulting the content (item D3), so it never raises this error. Checked by the conformance suite.
- **`stat` of the same reference.** Does not raise this error; it answers with the locality (item S2).
- **Code that branches on a numeric status code.** Under option B nothing in the repository compares a code with `NOTFOUND` (checked by grep on 2026-12-11), so no existing behaviour changes. Under option A the number is new.
- **The isolation wrapper.** Store methods are not called through it; it forwards the store object itself. No interaction.

## Tests

None. The change is an enum member, a class with two fields, and documentation; there is no branching to pin. `content-store-conformance-suite` asserts that a store raises this class, by class and never by number, so it holds under either option.

## TODO

- Apply the chosen option's edits to `types.ts` (option A only), `errors.ts`, `index.ts` and the `ContentStore.read` doc comment.
- Apply the chosen option's text to `docs/errors.md`.
- Update `docs/module-content-store.md`: § Errors, § What a store guarantees, and remove the § Current limitations line.
- Under option B only, add a `NOTE:` comment at the class saying a separate status code was considered and declined, with the revisit condition "a consumer that sees only the number needs to tell this state from a missing object".
- Run `yarn docs:check`, `yarn build`, `yarn lint` and `yarn test`.
