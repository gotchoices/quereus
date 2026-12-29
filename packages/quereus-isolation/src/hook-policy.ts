import type { VirtualTable, VirtualTableModule } from '@quereus/quereus';

type Module = VirtualTableModule<VirtualTable>;

/**
 * The names of every OPTIONAL member of {@link VirtualTableModule} — the hooks and static
 * fields a module may leave out. Computed from the interface, so adding an optional member
 * upstream widens this union and makes {@link WRAPPER_HOOK_POLICY} below fail to compile
 * until someone classifies it.
 */
export type OptionalModuleMember = { [K in keyof Module]-?: undefined extends Module[K] ? K : never }[keyof Module];

/**
 * How `IsolationModule` exposes one optional member of the module interface.
 *
 * - `'mirrors'` — present on the wrapper exactly when the wrapped module has it.
 * - `'own'` — always present, because the wrapper does work of its own there.
 * - `'hidden'` — never present.
 *
 * NOTE: "present" here means *has a defined value* — the test every engine site uses. It does
 * NOT mean `'hook' in module`: a mirrored hook is declared as a field with no initializer, which
 * `tsc` emits under this package's ES2022 target as an own property valued `undefined`, so the
 * built output answers `true` to `in` and lists the key in `Object.keys` whatever the wrapped
 * module has. No engine site reads presence that way today, and the test runner's type stripping
 * drops the declaration entirely — so a site that did read it with `in` would behave differently
 * under `yarn test` than in `dist`, and no test here would catch it. Read presence by value.
 */
export type WrapperHookPolicy = 'mirrors' | 'own' | 'hidden';

/**
 * The declared policy for every optional member of `VirtualTableModule`, and the record a
 * reviewer reads instead of re-deriving the wrapper's surface from its constructor.
 *
 * **Why this exists.** The engine reads the PRESENCE of an optional hook as the statement
 * "this module supports that operation" — `SchemaManager.createIndex` refuses with "does not
 * support CREATE INDEX" when the registered module has no `createIndex`, and a dozen other
 * sites in `runtime/emit/` branch the same way, several without ever calling the hook. A
 * wrapper that defines such a hook unconditionally and then forwards it only when the wrapped
 * module has one answers YES on the backend's behalf: the engine dispatches, the wrapper
 * silently does nothing, and the catalog records a change no storage ever made (the bug this
 * record was introduced with: `create unique index` on a wrapped backend without index
 * support reported success and left an unenforced index behind).
 *
 * **The invariant.** For every schema-change statement, a backend behind the wrapper gives the
 * same accept-or-refuse outcome, the same error code and text, and the same resulting catalog
 * as that backend registered bare. Stated for statements run with nothing staged in the
 * wrapper — with rows staged in an open transaction the wrapper may additionally refuse or
 * report extra row states, which is its own job.
 *
 * `'own'` is therefore not a licence to always be present: a hook classified `'own'` must
 * behave, for a backend that lacks it, exactly as the engine does when the hook is absent.
 * A wrapper must never accept an operation by doing nothing.
 *
 * Enforced by `test/hook-parity.spec.ts`, which iterates this record: every `'mirrors'` key
 * must be absent over a bare backend and present over one that has it, and every `'hidden'`
 * key absent over both.
 */
