description: When a split table's rows are stored as attribute-value triples and the hidden row number they are filed under is recomputed from the row's own data, the row cannot yet be moved to its new number — the move is refused instead of carrying the triples across.
prereq: feat-decomposition-update-moves-a-row-to-a-rederived-surrogate
architecture: docs/lens-default-mapper.md#update
files:
  - packages/quereus/src/planner/mutation/decomposition-rekey.ts  # the plan-time refusal this would replace
  - packages/quereus/src/planner/mutation/decomposition.ts  # buildEavInsertSelect (~1894) / buildEavCapturedInsert (~1948) are the per-attribute triple builders to mirror; memberDeleteOp's EAV arm (~730) already handles the delete side
  - packages/quereus/test/lens-put-fanout.spec.ts
tradeoffs: A decomposition that stores its rows as attribute triples and also derives its hidden row number from the row's own data is a combination nobody has asked for, and the refusal it hits is precise and loud — so a maintainer may reasonably leave it refused indefinitely.
----
Split out of `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate` to keep that ticket to one agent run. Everything below assumes it has landed.

That ticket moves a row whose hidden shared key is re-derived from the row's own data: the row's member rows are deleted at the old key and the post-update logical row is inserted at the new key, with the values coming from the up-front capture rather than from member rows the deletes have already removed. It covers columnar members — mandatory and optional — and **refuses** at plan time when any member of the decomposition stores its columns as attribute-value triples (an EAV pivot) and the statement would re-key.

## What is missing

The delete side already works: a member delete over an EAV pivot removes every triple for the matched entities, keyed by the pivot's entity column, and the move's delete group reuses that builder unchanged.

The insert side does not exist. A move would have to emit, per moving row, one triple insert per logical column the pivot backs whose post-update value is non-null — with the attribute spelled exactly as the logical column is declared, since the read matches the attribute literal by value and does not case-fold. That is the same per-attribute shape the INSERT fan-out emits, but sourced from the capture (the entity column taking the derived key, the value taking the captured post-update value) and gated on the value being non-null rather than on a supplied-column list.

## Expected behaviour once built

- A moving row's triples are deleted at the old entity id and re-created at the new one, one per non-null logical value, with the declared attribute spelling.
- A logical column whose post-update value is null gets no triple at the new entity — matching the read, where a missing triple reads NULL.
- A row whose derived key is unchanged keeps updating in place through the existing per-attribute upsert/delete path.
- The refusal the previous ticket added disappears; nothing else about EAV writes changes.

## Why it was deferred rather than built

No module is known to combine an EAV pivot with a row-derived shared key. The requester's shape (an extension table whose primary key is a foreign key to one parent) is columnar. The refusal is a plan-time message naming the pivot member, not a wrong result, and it only fires for a statement that would actually re-key — a row-derived EAV decomposition whose updates never assign a column the key formula reads stays fully writable.
