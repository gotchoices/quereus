description: When a logical table's hidden row number is also exposed as one of its ordinary columns, writing to that column changes the row number for part of the row and leaves the rest filed under the old one, breaking the row apart. Writing to the row number is supposed to be refused.
architecture: docs/lens-default-mapper.md#update
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: No module is known to expose its surrogate as a logical column today, so the hole is unreachable in any shipped shape; a maintainer could reasonably wait until one does, or decide such a mapping should be refused at deploy instead of at write time.
files:
  - packages/quereus/src/planner/mutation/decomposition.ts  # isSharedKeyColumn (~2355) — the guard that compares the wrong two vocabularies; routeAssignment (~1057) calls it before classifyColumn
  - packages/quereus/src/schema/lens-compiler.ts  # validatePrimaryAdvertisement — where a deploy-time refusal would go instead
----
A decomposition stores one logical table as several basis tables stitched on a shared key. When that key is a **surrogate**, the key column is a basis column (`RdProfile_core.rid`) and the logical table does not declare it — the logical row is identified by its own primary key instead. The documented rule (`docs/lens-default-mapper.md` § UPDATE) is that *a write to the shared key itself is an identity change, not a value write, and is rejected*.

The guard that enforces it, `isSharedKeyColumn`, compares the **logical** column name of the assignment against the member's **basis** key column names. For a `logical-tuple` key those two vocabularies are the same word, so the guard is correct. For a `surrogate`, they are not: an advertisement may map a logical column onto the key basis column under any name it likes (`colMap('pid', 'rid')` — a lens exposing its storage id for reading). The guard then misses, and the assignment routes to the anchor member as an ordinary value write.

## What happens

Verified on 2026-12-13 against a row-derived surrogate fixture (anchor `RdProfile_core(rid pk, uid, note)`, optional `RdProfile_bio(prid, bio)`, shared key `rid`/`prid`, logical `RdProfile(userId pk, pid, bio)` with `pid` mapped to `rid`), holding one logical row at key 900:

```sql
update x.RdProfile set pid = 777 where userId = 1;
```

The statement is accepted. Afterwards `RdProfile_core` holds `rid = 777` while `RdProfile_bio` still holds `prid = 900` — the optional member's row is orphaned and the logical row reads as having no `bio`. Nothing raises. The same hole exists for an `insert-time` surrogate; it is not specific to `row-derived`.

A second, quieter symptom at the same root (inferred from the code, not run): on INSERT, `buildMemberInsertOp` dedupes the key column against the supplied columns — *"the anchor's own key column is already threaded above; don't double-insert it"* — so `insert into x.RdProfile (pid, userId) values (5, 1)` silently drops the supplied `pid` rather than refusing it. Both symptoms are one missing rule: the engine has no answer for a logical column that maps onto the shared key column.

## What the fix has to decide

The guard reads the wrong vocabulary, so the narrow fix is to decide the question **after** routing — reject when the assignment's routed basis column is one of the owning member's shared-key columns, rather than when its logical name happens to spell one. That keeps `logical-tuple` behaviour byte-identical (the two vocabularies coincide there) and closes the surrogate case, and it is one site.

The wider alternative is to refuse the mapping itself at deploy, in `validatePrimaryAdvertisement`: a surrogate decomposition that maps a logical column onto a shared-key column is arguably malformed, since the logical table then has two names for one identity and the engine cannot tell a read-only exposure from a writable one. That removes the whole class rather than one instance, but it rejects a declaration that reads perfectly well today (exposing the storage id for reading is a reasonable thing for a lens to do), so it needs a product call on whether such a mapping is legal at all.

Worth settling together: whether a read-only exposure of the surrogate should be *supported* (the mapping stays, writes to it refused) or *forbidden* (the mapping refused at deploy). The first is what the UPDATE rule already implies.

## Adjacent, already handled

The re-key move path (`decomposition-rekey.ts`) threads the member's key column from the re-derived key and now dedupes a logical column that also maps onto it, so a move over such a decomposition writes the correct new key rather than the row's stale one. That dedupe was added by this ticket's own review and is why the shape above is reachable far enough to observe the guard failing; it does not itself depend on how this ticket resolves.
