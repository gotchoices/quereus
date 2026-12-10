// Merge iterator types and functions
export type { MergeEntry, MergeConfig, PKComparator, PKExtractor, SortKeyComparator, SortKeyExtractor } from './merge-types.js';
export { mergeStreams, createMergeEntry, createTombstone } from './merge-iterator.js';

// Isolation layer types
export type { IsolationModuleConfig, UnderlyingTableState, ConnectionOverlayState } from './isolation-types.js';

// Isolation layer classes
export { IsolationModule } from './isolation-module.js';
export { IsolatedTable } from './isolated-table.js';
export { IsolatedConnection } from './isolated-connection.js';

// The wrapper's declared per-hook presence policy
export type { OptionalModuleMember, WrapperHookPolicy } from './hook-policy.js';
export { WRAPPER_HOOK_POLICY } from './hook-policy.js';
