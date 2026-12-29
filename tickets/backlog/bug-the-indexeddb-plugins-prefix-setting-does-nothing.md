----
description: The browser-storage plugin documents a "prefix" setting for naming its database, but ignores it, so two apps on one site that each set their own prefix end up sharing one database.
files:
  - packages/quereus-plugin-indexeddb/src/plugin.ts    # `register` reads `databaseName`, never `prefix`
  - packages/quereus-plugin-indexeddb/package.json     # `quereus.settings` advertises `prefix`
  - packages/quereus-plugin-indexeddb/README.md        # four examples pass `prefix`
  - packages/quereus-plugin-indexeddb/src/index.ts     # so do two in the header comment
repro: static
severity: wrong-result
likelihood: normal-use
difficulty: easy
tradeoffs: An app that follows the examples today keeps its data in the database named `quereus`; making `prefix` work would leave that data behind under the old name, so correcting the documentation may be the better fix.
----

The option the code reads is `databaseName` (`IndexedDBProviderOptions`, `IndexedDBPluginConfig`), default `'quereus'`. The README's quick start, its isolation example and both provider examples pass `prefix: 'myapp'` instead, and the plugin manifest in `package.json` lists `prefix` as the setting a host should offer. Nothing reads it, and nothing reports an unknown option, so the database is always called `quereus`.

Running the README's quick start and listing `indexedDB.databases()` would confirm it.

## Expected

The documented setting and the one that works are the same, in the README, the manifest and the header comment. If `prefix` starts to work, say what happens to data already stored under `quereus`.
