#!/usr/bin/env node
// Cost ledger (integration plan §1.4) — real per-issue / monthly spend tracking.
//
// The budget gate (budget-gate.sh) has always had the ENFORCEMENT seam — sum the
// ledger, deny past the cap — but nothing computed a cost and there was no
// verified pricing, so it passed vacuously ("an unverified rate makes the cap
// meaningless, so we do not pretend to debit"). This is the deterministic core
// that closes that gap: it prices a seat run from a declared per-model rate table,
// appends a ledger record, and sums the ledger to decide the gate. All math lives
// here, unit-tested — never in a prompt, never as inline jq the gate can get wrong.
//
// Principle (design §9, budget-gate.sh): never silently under-debit, never
// silently pass a real overage. A model with no declared rate is recorded
// `priced: false` (NOT $0-and-forgotten); `check` surfaces unpriced spend loudly.
//
// Pure functions:
//   resolvePricing(policy)                         -> { model: {input,output} }  ($/1M tok)
//   costOf({ model, inputTokens, outputTokens }, pricing) -> { usd, priced }
//   summarize({ records, issue, month })           -> { issueUsd, monthUsd, unpriced… }
//   evaluate({ records, issue, month, caps })      -> { ok, reasons, … }
//
// CLI (used by budget-gate.sh and the seat workflows):
//   cost-ledger.mjs cost-of --model M --in N --out N [--policy p]
//       -> prints the run's USD (for a debit).
//   cost-ledger.mjs record  --ledger DIR --issue N|unknown --seat S --vendor V
//                           --model M --in N --out N --month YYYY-MM [--policy p]
//       -> appends one priced JSONL record to DIR/ledger.jsonl.
//   cost-ledger.mjs check   --ledger DIR --issue N|unknown --month YYYY-MM
//                           [--report] [--policy p]
//       -> sums the ledger, enforces caps. Exit 3 = DENY (over cap); 0 = ok/report.
//          --report computes and prints WOULD-DENY but never exits non-zero
//          (shadow calibration before the ledger enforces).

import { readFileSync, appendFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const asArray = (x) => (Array.isArray(x) ? x : []);
const num = (x) => (Number.isFinite(x) ? x : 0);
const round = (usd) => Math.round(usd * 1e6) / 1e6; // kill float noise, keep sub-cent

// ---- Pure core --------------------------------------------------------------

// The declared per-model rate table: model -> { input, output } in USD per 1M
// tokens. Undeclared/absent -> {} (every run then prices as unpriced; the gate
// stays vacuous and says so — same honesty as "no ledger yet").
export function resolvePricing(policy) {
  const raw = policy?.budgets?.pricing;
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [model, rate] of Object.entries(raw)) {
    if (!rate || typeof rate !== "object") continue;
    out[model] = { input: num(Number(rate.input)), output: num(Number(rate.output)) };
  }
  return out;
}

// Price one seat run. A model with no rate -> { usd: 0, priced: false } so the
// caller can flag unpriced spend rather than silently treat it as free.
export function costOf({ model, inputTokens, outputTokens } = {}, pricing = {}) {
  const rate = pricing?.[model];
  if (!rate) return { model, usd: 0, priced: false };
  const usd = round((num(Number(inputTokens)) / 1e6) * rate.input + (num(Number(outputTokens)) / 1e6) * rate.output);
  return { model, usd, priced: true };
}

const isUnpriced = (r) => r?.priced === false || r?.usd == null || !Number.isFinite(Number(r.usd));

// Sum the ledger for one issue and one month. `issue` may be the "unknown"
// sentinel (no per-issue attribution — monthly only). Unpriced records are
// counted separately so the caller can warn that spend is under-counted.
export function summarize({ records, issue, month } = {}) {
  const recs = asArray(records);
  const sameIssue = (r) => issue !== "unknown" && issue != null && String(r.issue) === String(issue);
  const sameMonth = (r) => r.month === month;

  let issueUsd = 0;
  let monthUsd = 0;
  let unpricedIssue = 0;
  let unpricedMonth = 0;
  for (const r of recs) {
    const unp = isUnpriced(r);
    const usd = unp ? 0 : num(Number(r.usd));
    if (sameIssue(r)) {
      issueUsd += usd;
      if (unp) unpricedIssue++;
    }
    if (sameMonth(r)) {
      monthUsd += usd;
      if (unp) unpricedMonth++;
    }
  }
  return { issueUsd: round(issueUsd), monthUsd: round(monthUsd), unpricedIssue, unpricedMonth };
}

// The gate decision. Deny when a summed cap is reached (>=, matching the prior
// budget-gate). Unpriced spend is a LOUD reason but not itself a deny (the caps
// can't be trusted, but blocking every run before pricing is filled would stall
// the pipeline — the report makes the gap visible; filling budgets.pricing closes
// it). issue "unknown" enforces the monthly cap only.
export function evaluate({ records, issue, month, caps = {} } = {}) {
  const sums = summarize({ records, issue, month });
  const perIssue = Number(caps.per_issue_usd);
  const monthly = Number(caps.monthly_usd);
  const reasons = [];

  if (issue !== "unknown" && issue != null && Number.isFinite(perIssue) && sums.issueUsd >= perIssue) {
    reasons.push(`per-issue cap reached for #${issue}: $${sums.issueUsd} >= $${perIssue}`);
  }
  if (Number.isFinite(monthly) && sums.monthUsd >= monthly) {
    reasons.push(`monthly cap reached (${month}): $${sums.monthUsd} >= $${monthly}`);
  }
  if (sums.unpricedMonth > 0) {
    reasons.push(
      `${sums.unpricedMonth} unpriced record(s) this month — spend is UNDER-COUNTED; fill budgets.pricing so the cap is meaningful`,
    );
  }

  // Deny only on a real cap breach; unpriced is a warning, surfaced in reasons.
  const deny =
    (issue !== "unknown" && issue != null && Number.isFinite(perIssue) && sums.issueUsd >= perIssue) ||
    (Number.isFinite(monthly) && sums.monthUsd >= monthly);
  return { ok: !deny, deny, reasons, ...sums };
}

