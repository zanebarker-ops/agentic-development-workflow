import { test } from "node:test";
import assert from "node:assert/strict";
import {
  route,
  dedupKey,
  titleTokens,
  matchForceRoute,
  parseAffectedFiles,
  parseBlastRadius,
} from "./route-discoveries.mjs";

// Default inline policy mirroring .agents/policy.yml discoveries.inline.
const POLICY = (over = {}) => ({
  inline: {
    allowed_categories: ["bug", "test-gap", "docs"],
    max_inline_fixes: 3,
    max_fix_lines: 15,
    default_blast_radius_lines: 40,
    ...(over.inline ?? {}),
  },
  force_route: over.force_route ?? [],
});

const D = (over = {}) => ({
  id: over.id ?? "d1",
  title: over.title ?? "Fix off-by-one in loop",
  description: "desc",
  file: over.file ?? "src/a.ts",
  category: over.category ?? "bug",
  severity: over.severity ?? "P2",
  estimated_lines: over.estimated_lines ?? 5,
  proposed_disposition: over.proposed_disposition ?? "fix_inline",
  ...over,
});

const base = { affectedFiles: ["src/a.ts"], changedFiles: [], blastRadiusLines: 40 };

test("in-scope + bug + small -> inline", () => {
  const r = route({ discoveries: [D()], policy: POLICY(), ...base });
  assert.equal(r.inline.length, 1);
  assert.equal(r.inline[0].id, "d1");
  assert.equal(r.followup.length, 0);
  assert.equal(r.budget.inline_count, 1);
  assert.equal(r.budget.inline_lines, 5);
});

test("out-of-scope -> followup even when proposed_disposition is fix_inline", () => {
  const r = route({
    discoveries: [D({ file: "src/other.ts", proposed_disposition: "fix_inline" })],
    policy: POLICY(),
    ...base,
  });
  assert.equal(r.inline.length, 0);
  assert.equal(r.followup.length, 1);
  assert.match(r.followup[0].reason, /out of scope/);
});

test("a file in the real changed set (not the plan) is in scope", () => {
  const r = route({
    discoveries: [D({ file: "src/touched.ts" })],
    policy: POLICY(),
    affectedFiles: ["src/a.ts"],
    changedFiles: ["src/touched.ts"],
    blastRadiusLines: 40,
  });
  assert.equal(r.inline.length, 1);
});

test("in-scope + security -> followup (category filter, not inline-allowed)", () => {
  const r = route({ discoveries: [D({ category: "security" })], policy: POLICY(), ...base });
  assert.equal(r.inline.length, 0);
  assert.match(r.followup[0].reason, /category 'security' not in inline.allowed_categories/);
});

test("security + P1 -> escalate (force_route), before the category filter", () => {
  const r = route({
    discoveries: [D({ category: "security", severity: "P1" })],
    policy: POLICY({ force_route: [{ category: "security", severity: "P1" }] }),
    ...base,
  });
  assert.equal(r.escalate.length, 1);
  assert.equal(r.followup.length, 0);
  assert.match(r.escalate[0].reason, /force_route match/);
});

test("force_route with an extra key (destructive) matches only when the field equals", () => {
  const rules = [{ category: "schema", destructive: true }];
  const hit = route({ discoveries: [D({ category: "schema", destructive: true })], policy: POLICY({ force_route: rules }), ...base });
  assert.equal(hit.escalate.length, 1);
  const miss = route({ discoveries: [D({ category: "schema", destructive: false, file: "src/a.ts" })], policy: POLICY({ force_route: rules }), ...base });
  assert.equal(miss.escalate.length, 0);
});

test("estimated_lines > max_fix_lines -> followup (too big)", () => {
  const r = route({ discoveries: [D({ estimated_lines: 16 })], policy: POLICY(), ...base });
  assert.equal(r.inline.length, 0);
  assert.match(r.followup[0].reason, /> inline.max_fix_lines 15/);
});

test("4th eligible fix over the count cap -> followup + plan_underscoped", () => {
  const discoveries = [
    D({ id: "a", file: "src/a.ts", estimated_lines: 2 }),
    D({ id: "b", file: "src/a.ts", estimated_lines: 2 }),
    D({ id: "c", file: "src/a.ts", estimated_lines: 2 }),
    D({ id: "d", file: "src/a.ts", estimated_lines: 2 }),
  ];
  const r = route({ discoveries, policy: POLICY(), affectedFiles: ["src/a.ts"], blastRadiusLines: 100 });
  assert.equal(r.inline.length, 3);
  assert.equal(r.followup.length, 1);
  assert.equal(r.followup[0].id, "d");
  assert.match(r.followup[0].reason, /inline count cap reached/);
  assert.equal(r.planUnderscoped, true);
});

