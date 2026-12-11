description: SQL has no way to take a range of bytes out of a binary value. Asking for part of one converts it to text first and returns characters, which is not what SQLite does and is useless for binary data such as an image header.
tradeoffs: The documentation deliberately gives every string function a single rule, "a non-text argument is converted to text first", and this makes one function an exception to it for the sake of SQLite compatibility; a host can already read the value and slice it in its own code.
files:
  - packages/quereus/src/func/builtins/string.ts                 # substrImpl (l.32): valueToText, then a slice by code point; substr and substring declare textArgs [0] and a TEXT return type (l.70-84)
  - packages/quereus/src/planner/building/coercion.ts            # coerceTextArgs: wraps a textArgs argument that is not TEXT in cast(… as text)
  - docs/functions.md                                            # § String Functions (l.128): "f(x) is f(cast(x as text))", with length, hex and unhex as the stated exceptions
  - docs/types.md                                                # § Value to text (l.924): lists substr among the builtins that convert
  - docs/sqlite-test-crosscheck.md                               # l.124: "BLOB byte-substr n/a (Quereus stringifies)"
  - packages/quereus/test/logic/24.1-substr-extras.sqllogic      # the existing substr cases
----

# `substr` slices the bytes of a blob

## What happens today

`substr(X, Y, Z)` and its alias `substring` declare their first argument as text. The planner therefore wraps a `blob` argument in `cast(X as text)`, the bytes are decoded as UTF-8, and the function slices by character and returns text (`packages/quereus/src/func/builtins/string.ts:32-84`). `select substr(x'89504e470d0a1a0a', 2, 3)` does not return the three bytes `x'504e47'`.

This is documented, not accidental. `docs/functions.md` § String Functions says every string argument "reads a non-text value through the one value-to-text conversion … so `f(x)` is `f(cast(x as text))`", and names the deliberate exceptions: `length` (bytes for a blob, characters for text) and `hex`/`unhex`. `docs/types.md` § Value to text lists `substr` among the functions that convert. `docs/sqlite-test-crosscheck.md` records SQLite's byte-wise `substr` on a blob as "n/a (Quereus stringifies)". That is why this is filed as a feature and not as a bug.

In SQLite, `substr` on a blob counts and returns bytes.

## Why it was raised

It came up while planning how the engine handles large binary content (`content-store-contract-and-table-routing`). That design keeps large content outside the row and reads ranges of it through a host API, so it does not need this. But for a `blob` column whose values are small enough to live in the row, SQL still has no way to take a byte range: no builtin slices bytes, and `length` already treats a blob as bytes, so the pair `length`/`substr` is inconsistent for blobs.

## What is wanted

A way, in SQL, to get bytes `Y` through `Y + Z - 1` of a blob as a blob, with the same position rules `substr` has for text (1-based, negative start counts from the end, a missing length runs to the end, NULL in gives NULL out).

There are two shapes, and the plan should pick one:

- **`substr` becomes an exception for blobs, as `length` is.** An argument whose static type is `blob` is not converted, and the result type is `blob`. This matches SQLite. It needs the function to stop declaring its first argument as text, a return type that follows the argument's type, and a decision for an argument whose type is not known until run time. The three documents above change to list it as an exception.
- **A separate function that only slices bytes** (for example `substr_bytes`), leaving `substr` as documented. This keeps the single conversion rule intact and does not match SQLite.

## Expected behaviour to pin

- `substr(x'0102030405', 2, 3)` is `x'020304'`; with a negative start, `substr(x'0102030405', -2)` is `x'0405'`.
- A start past the end gives an empty blob, not NULL.
- `substr` on text is unchanged, including multi-byte characters.
- Whatever is chosen for a value whose type is known only at run time, it is the same on every execution path and stated in `docs/functions.md`.
