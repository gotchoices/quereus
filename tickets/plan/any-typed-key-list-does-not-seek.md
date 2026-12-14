description: When a query filters on a list of ids whose type the engine cannot know in advance, it reads the whole table instead of looking up just those ids, unless the caller writes the list's type out explicitly. We can either teach the engine to work the type out itself, or keep requiring callers to say it.
needs: decision
question: Should the engine convert each key of an untyped key list into the target column's lookup space itself, so a list whose type it cannot know still gets a direct lookup?
options:
  - A: The engine converts each untyped key the way `=` compares values, so an uncast list looks up directly; callers write no casts. → plan
  - B: Keep the refusal; a caller who wants the lookup writes the list's type, and we record the refusal as a decided tradeoff at the code site. → complete
recommend: B — the refusal is sound as written, and the cast is one explicit, local change in the caller rather than new conversion rules inside the engine's lookup path.
if-nothing: Nothing breaks and no answer stays wrong; SiteCAD writes the cast at about 215 call sites as it already plans to, and an uncast list keeps reading whole tables.
reversible: yes — B changes no behaviour at all, and A can be added later without altering any query's answer.
confidence: low — it weighs about 215 call-site edits in another repository against new conversion logic in the engine's lookup path, which is a cost-and-ownership call rather than a technical one.
checked: 2026-12-13
decision: A
decided: Nathan Allan, 2026-12-13
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts # the refusal, ~l.353: `decline: INTEGER and ANY do not share a seek key space`
  - packages/quereus/src/types/builtin-types.ts                    # `sharesSeekKeySpace` — the predicate the refusal reads
  - packages/quereus/src/func/builtins/json-tvf.ts                 # `JSON_MEMBER_COLUMN` — `json_each`'s `value` column, declared ANY
----
**Decision note (maintainer, 2026-12-13):** A, on the condition that it is in the spirit of The Third Manifesto. It is: the conversion adds no coercion of its own — it makes the access path return exactly what the existing `=` returns, so a query's plan no longer depends on whether the caller spelled a cast (physical data independence). The plan must keep that property: each key converts by the same rules `=` applies, and a key no target value can equal is dropped, never truncated or forced into the column type.

**Blocked category: the specification is silent on a product question.** What unblocks it is a choice between the two options above. It blocks no in-flight work: `tickets/implement/bug-a-semi-join-on-a-key-from-a-short-list-reads-the-whole-table` ships without it, and that ticket says so.

Surfaced by the fix stage of that ticket, on an explicit request from the SiteCAD board: *"If you would rather have the engine convert each key of an `ANY` list the way `=` compares, so that a plain `select value from json_each(?)` seeks, say so in the fix: SiteCAD's ticket then drops its cast step."* Answering this decides whether SiteCAD writes a cast at about 215 call sites.

# What happens today

`json_each`'s `value` column is declared `ANY` — the function cannot know, at plan time, whether a caller's JSON array holds numbers, strings or both. The key-set seek rule refuses to turn an `ANY` key list into a direct index lookup on an `INTEGER` column: `sharesSeekKeySpace` admits only identical types, or any two of `INTEGER` / `REAL` / `NUMERIC`, so the rule logs `decline: INTEGER and ANY do not share a seek key space` and the target table is read end to end. The query's answer is still correct — the engine always checks each row against the key set — it is just read in full.

The refusal is sound, not conservative noise. In this engine `150 = '150'` is **true** (verified: `select (150 = '150')` returns `true`), so a lookup that handed the storage layer the raw text `'150'` would find nothing and silently drop a row that `=` considers a match. A missed row cannot be recovered by the per-row check that follows.

Writing the type out fixes it: `select cast(value as integer) from json_each(?)` gives the rule an `INTEGER` key list and the lookup fires. That is the step SiteCAD plans to take at about 215 sites.

## Option A — the engine converts each key itself

For a key list whose declared type is `ANY` against a target column in the numeric lookup space, convert each materialized key value by the same rules `=` uses when it compares across types, and use the converted keys for the lookup. A numeric-looking string becomes its number; a key that no numeric value can equal matches nothing and can be dropped. The conversion happens once per key, after the key set is materialized, so it costs nothing per row.

What makes this real work rather than a one-line relaxation: the conversion must agree with the comparison rules *exactly*, in both directions, for every pair of types a caller's JSON can produce, and a disagreement does not surface as an error — it surfaces as a row quietly missing from a result. The `ANY` case is also not confined to `json_each`: it is every value whose type the engine cannot pin at plan time, so the rule would be taking on a general guarantee, with the per-row check no longer a safety net for it.

Where it lands: `plan` — the mechanism needs designing before anything is built, and the engine's own description of its lookup key spaces (`sharesSeekKeySpace`, and the rule's doc comment on why keys are never coerced) would need rewriting to say what is now guaranteed.

## Option B — keep the refusal, and record it

Change nothing in the engine. Add an accepted-tradeoff `NOTE:` at the refusal site saying the call was made, so the next reviewer does not re-file it: the gate under-fetches nothing by refusing, a caller who wants the lookup writes the list's type, and the revisit condition is an uncast untyped key list turning up in a profile where the caller cannot add the cast.

Where it lands: `complete` — the note is the whole of the work.

## What was rejected

**Coercing the key into the target column's declared type.** The obvious-looking move, and wrong: `INTEGER_TYPE.parse(1.5)` truncates to `1`, minting a lookup key for a value `=` calls unequal and so dropping the row that holds `1.5`. The rule's doc comment already records this, which is why keys are passed through raw today.

**Narrowing `json_each`'s `value` column to a concrete type.** It cannot be narrowed: one call's array can hold numbers and the next call's strings, and the same array can hold both.
