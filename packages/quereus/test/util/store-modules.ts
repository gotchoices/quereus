/**
 * Store-mode (`QUEREUS_TEST_STORE`) module loading, shared by every spec that runs its
 * assertions against the LevelDB store backend as well as the memory one.
 *
 * Load from a suite-level `before` hook that sets {@link STORE_MODULE_LOAD_TIMEOUT_MS},
 * never from a `beforeEach` or a test: whichever hook imports first pays for the whole
 * load, and which one that is depends on the specs sharing the process.
 */

/**
 * Budget for the hook that calls {@link loadStoreModules}, not for a test. The load covers
 * two whole dependency graphs (@quereus/store pulls in the engine's built dist, then the
 * LevelDB plugin). Those are pre-built JS, but every module in the graph still crosses the
 * ts-node ESM loader thread, which dominates the cost: measured cold on Windows at 12.5s
 * to 23.5s under the loader vs ~3s without it, nearly all of it @quereus/store. 60s covers
 * that plus headroom for a machine running concurrent suites, and still catches a hang.
 */
export const STORE_MODULE_LOAD_TIMEOUT_MS = 60_000;

/**
 * Import the store and LevelDB packages. Dynamic so that memory-only runs never require
 * LevelDB; repeat calls are served from the module cache.
 */
export async function loadStoreModules() {
	const { createIsolatedStoreModule } = await import('@quereus/store');
	const { createLevelDBProvider } = await import('@quereus/plugin-leveldb');
	return { createIsolatedStoreModule, createLevelDBProvider };
}

export type StoreModules = Awaited<ReturnType<typeof loadStoreModules>>;