// NOTE: the key type covers only the members DECLARED on `VirtualTableModule`, so the
// compile-time guard above cannot see a presence-negotiated module capability that the engine
// duck-types instead of declaring. There is one today: `getEventEmitter`, read structurally by
// `hasNativeEventSupport` / `tryGetEventEmitter` (`util/event-support.ts`, `vtab/events.ts`) to
// decide whether the engine auto-emits data and schema events or leaves emission to the module.
// `IsolationModule` deliberately does not expose it, and must not: only the WRAPPER is
// registered, so `Database.registerModule` never hooks the wrapped module's own emitter, and
// claiming native support would silence the engine's emission with nothing left emitting. If a
// second duck-typed capability appears, it needs the same deliberate answer — and this record
// will not prompt anyone for it.
export const WRAPPER_HOOK_POLICY: Readonly<Record<OptionalModuleMember, WrapperHookPolicy>> = {
	// ---- Mirrored: presence follows the wrapped module ----

	/** Refuses `create index` when absent; also gates the PK-rebuild fallback. */
	createIndex: 'mirrors',
	/** Catalog-only drop when absent. */
	dropIndex: 'mirrors',
	/**
	 * Absence is a rich engine-side contract, not one refusal: catalog-only `rename column`,
	 * engine-side `add constraint … check`, PK change by shadow-table rebuild, and a sited
	 * `UNSUPPORTED` for every other arm. The wrapper cannot reproduce that by throwing.
	 */
	alterTable: 'mirrors',
	/**
	 * Read by presence ALONE, without being called: `apply schema` refuses a one-step primary-key
	 * rebuild when ANY registered module defines `endSchemaBatch` (it could refuse the commit
	 * afterwards). An unconditional definition therefore disabled that rebuild database-wide
	 * merely because the wrapper was registered.
	 */
	beginSchemaBatch: 'mirrors',
	endSchemaBatch: 'mirrors',
	/**
	 * Pure forwards whose presence changes no engine outcome today. Mirrored anyway, so the
	 * always-present set is exactly the hooks with work of their own — a reader need not
	 * re-derive which forwards happen to be inert.
	 */
	getMappingAdvertisements: 'mirrors',
	notifyLensDeployment: 'mirrors',
	onRegister: 'mirrors',
	assertCatalogObjectPersistable: 'mirrors',
	whenSchemaPersisted: 'mirrors',

	/**
	 * Read by presence to allow an `alter primary key` rebuild (`assertModuleCanRebuild`),
	 * which ends by renaming a shadow table over the original. Absence is also a working
	 * engine route — a catalog-only rename, correct for a backend that does not file storage
	 * by table name — so the wrapper's own name-keyed bookkeeping runs from `finalizeRename`
	 * whenever this is hidden; see both hooks' doc comments in `isolation-module.ts`.
	 */
	renameTable: 'mirrors',

	/**
	 * Storing and reading content happens outside transactions and never touches a row, so the
	 * per-connection overlay of uncommitted rows has nothing to stage and a plain forward is
	 * correct (docs/module-content-store.md § Rules the design keeps, rule 4).
	 */
	getContentStore: 'mirrors',

	/** Mirrored since before this record; see each one's doc comment in `isolation-module.ts`. */
	getBackingHost: 'mirrors',
	normalizeCreateSchema: 'mirrors',
	getRowCount: 'mirrors',
	alterTags: 'mirrors',
	createBacking: 'mirrors',
	ensureBackingForAttach: 'mirrors',
	retireBackingForAttach: 'mirrors',
	discardBackingForAttach: 'mirrors',

	// ---- The wrapper's own ----

	/**
	 * Called unconditionally for every rename, never read as a capability. A plain forward when
	 * the underlying has `renameTable`; the site of the wrapper's name-keyed bookkeeping when
	 * it does not, since the engine then calls no other rename hook. Hiding `renameTable`
	 * alone would have lost a transaction's own staged rows from view until commit.
	 */
	finalizeRename: 'own',
	/** Augments the wrapped module's answer with `isolation` / `savepoints`. */
	getCapabilities: 'own',
	/**
	 * Always present, with a fabricated full-scan plan when the wrapped module has none — a
	 * planning route, not a schema-change capability, and the engine's own fallback returns
	 * the same rows.
	 */
	getBestAccessPlan: 'own',
	/** Reports the overlay's rollback states; the wrapper is the only source for them. */
	restorableRowStates: 'own',
	/** Static fields read as values, not by presence: derived or forwarded live. */
	concurrencyMode: 'own',
	costProfile: 'own',
	readCommittedSnapshot: 'own',

	// ---- Hidden ----

	/** The wrapper sets this on the module it wraps; nothing would call the wrapper's own. */
	beforeEarlyCommit: 'hidden',
	/** Full-query push-down, suppressed so the overlay always sees every row to merge. */
	supports: 'hidden',
	/** Not defined: the wrapper is read-your-own-writes, not snapshot isolation. */
	scanSnapshotIsolation: 'hidden',
};
