description: A table column will be able to hold a short reference to large content, such as a photo, that is kept outside the row. A maintainer has to choose whether the engine gives every such column one standard type name and reference format, or leaves each storage module to name and define its own.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/types/logical-type.ts    # LogicalType.contentReference, the flag a reference type sets (added by content-store-contract-and-table-routing)
  - packages/quereus/src/types/registry.ts        # the type registry: one per process, a name registered twice is replaced (l.62-121)
  - packages/quereus/src/types/builtin-types.ts   # where a standard type would be defined under options B and C
  - packages/quereus/src/util/hash.ts             # the engine's only hash today (FNV-1a), relevant to option C
  - docs/module-content-store.md                  # § Declaring a reference type and § Current limitations state the answer
needs: decision
question: Should the engine name one standard column type for references to large content, or leave each storage module to register its own?
options:
  - A: The engine only marks reference types; each storage module registers its own type name and reference format, as planned. → complete
  - B: The engine also registers one standard type name; each store still defines and checks its own reference format. → plan
  - C: The engine names the type and fixes one reference format, so a reference means the same in every module. → plan
recommend: A — only one module has a store today, and B or C can be added later without breaking it.
if-nothing: No deadline. The contract ships as option A either way; only the memory-table content store stays parked until this is answered.
reversible: yes — a standard type name or format can be added later, and types that modules registered keep working.
confidence: high — A adds nothing beyond the planned contract and leaves both B and C open for later.
checked: 2026-12-11
decision: B
decided: Nathan Allan, 2026-12-13
----

Blocked category: the specification is silent on a design question. It unblocks when a maintainer picks A, B or C. Under A nothing remains to do and this ticket closes. Under B or C it goes to `plan/`, and the plan then has `prereq: content-store-contract-and-table-routing`.

## Background, for a reader with no context

The ticket `content-store-contract-and-table-routing` lets a row hold a short text *reference* to large *content* (a photo, a video, a document) that the table's storage module keeps outside the row. A column says it holds references through its type: a type registered with `contentReference: true`. The storage module provides a *content store* for the table, through which a host program stores content and reads it back by reference.

That ticket is written to option A below: the engine supplies the flag, and names no type. Optimystic, a storage module outside this repository, is the one existing implementation; the source design says it registers a type named `blobref` whose values are content identifiers, and that the name is already in applications' schemas. That last statement was not checked: the name `blobref` appears nowhere in this repository except the design ticket.

The source design asked that this question go to the maintainer with a recommendation instead of being decided during planning.

## What is true today (checked 2026-12-11)

- The engine has no built-in reference type and no reference format. `docs/types.md` and `docs/module-authoring.md` say nothing on whether it should.
- A type is registered by name with `Database.registerType` or a plugin's `types` list. The registry is one map per JavaScript process, shared by every `Database` in it, and registering a name a second time replaces the first definition for all of them with a logged warning (`packages/quereus/src/types/registry.ts:62-121`).
- With the `strict_type_names` option off, a type name nothing registered is resolved by SQLite's affinity rules, so a column declared with an unregistered name containing `blob` becomes an ordinary `blob` column and no error is raised (`registry.ts`, `inferType`).
- A type's `validate` function is synchronous and runs in the engine when a value is written to a row, before the storage module sees it.
- The engine has no hash that resists deliberate collisions and runs on every supported platform. `packages/quereus/src/util/hash.ts` has FNV-1a only. The one SHA-256 in the repository is Node's `node:crypto`, in `packages/plugin-loader/src/node-remote.ts:154`.

## Option A: the engine supplies only the flag (recommended)

What happens: nothing beyond `content-store-contract-and-table-routing`. Each storage module registers its own reference type, with its own name and its own `validate`. `docs/module-content-store.md` already says so in § Declaring a reference type, and its § Current limitations already carries the line "the engine names no standard reference type and fixes no grammar, so a reference from one module's store means nothing to another's". This ticket closes with no change.

