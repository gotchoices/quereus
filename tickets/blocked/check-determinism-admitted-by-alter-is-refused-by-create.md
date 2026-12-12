description: The rule that a table's CHECK expressions must not call functions whose result can change between calls is enforced only when the table is created, not when a constraint is added later, so a constraint the engine itself accepted cannot be re-created from the schema text the engine prints for it.
architecture: docs/determinism.md
files:
  - packages/quereus/src/schema/manager.ts  # `validateCheckConstraintDeterminism` (l.2642) and its single caller in the create-table handler (l.3245); `findNonDeterministicCall` (l.2752)
  - packages/quereus/src/runtime/emit/add-constraint.ts  # ALTER TABLE ADD CONSTRAINT … CHECK: no determinism gate
  - packages/quereus/src/runtime/emit/create-assertion.ts  # CREATE ASSERTION: no determinism gate
  - packages/quereus/src/schema/ddl-generator.ts  # header claims the generated DDL is "safe to persist and re-parse in any session"
  - docs/determinism.md  # § The `nondeterministic_schema` option — states the strictness as default-on for CHECK
  - docs/architecture.md  # l.142 § Determinism Enforcement — same claim
needs: decision
question: Should adding a constraint later enforce the same determinism rule that creating a table enforces, should creating a table stop enforcing it, or should we just document that the rule covers only CREATE TABLE?
options:
  - A: Every statement that declares a CHECK runs the same determinism gate and honours the `nondeterministic_schema` option. → plan
  - B: CREATE TABLE stops refusing a non-deterministic CHECK; the option then governs nothing for CHECK constraints. → plan
  - C: Admission stays as it is, and the docs plus the schema-text generator say plainly that only CREATE TABLE is covered. → implement
recommend: A — the documentation already states the rule as a default for CHECK constraints, so A is making the code say what the spec says.
if-nothing: Nothing breaks and no query returns a wrong answer; the confusing refusal on replaying generated schema text stays, and the printed rule keeps describing one statement out of four.
reversible: yes — the gate is one existing private method called from one more place; removing the extra calls restores today's behaviour.
confidence: high
checked: 2026-12-11
----

# The determinism rule for CHECK covers one statement out of four

**Blocked category:** the specification and the code contradict each other on a product question — how strict the engine is about non-deterministic functions in a CHECK — and which side to change is a call about user-facing strictness, not something more research settles. Unblocks as soon as someone picks an option below.

## What is inconsistent

`create table` refuses a CHECK that calls a function registered `deterministic: false`, unless the session sets `pragma nondeterministic_schema = true`. `docs/determinism.md` and `docs/architecture.md` describe this as the engine's default rule for CHECK constraints.

Three other statements that declare a CHECK never apply it: `alter table … add constraint … check`, an added column's inline CHECK, and `create assertion`. So the same constraint text is refused or accepted depending on which statement carries it, and the option it is supposed to answer to is irrelevant to three of the four.

## The observable consequence

The schema text the engine prints for a table is documented as re-parseable: `generateTableDDL`'s header says the fully-qualified form it emits with no `db` argument is "safe to persist and re-parse in any session". For a CHECK admitted by `alter table … add constraint`, it is not. Verified on current source:

```ts
db.createScalarFunction('f', { numArgs: 0, deterministic: false }, () => 0);
await db.exec('create table t (id integer primary key, a real, b real)');
await db.exec('alter table t add constraint ck check (a = b + f())');   // accepted
generateTableDDL(db.schemaManager.getTable('main', 't')!);
// → CREATE TABLE "main"."t" (…, constraint ck check on insert, update (a = b + f())) USING memory
// replaying that text in a fresh session with the option off:
// → "Non-deterministic expression not allowed in CHECK constraint 'ck' on table 't'. Function 'f' is not deterministic."
```

Reopening a stored database is **not** affected: catalog rehydration registers tables through `SchemaManager.importTable`, which runs no determinism validation. The exposure is a user (or a tool) replaying printed or exported schema text.

## What is not at stake

Query correctness. `bug-check-facts-assume-deterministic-under-nondeterministic-schema` put the gate at fact extraction rather than at admission, so a CHECK calling a non-deterministic function is enforced on every write and contributes no optimizer fact whichever statement admitted it. This ticket is only about which statements refuse such a CHECK in the first place, and about the printed-text contract.

## The options in detail

### A — one gate for every statement that declares a CHECK

`validateCheckConstraintDeterminism` is already a method on `SchemaManager` with a single caller. The three lax paths call it too, reading the option the same way. Afterwards: the documented rule is true as written, the printed-text contract holds, and `nondeterministic_schema` means one thing everywhere. Cost: a `create assertion` or `add constraint` carrying such a call now needs the option set, where before it did not. No stored database changes — rehydration does not validate — so the breakage is limited to new statements, and the error message already tells the user which option lifts it.

### B — CREATE TABLE stops refusing

The original reason for the refusal was that such a CHECK would be treated as a fact about stored rows; that reason is gone. Dropping the refusal also makes the four paths agree and the printed text re-parse. Cost: the option stops meaning anything for CHECK (it still governs DEFAULT and generated columns), and a guard the docs present as a default protection disappears — users who rely on the refusal to catch `check (ts = datetime('now'))` lose it.

### C — document the scope instead

`docs/determinism.md`, `docs/architecture.md` § Determinism Enforcement and the `ddl-generator.ts` header say that the rule and the re-parse guarantee cover `create table` only, and name the three statements that do not check. Cheapest, and nothing changes behaviourally; the confusing refusal on replay stays, and anyone generating schema text has to know which constraints cannot be replayed.

## Rejected

Making `generateTableDDL` emit a `pragma nondeterministic_schema = true` prelude for such a table: it would silently relax a session-wide option as a side effect of printing schema text, and the printed text would then admit constraints the user never asked to relax.
