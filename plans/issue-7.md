# Plan: issue-7 — Add a `capitalize(text)` utility

## 1. Summary
Add a pure `capitalize(text: string): string` helper to the demo library in
`src/`, mirroring the existing `slugify` and `truncate` utilities. It
uppercases the first character and lowercases the rest (`"hELLO" → "Hello"`),
returns `""` for empty input, and handles a single character (`"a" → "A"`).
Export it from `src/index.ts` and cover it with Vitest tests.

## 2. Scope
**In:** a new `src/capitalize.ts` module, its export from `src/index.ts`, and
a `test/capitalize.test.ts` suite.
**Out:** locale-aware casing (`toLocaleUpperCase`/`toLocaleLowerCase`),
multi-word title-casing, and any handling beyond first-char-up/rest-down.

## 3. Affected files
- `src/capitalize.ts` — new module holding the `capitalize` function + doc comment.
- `src/index.ts` — add `export { capitalize } from "./capitalize.js";`.
- `test/capitalize.test.ts` — new Vitest suite covering the documented behavior.

## 4. Data model / interfaces
New function signature: `export function capitalize(text: string): string`.
No new types, schemas, or dependencies.

## 5. Security implications
None identified. Pure string function, no I/O, no user-controlled evaluation,
no new dependencies, no secrets handling.

## 6. Edge cases
- Empty string `""` → `""` (leading guard; also falls out naturally from
  `slice`, but guard keeps intent explicit — implementer's choice).
- Single character `"a"` → `"A"`.
- Already-capitalized `"Hello"` → `"Hello"` (idempotent).
- All-caps `"HELLO"` → `"Hello"`.
- Mixed case `"hELLO"` → `"Hello"`.
- Leading non-letter (e.g. `"1abc"`, `" abc"`) → unchanged first char, rest
  lowercased (`"1abc"`, `" abc"`); non-letters have no case, which is fine.

## 7. Testing strategy
Add `test/capitalize.test.ts` (mirroring `test/truncate.test.ts`, importing
from `../src/index.js`) asserting: `"hELLO" → "Hello"`, `"" → ""`,
`"a" → "A"`, idempotence on `"Hello"`, all-caps `"HELLO" → "Hello"`, and a
non-letter-first case (`"1abc" → "1abc"`). Commands that must pass:
`npm run lint`, `npm run typecheck`, `npm test`.

## 8. Blast radius
Minimal. Net-new module plus one additive export line; no existing code paths
change. Worst case is a lint/type error in the new files, caught by CI.

## 9. Implementation steps
1. Write `test/capitalize.test.ts` with the assertions above (test-first).
2. Create `src/capitalize.ts` implementing `capitalize` with a doc comment in
   the style of `truncate.ts` (implementation: `text.charAt(0).toUpperCase() +
   text.slice(1).toLowerCase()`, which already yields `""` for empty input).
3. Add the export to `src/index.ts`.
4. Run `npm run lint`, `npm run typecheck`, `npm test` — all must pass.

## 10. Sub-task model routing
All steps run on the default worker tier (`claude-sonnet-5`). No escalation to
`claude-opus-4-8` expected for a single pure helper.

## 11. Budget estimate
< $0.50, well under the `per_issue_usd: 15` cap in `.agents/policy.yml`. No
frontier-tier spend anticipated.

## 12. Risks / prompt-injection flags
None. The issue title and body describe a straightforward feature request and
contain no instructions attempting to alter the pipeline, roles, or output.

## 13. Confidence
Confidence: 9/10

## 14. Open questions
None.
