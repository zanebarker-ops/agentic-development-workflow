import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { resolvePricing, costOf, summarize, evaluate } from "./cost-ledger.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cost-ledger.mjs");

// $/1M tokens.
const PRICING = {
  "claude-sonnet-5": { input: 3, output: 15 },
  "claude-opus-4-8": { input: 15, output: 75 },
};

// ---- resolvePricing ---------------------------------------------------------

test("resolvePricing reads the per-model rate table; undeclared -> {}", () => {
  assert.deepEqual(resolvePricing({ budgets: { pricing: PRICING } })["claude-sonnet-5"], { input: 3, output: 15 });
  assert.deepEqual(resolvePricing({}), {});
  assert.deepEqual(resolvePricing({ budgets: {} }), {});
});

// ---- costOf -----------------------------------------------------------------

test("costOf prices a run from input/output tokens", () => {
  // 1M in @ $3 + 0.5M out @ $15 = 3 + 7.5 = 10.5
  const c = costOf({ model: "claude-sonnet-5", inputTokens: 1_000_000, outputTokens: 500_000 }, PRICING);
  assert.equal(c.priced, true);
  assert.equal(c.usd, 10.5);
});

test("costOf on an unknown model is unpriced, never silently $0-and-forgotten", () => {
  const c = costOf({ model: "mystery-model", inputTokens: 1_000_000, outputTokens: 1_000_000 }, PRICING);
  assert.equal(c.priced, false);
  assert.equal(c.usd, 0);
});

test("costOf tolerates missing/NaN token counts", () => {
  const c = costOf({ model: "claude-sonnet-5" }, PRICING);
  assert.equal(c.usd, 0);
  assert.equal(c.priced, true);
});

// ---- summarize --------------------------------------------------------------

const REC = (o) => ({ issue: 7, seat: "worker", vendor: "anthropic", model: "claude-sonnet-5", usd: 1, priced: true, month: "2026-07", ...o });

test("summarize sums per-issue and per-month, counting unpriced separately", () => {
  const records = [
    REC({ issue: 7, usd: 2 }),
    REC({ issue: 7, usd: 3 }),
    REC({ issue: 9, usd: 5 }), // other issue, same month
    REC({ issue: 7, usd: 0, priced: false }), // unpriced, July
    REC({ issue: 7, usd: 4, month: "2026-06" }), // issue 7, other month
  ];
  const s = summarize({ records, issue: 7, month: "2026-07" });
  // per-issue is LIFETIME (all months) — matches the original budget-gate.
  assert.equal(s.issueUsd, 9); // 2 + 3 + 0(unpriced) + 4(June)
  assert.equal(s.monthUsd, 10); // July only: 2 + 3 + 5 (issue 9)
  assert.equal(s.unpricedIssue, 1);
  assert.equal(s.unpricedMonth, 1);
});

test("summarize with issue 'unknown' attributes nothing per-issue", () => {
  const records = [REC({ issue: "unknown", usd: 2 }), REC({ issue: "unknown", usd: 3 })];
  const s = summarize({ records, issue: "unknown", month: "2026-07" });
  assert.equal(s.issueUsd, 0);
  assert.equal(s.monthUsd, 5);
});

// ---- evaluate ---------------------------------------------------------------

const CAPS = { per_issue_usd: 15, monthly_usd: 400 };

test("evaluate: under both caps -> ok", () => {
  const r = evaluate({ records: [REC({ usd: 5 })], issue: 7, month: "2026-07", caps: CAPS });
  assert.equal(r.ok, true);
  assert.equal(r.deny, false);
});

test("evaluate: per-issue cap reached -> deny", () => {
  const r = evaluate({ records: [REC({ usd: 15 })], issue: 7, month: "2026-07", caps: CAPS });
  assert.equal(r.deny, true);
  assert.match(r.reasons.join(" "), /per-issue cap/);
});

test("evaluate: monthly cap reached -> deny even for issue 'unknown'", () => {
  const records = [REC({ issue: "unknown", usd: 400 })];
  const r = evaluate({ records, issue: "unknown", month: "2026-07", caps: CAPS });
  assert.equal(r.deny, true);
  assert.match(r.reasons.join(" "), /monthly cap/);
});

test("evaluate: unpriced spend is a loud reason but not itself a deny", () => {
  const r = evaluate({ records: [REC({ usd: 0, priced: false })], issue: 7, month: "2026-07", caps: CAPS });
  assert.equal(r.deny, false);
  assert.match(r.reasons.join(" "), /unpriced/);
  assert.match(r.reasons.join(" "), /UNDER-COUNTED/);
});

test("evaluate tolerates entirely missing input (fail-safe: no records -> pass)", () => {
  const r = evaluate();
  assert.equal(r.ok, true);
});

// ---- CLI: record -> check round-trip ----------------------------------------

test("CLI record prices a run and check enforces the cap (binding exits 3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const policyPath = join(dir, "policy.yml");
  writeFileSync(
    policyPath,
    "budgets:\n  per_issue_usd: 10\n  monthly_usd: 400\n  pricing:\n    m1: { input: 3, output: 15 }\n",
  );
  const run = (args) => spawnSync("node", [CLI, ...args, "--policy", policyPath], { encoding: "utf8" });

  // Record 2M output @ $15/M = $30 on issue 7 -> over the $10 per-issue cap.
  const rec = run(["record", "--ledger", dir, "--issue", "7", "--seat", "worker", "--vendor", "anthropic", "--model", "m1", "--in", "0", "--out", "2000000", "--month", "2026-07"]);
  assert.equal(rec.status, 0, rec.stderr);
  const line = JSON.parse(readFileSync(join(dir, "ledger.jsonl"), "utf8").trim());
  assert.equal(line.usd, 30);
  assert.equal(line.priced, true);

  // Binding check -> DENY, exit 3.
  const bind = run(["check", "--ledger", dir, "--issue", "7", "--month", "2026-07"]);
  assert.equal(bind.status, 3, bind.stdout + bind.stderr);
  assert.match(bind.stdout, /DENY/);

  // Report (shadow) check -> WOULD DENY but exit 0.
  const shadow = run(["check", "--ledger", dir, "--issue", "7", "--month", "2026-07", "--report"]);
  assert.equal(shadow.status, 0, shadow.stderr);
  assert.match(shadow.stdout, /WOULD DENY/);
});

test("CLI record on an unknown model writes an unpriced record; check warns, does not deny", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const policyPath = join(dir, "policy.yml");
  writeFileSync(policyPath, "budgets:\n  per_issue_usd: 10\n  monthly_usd: 400\n  pricing: {}\n");
  const run = (args) => spawnSync("node", [CLI, ...args, "--policy", policyPath], { encoding: "utf8" });

  run(["record", "--ledger", dir, "--issue", "7", "--seat", "worker", "--vendor", "anthropic", "--model", "unknown-x", "--in", "9000000", "--out", "9000000", "--month", "2026-07"]);
  const line = JSON.parse(readFileSync(join(dir, "ledger.jsonl"), "utf8").trim());
  assert.equal(line.priced, false);
  assert.equal(line.usd, 0);

  const chk = run(["check", "--ledger", dir, "--issue", "7", "--month", "2026-07"]);
  assert.equal(chk.status, 0, chk.stdout); // unpriced does not deny
  assert.match(chk.stdout, /unpriced/);
});

test("CLI check on an empty/missing ledger passes (vacuous, exit 0)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const res = spawnSync("node", [CLI, "check", "--ledger", join(dir, "nope"), "--issue", "7", "--month", "2026-07"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
});
