#!/usr/bin/env node
// Merge gate — pure, deterministic logic (design §7 "Chain of custody").
//
// The merge-gate bot is the only identity allowed to merge (design §13.5). This
// module is the deterministic core it runs; merge-gate.sh gathers the inputs via
// `gh` and calls this. Keeping the logic here (not in the shell, not in a prompt)
// makes it unit-testable and impossible for a model to forget.
//
// It answers three questions, all as fixed-string / set operations:
//   1. Are all REQUIRED Reviewed-By trailers present? (whole-line match, §7)
//   2. Are all REQUIRED binding checks green against the PR head SHA?
//      (ambiguous/neutral/missing => NOT satisfied — FAILED never passes, §7)
//   3. What squash body preserves every Reviewed-By trailer through the squash
//      merge? (field lesson: squash silently strips trailers, so the *next* gate
//      run rejects already-reviewed work.)
//
// CLI (used by merge-gate.sh):
//   node merge-gate.mjs --input gathered.json [--out result.json]
//     [--squash-body-out body.txt] [--report]
// gathered.json shape:
//   { "summary": "PR body prose (trailers optional)",
//     "commits": ["<full commit message>", ...],
//     "checkRuns": [{ "name": "ci / checks", "conclusion": "success" }, ...],
//     "requiredTrailers": ["Reviewed-By: security-auditor", ...],
//     "requiredChecks": ["ci / checks", ...],
//     "extraTrailers": ["Reviewed-By: openai/review-correctness", ...] }
// Exit: 0 = would merge (or --report), 30 = blocked, 1 = usage/internal error.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Coerce to an array — a gather step that fails (e.g. a 403 reading the Checks
// API) can hand us null/undefined; the gate must degrade, never crash.
const asArray = (x) => (Array.isArray(x) ? x : []);

const TRAILER_KEY = "Reviewed-By";
// Whole-line trailer: "Reviewed-By: <value>" with the value trimmed. Fixed-string
// key match (design §7 "fixed-string whole-line match").
const TRAILER_RE = new RegExp(`^${TRAILER_KEY}:[ \\t]+(\\S.*?)[ \\t]*$`);

export function extractReviewedBy(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = TRAILER_RE.exec(line);
    if (m) out.push(`${TRAILER_KEY}: ${m[1]}`);
  }
  return out;
}

export function stripReviewedBy(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((line) => !TRAILER_RE.test(line))
    .join("\n");
}

// Every REQUIRED trailer must appear (as a whole-line fixed-string match) in at
// least one commit message OR among the merge-time extra trailers. Panel
// approvals can only arrive as extraTrailers (they are added at merge time, not
// on the branch commits, §7), so a required trailer they satisfy must be honored
// here — otherwise a merge-time trailer that cannot satisfy the requirement is
// useless. Missing from BOTH sources => the gate blocks (design §7).
export function verifyTrailers({ commitMessages, required, extraTrailers } = {}) {
  const present = new Set([
    ...asArray(commitMessages).flatMap(extractReviewedBy),
    // extraTrailers are discrete trailer strings (not commit bodies); trim each
    // before the line-anchored match, exactly as buildSquashBody does.
    ...asArray(extraTrailers).flatMap((t) => extractReviewedBy(String(t).trim())),
  ]);
  const missing = asArray(required).filter((r) => !present.has(r));
  return { ok: missing.length === 0, missing, present: [...present].sort() };
}

// A required check is satisfied only if it produced at least one run and EVERY
// run for that name concluded "success". Anything else (missing, failure,
// neutral, cancelled, timed_out, still pending => null) is NOT satisfied:
// ambiguous output must never count as passed (design §7, §6 FAILED rule).
export function checksSatisfied({ checkRuns, required } = {}) {
  const runsByName = new Map();
  for (const c of asArray(checkRuns)) {
    if (!runsByName.has(c.name)) runsByName.set(c.name, []);
    runsByName.get(c.name).push(c.conclusion ?? null);
  }
  const missing = [];
  const failed = [];
  for (const name of asArray(required)) {
    const concls = runsByName.get(name);
    if (!concls || concls.length === 0) {
      missing.push(name);
    } else if (!concls.every((c) => c === "success")) {
      failed.push({ name, conclusions: concls });
    }
  }
  return { ok: missing.length === 0 && failed.length === 0, missing, failed };
}