test("over blast radius -> followup + plan_underscoped", () => {
  const discoveries = [
    D({ id: "a", file: "src/a.ts", estimated_lines: 8 }),
    D({ id: "b", file: "src/a.ts", estimated_lines: 8 }), // 8+8=16 > 10
  ];
  const r = route({ discoveries, policy: POLICY(), affectedFiles: ["src/a.ts"], blastRadiusLines: 10 });
  assert.equal(r.inline.length, 1);
  assert.equal(r.followup.length, 1);
  assert.match(r.followup[0].reason, /would exceed blast radius \(8\+8 > 10\)/);
  assert.equal(r.planUnderscoped, true);
});

test("crosses hard_cap -> scopeChange flag set", () => {
  // max_inline_fixes 1, 3 eligible, big blast -> 2 bumped -> planUnderscoped,
  // wouldBeInline 3 >= hardCap 3 -> scopeChange.
  const discoveries = [
    D({ id: "a", file: "src/a.ts", estimated_lines: 1 }),
    D({ id: "b", file: "src/a.ts", estimated_lines: 1 }),
    D({ id: "c", file: "src/a.ts", estimated_lines: 1 }),
  ];
  const r = route({
    discoveries,
    policy: POLICY({ inline: { max_inline_fixes: 1 } }),
    affectedFiles: ["src/a.ts"],
    blastRadiusLines: 100,
    hardCap: 3,
  });
  assert.equal(r.planUnderscoped, true);
  assert.equal(r.scopeChange, true);
});

test("plan_underscoped but under hard_cap -> no scopeChange", () => {
  const discoveries = [
    D({ id: "a", file: "src/a.ts", estimated_lines: 1 }),
    D({ id: "b", file: "src/a.ts", estimated_lines: 1 }),
  ];
  const r = route({
    discoveries,
    policy: POLICY({ inline: { max_inline_fixes: 1 } }),
    affectedFiles: ["src/a.ts"],
    blastRadiusLines: 100,
    hardCap: 25,
  });
  assert.equal(r.planUnderscoped, true);
  assert.equal(r.scopeChange, false);
});

test("dedup_key is stable for same basename + same title keyword set", () => {
  // Same file basename and same keyword tokens -> identical key (spec §5: the
  // filer links instead of re-filing). Word order in the title must not matter.
  const k1 = dedupKey("src/a.ts", "Fix null deref in parser");
  const k2 = dedupKey("pkg/src/a.ts", "parser null deref Fix"); // reordered, different dir
  assert.equal(k1, k2);
  const k3 = dedupKey("src/a.ts", "Completely different problem here");
  assert.notEqual(k1, k3);
});

test("titleTokens: lowercased, >=3 chars, unique, first 5, sorted", () => {
  // unique >=3-char tokens in appearance order: fix,the,url,big,problem,now
  // -> first 5 (fix,the,url,big,problem) -> sorted:
  assert.deepEqual(titleTokens("Fix the URL to a1 Big BIG problem now"), ["big", "fix", "problem", "the", "url"]);
  assert.deepEqual(titleTokens(""), []);
});

test("matchForceRoute: empty rules never match; first matching rule returned", () => {
  assert.equal(matchForceRoute(D(), []), null);
  const rule = matchForceRoute(D({ category: "data-loss" }), [{ category: "docs" }, { category: "data-loss" }]);
  assert.deepEqual(rule, { category: "data-loss" });
});

test("empty discoveries -> empty plan, no scope change", () => {
  const r = route({ discoveries: [], policy: POLICY(), ...base });
  assert.deepEqual(r.inline, []);
  assert.deepEqual(r.followup, []);
  assert.deepEqual(r.escalate, []);
  assert.equal(r.scopeChange, false);
});

test("parseAffectedFiles pulls backticked repo-relative paths from the section", () => {
  const plan = [
    "## 2. Scope",
    "- **In:** stuff",
    "## 3. Affected files",
    "- `src/truncate.ts` — new module.",
    "- `src/index.ts` — add an export.",
    "- `test/truncate.test.ts` — new suite.",
    "## 4. Data model",
    "- `not-a-file-in-this-section`",
  ].join("\n");
  assert.deepEqual(parseAffectedFiles(plan), ["src/truncate.ts", "src/index.ts", "test/truncate.test.ts"]);
});

test("parseBlastRadius returns the first integer under the heading, else null", () => {
  assert.equal(parseBlastRadius("## 8. Blast radius\nAbout 12 lines could change.\n"), 12);
  assert.equal(parseBlastRadius("## 8. Blast radius\nMinimal. No shared code.\n"), null);
  assert.equal(parseBlastRadius("no such heading"), null);
});

test("coerces missing/non-array inputs instead of throwing", () => {
  const r = route();
  assert.deepEqual(r.inline, []);
  assert.equal(r.scopeChange, false);
  assert.equal(r.budget.inline_count, 0);
});