export function renderLedgerReport(result, { dryRun = false, issue, month } = {}) {
  const head = dryRun
    ? result.deny
      ? "cost-ledger: WOULD DENY ⛔ (report-only; not enforcing)"
      : "cost-ledger: WOULD PASS ✅ (report-only)"
    : result.deny
      ? "cost-ledger: DENY ⛔"
      : "cost-ledger: PASS ✅";
  const lines = [
    head,
    issue === "unknown"
      ? `Spent this month (${month}): $${result.monthUsd} (no per-issue attribution)`
      : `Spent — issue #${issue}: $${result.issueUsd} · month ${month}: $${result.monthUsd}`,
  ];
  for (const r of result.reasons) lines.push(`  - ${r}`);
  return lines.join("\n") + "\n";
}

// ---- Ledger IO --------------------------------------------------------------

function loadPolicy() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(policyPath, "utf8"));
}

// Read every *.jsonl line in the ledger dir into records. A missing dir -> [].
// A malformed line is skipped (never crash the gate on a bad line) but counted.
export function readLedger(dir) {
  if (!dir || !existsSync(dir)) return { records: [], skipped: 0 };
  const records = [];
  let skipped = 0;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        skipped++;
      }
    }
  }
  return { records, skipped };
}

// ---- CLI --------------------------------------------------------------------

function parseFlags(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = spec[argv[i]];
    if (key === true) out[argv[i].replace(/^--/, "")] = true;
    else if (key) out[key] = argv[++i];
    else { console.error(`cost-ledger: unknown arg ${argv[i]}`); process.exit(1); }
  }
  return out;
}

function main(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === "cost-of") {
    const a = parseFlags(rest, { "--model": "model", "--in": "in", "--out": "out", "--policy": "policy" });
    if (!a.model) { console.error("usage: cost-ledger.mjs cost-of --model M --in N --out N"); process.exit(1); }
    if (a.policy) process.env.AGENTS_POLICY_PATH = a.policy;
    const pricing = resolvePricing(loadPolicy());
    const c = costOf({ model: a.model, inputTokens: Number(a.in), outputTokens: Number(a.out) }, pricing);
    process.stdout.write(String(c.usd) + "\n");
    if (!c.priced) console.error(`cost-ledger: NOTICE — no rate for model '${a.model}' in budgets.pricing; recorded unpriced.`);
    process.exit(0);
  }

  if (sub === "record") {
    const a = parseFlags(rest, {
      "--ledger": "ledger", "--issue": "issue", "--seat": "seat", "--vendor": "vendor",
      "--model": "model", "--in": "in", "--out": "out", "--month": "month", "--policy": "policy",
    });
    for (const req of ["ledger", "issue", "seat", "model", "month"]) {
      if (!a[req]) { console.error(`usage: cost-ledger.mjs record --ledger DIR --issue N|unknown --seat S --vendor V --model M --in N --out N --month YYYY-MM (missing --${req})`); process.exit(1); }
    }
    if (a.policy) process.env.AGENTS_POLICY_PATH = a.policy;
    const pricing = resolvePricing(loadPolicy());
    const inputTokens = Number(a.in ?? 0);
    const outputTokens = Number(a.out ?? 0);
    const c = costOf({ model: a.model, inputTokens, outputTokens }, pricing);
    const rec = {
      issue: a.issue === "unknown" ? "unknown" : Number(a.issue),
      seat: a.seat,
      vendor: a.vendor ?? "?",
      model: a.model,
      input_tokens: num(inputTokens),
      output_tokens: num(outputTokens),
      usd: c.usd,
      priced: c.priced,
      month: a.month,
    };
    mkdirSync(a.ledger, { recursive: true });
    appendFileSync(join(a.ledger, "ledger.jsonl"), JSON.stringify(rec) + "\n");
    process.stdout.write(`cost-ledger: recorded $${c.usd}${c.priced ? "" : " (UNPRICED)"} for ${a.seat}/${a.model} on issue ${rec.issue}\n`);
    process.exit(0);
  }

  if (sub === "check") {
    const a = parseFlags(rest, {
      "--ledger": "ledger", "--issue": "issue", "--month": "month", "--report": true, "--policy": "policy",
    });
    if (!a.ledger || !a.issue || !a.month) {
      console.error("usage: cost-ledger.mjs check --ledger DIR --issue N|unknown --month YYYY-MM [--report]");
      process.exit(1);
    }
    if (a.policy) process.env.AGENTS_POLICY_PATH = a.policy;
    const policy = loadPolicy();
    const { records, skipped } = readLedger(a.ledger);
    if (skipped) console.error(`cost-ledger: NOTICE — skipped ${skipped} malformed ledger line(s).`);
    const issue = a.issue === "unknown" ? "unknown" : Number(a.issue);
    const result = evaluate({ records, issue, month: a.month, caps: policy?.budgets ?? {} });
    process.stdout.write(renderLedgerReport(result, { dryRun: !!a.report, issue: a.issue === "unknown" ? "unknown" : issue, month: a.month }));
    process.exit(a.report ? 0 : result.deny ? 3 : 0);
  }

  console.error("usage: cost-ledger.mjs <cost-of|record|check> ...");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
