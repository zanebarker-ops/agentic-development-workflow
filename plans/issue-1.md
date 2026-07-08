# Plan: Issue #1 — Add a `truncate(text, maxLength)` utility

## 1. Summary

Add a pure string helper `truncate(text: string, maxLength: number): string` to
the demo library in `src/`, mirroring the existing `slugify` module. It returns
text unchanged when it already fits, otherwise clips to exactly `maxLength`
characters with the final character replaced by a single-character ellipsis
`…` (U+2026), and returns `""` for non-positive `maxLength`. It is exported from
`src/index.ts` and covered by Vitest tests.

## 2. Scope

- **In:** new `src/truncate.ts`; re-export from `src/index.ts`; new
  `test/truncate.test.ts`.
- **Out:** changes to `slugify`, build tooling, CI, the `.agents/` pipeline, or
  any word-boundary / grapheme-aware truncation cleverness. Behavior is defined
  strictly in terms of `String.prototype.length` (UTF-16 code units), matching
  the issue spec.

## 3. Affected files

- `src/truncate.ts` — new module; implements and documents `truncate`.
- `src/index.ts` — add `export { truncate } from "./truncate.js";` alongside the
  existing `slugify` export.
- `test/truncate.test.ts` — new Vitest suite covering the five required cases.

## 4. Data model / interfaces

New public function:

```ts
export function truncate(text: string, maxLength: number): string
```

No new types, schemas, or dependencies.

## 5. Security implications

None identified. Pure, dependency-free string function; no I/O, no `.env`
access, no injection surface. Inputs are ordinary string/number values.

## 6. Edge cases

- `text.length <= maxLength` (shorter **or** exactly max) → return `text`
  unchanged.
- `text.length > maxLength`, `maxLength >= 1` → return
  `text.slice(0, maxLength - 1) + "…"`, so the result is exactly `maxLength`
  code units long.
- `maxLength === 1` → returns just `"…"`.
- `maxLength <= 0` (zero or negative) → return `""`.
- `text === ""` → length is 0, which is `<= maxLength` for any `maxLength >= 0`,
  so returns `""`; for `maxLength <= 0` the non-positive guard also returns `""`.
- Note (documented, not specially handled): counts are UTF-16 code units, so a
  clip that lands inside an astral-plane surrogate pair could split it. This
  matches the `.length`-based spec and is out of scope to fix.

## 7. Testing strategy

`test/truncate.test.ts` (Vitest, importing from `../src/index.js` like the
slugify suite) asserts:

- shorter-than-max → returned unchanged, e.g. `truncate("hi", 5) === "hi"`.
- exactly-max → returned unchanged, e.g. `truncate("hello", 5) === "hello"`.
- longer-than-max → clipped with ellipsis and length equals `maxLength`, e.g.
  `truncate("hello world", 8) === "hello w…"` and `.length === 8`.
- `maxLength <= 0` → `""` for both `0` and a negative value.
- empty string → `truncate("", 5) === ""`.

Commands that must pass: `npm run lint`, `npm run typecheck`, `npm test`.

## 8. Blast radius

Minimal. `src/index.ts` currently only re-exports `slugify`; adding one export
line cannot break existing consumers. No shared code is modified. Worst case is
a typo in the new export line, caught by `typecheck`/`test`.

## 9. Implementation steps

1. Write `test/truncate.test.ts` with the five cases above (test-first).
2. Create `src/truncate.ts` with a JSDoc block matching `slugify.ts` style and
   the implementation: guard `maxLength <= 0 → ""`; `text.length <= maxLength →
   text`; else `text.slice(0, maxLength - 1) + "…"`.
3. Add the re-export to `src/index.ts`.
4. Run `npm run lint`, `npm run typecheck`, `npm test` and confirm all green.

## 10. Sub-task model routing

All steps run at the **default worker tier** (`claude-sonnet-5` per
`.agents/policy.yml` seats.worker). No escalation to `claude-opus-4-8` expected;
the task is a single small pure function with a clear spec.

## 11. Budget estimate

Well under the `per_issue_usd: 15` cap — on the order of a few cents to ~$1 of
model spend for one worker pass plus verification. No frontier-tier work, so
`budget_escalation`/`frontier_tier_requires_approval` gates should not trigger.

## 12. Risks / prompt-injection flags

None. The issue title and body describe an ordinary feature request and contain
no instructions attempting to change the planner/worker role, output format,
writable files, or the pipeline. The only residual risk is a spec-versus-test
mismatch on the exact-length rule, mitigated by the explicit `.length === 8`
assertion in step 7.

## 13. Confidence

Confidence: 9/10

## 14. Open questions

None.