What it costs:

- **A schema is tied to a module's type name.** A schema written for Optimystic says `Content blobref`. To run the same schema on another module (for example the memory module, in an application's tests), the host must register that name itself, with the other module's reference definition, before running the DDL. Because a second registration replaces the first, one process cannot use two modules whose reference types share a name but differ in format.
- **A process that did not register the name gets no error unless `strict_type_names` is on.** The column silently becomes a `blob` or `text` column by the affinity rules. The new document tells module authors to register from `onRegister`, and tells hosts about `strict_type_names`.
- **A reference is not portable.** A reference `put` to one module's store is rejected or unreadable in another's.

Consequence for the memory-table content store (`content-store-for-memory-tables`, in `plan/`): it ships its own type name and reference format, and its documentation tells a host how to register an application's existing type name against it.

## Option B: the engine also names one standard type

What happens: the engine registers one built-in type (the name is for the plan to propose; `contentref` is a candidate) with `physicalType` TEXT and `contentReference: true`. Its `validate` can check only that a value is text, because the engine knows no format. Each store checks the format itself.

What it gives: one schema runs on every module that has a store, with no registration step and no dependence on `strict_type_names`.

What a plan for B has to settle:

- **Where a malformed reference is refused.** The engine-level `validate` cannot refuse it. If the storage module refuses it when the row is written, then behind the isolation wrapper, which holds a connection's uncommitted rows in a private table until commit, the refusal arrives at commit and not at the statement. To refuse at the statement, the engine would have to ask the table's store, which needs a synchronous `isReference(text)` on `ContentStore` and a check in the write path. That contradicts the planned contract's statement that nothing in the planner or executor reads the flag.
- **Whether module-registered reference types stay allowed** beside the standard one. Optimystic's `blobref` exists, so the plan would say yes, and the standard name is then an addition.
- **Collation and key behaviour of the standard type**, since it cannot know whether a module's format is case-sensitive.
- A reference is still not portable between modules under B.

## Option C: the engine names the type and fixes the format

What happens: as B, and the engine also fixes what a reference is, for example the IPFS content identifier that the source design says Optimystic uses. The engine-level `validate` checks the format, so a malformed reference is refused at the statement on every module.

What it gives: a reference means the same bytes in every module, so content can move between stores and a reference `put` to one store can be verified by another.

What a plan for C has to settle:

- **The format includes how content is divided.** An identifier of this kind is a hash over a tree of chunks, so two stores agree on a reference only if they agree on the hash function, the chunk size and the tree layout. The engine would own all three and could not change them without invalidating stored references.
- **A hash for every supported platform.** The engine has none (see above). The plan would choose an implementation that runs in browsers, Node, React Native (Hermes) and NativeScript and hashes a stream without holding it in memory.
- **Every module must use that format**, including ones whose storage already has a native content address.

## Why A is recommended

A is the planned contract with nothing added, and it rules out neither B nor C: a standard name can be registered later beside the names modules already use, and a fixed format can be attached to that standard name later. B and C each put something in the engine that is judged better against two implementations than against one, and today there is one store, outside this repository. The source design's own note is that B and C "are worth judging when a second module has a store". The memory-table store will be that second implementation, but it is planned to follow the contract, and its plan can raise B again with evidence if the registration step proves a burden for hosts.

## If nobody answers

The implement tickets for the contract do not wait on this; they implement A. `content-store-for-memory-tables` names this ticket as a prerequisite, because the type name and reference format of a built-in store are exactly what this question decides, so that plan does not start until this is answered. There is no date by which the answer is needed.

## How reversible A is

Moving from A to B later is an addition: a new built-in type name, with existing module types untouched. Moving from A to C later is the same addition plus a format, and costs each module that wants portability a migration of its stored references. Neither removes or changes anything A leaves in place. The reverse is not true: a standard name or format, once released and written into schemas and stored rows, cannot be withdrawn without breaking them.