// Rebuild the squash-merge body so it carries EVERY Reviewed-By trailer: those
// already on the branch commits plus merge-time additions (panel verdicts add
// `Reviewed-By: <vendor>/<seat>`, §7). Deduped, stably sorted, in one trailer
// block after the prose — so the next gate run still sees them (field lesson).
export function buildSquashBody({ summary = "", commits, extraTrailers } = {}) {
  const harvested = [
    ...extractReviewedBy(summary),
    ...asArray(commits).flatMap(extractReviewedBy),
    ...asArray(extraTrailers).map((t) => String(t).trim()).filter(Boolean),
  ];
  const trailers = [...new Set(harvested)].sort();

  const prose = stripReviewedBy(summary).replace(/\n{3,}/g, "\n\n").trim();
  const parts = [];
  if (prose) parts.push(prose);
  if (trailers.length) parts.push(trailers.join("\n"));
  return parts.join("\n\n") + "\n";
}

// Top-level combine: the whole gate decision plus the body to merge with.
export function evaluate({
  summary = "",
  commits = [],
  checkRuns = [],
  requiredTrailers = [],
  requiredChecks = [],
  extraTrailers = [],
} = {}) {
  const trailers = verifyTrailers({ commitMessages: commits, required: requiredTrailers, extraTrailers });
  const checks = checksSatisfied({ checkRuns, required: requiredChecks });
  const squashBody = buildSquashBody({ summary, commits, extraTrailers });

  const reasons = [];
  if (!trailers.ok) reasons.push(`missing required trailer(s): ${trailers.missing.join(", ")}`);
  if (checks.missing.length) reasons.push(`required check(s) not reported: ${checks.missing.join(", ")}`);
  if (checks.failed.length) {
    reasons.push(
      `required check(s) not green: ${checks.failed.map((f) => `${f.name} (${f.conclusions.join("/")})`).join(", ")}`,
    );
  }

  return { ok: trailers.ok && checks.ok, reasons, trailers, checks, squashBody };
}

export function renderReport(result, { dryRun }) {
  const head = dryRun
    ? result.ok
      ? "merge-gate: WOULD MERGE ✅ (report-only; nothing merged)"
      : "merge-gate: WOULD BLOCK ⛔ (report-only; nothing merged)"
    : result.ok
      ? "merge-gate: PASS ✅"
      : "merge-gate: BLOCK ⛔";
  const lines = [head];
  if (result.reasons.length) {
    lines.push("", "Blocking reasons:");
    for (const r of result.reasons) lines.push(`  - ${r}`);
  }
  lines.push(
    "",
    `Trailers present: ${result.trailers.present.length ? result.trailers.present.join(", ") : "(none)"}`,
  );
  return lines.join("\n") + "\n";
}

function main(argv) {
  const args = { input: null, out: null, squashBodyOut: null, report: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--squash-body-out") args.squashBodyOut = argv[++i];
    else if (a === "--report") args.report = true;
    else { console.error(`merge-gate: unknown arg ${a}`); process.exit(1); }
  }
  if (!args.input) {
    console.error("usage: merge-gate.mjs --input gathered.json [--out f] [--squash-body-out f] [--report]");
    process.exit(1);
  }

  let gathered;
  try {
    gathered = JSON.parse(readFileSync(args.input, "utf8"));
  } catch (err) {
    console.error(`merge-gate: cannot read ${args.input}: ${err.message}`);
    process.exit(1);
  }

  const result = evaluate(gathered);
  if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2) + "\n");
  if (args.squashBodyOut) writeFileSync(args.squashBodyOut, result.squashBody);
  process.stdout.write(renderReport(result, { dryRun: args.report }));

  process.exit(args.report ? 0 : result.ok ? 0 : 30);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
