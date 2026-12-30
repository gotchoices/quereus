---
description: The location that `json_each` and `json_tree` report for an element is ambiguous when an object key holds a dot, a space or a bracket. Two different elements can show the same location, and using it to read the element back gives the wrong one, or nothing.
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-tvf.ts   # `fullkey`, built by plain concatenation in `json_each` and `json_tree`
  - packages/quereus/src/func/builtins/json-helpers.ts   # `parseJsonPath`, the reader the text should agree with
  - docs/functions.md   # § JSON Table-Valued Functions
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: easy
tradeoffs: Only documents with such keys are affected, and the fix changes text that queries or stored views may already hold.
---

# What happens

`select fullkey from json_tree('{"a.b":[1],"a":{"b":2}}') order by id` gives `''`, `.a`, `.a.b`, `.a.b`, `.a.b[0]`. The third row is the member `b` of `a`; the fourth is the top-level key `a.b`. Read as a path, `.a.b` always means the first of these. By reading the code: a key with a space gives `.x y`, which `parseJsonPath` refuses, and an empty key gives a bare `.`, also refused.

# Expected

A key that needs quotes in a path is quoted in `fullkey`, and in `path` below it: `."a.b"`, `."x y"`, `.""`. For every node whose key can be written as a path, `json_extract(start node, fullkey)` leads back to that node. That property is the test worth having. (`fullkey` starts at the node the root path leads to and has no leading `$`; whether to add the `$` is not part of this ticket.)

A key that starts with a double quote, or that needs quotes and also holds one, cannot be written, because `parseJsonPath` has no escape.

The result of a built-in function changes, so `BUILTIN_SEMANTICS_EDITION` in `packages/quereus/src/schema/derivation-stamp.ts` applies.
