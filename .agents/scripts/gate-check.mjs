#!/usr/bin/env node
// Domain gate contract (integration plan §1.3) — the reusability seam.
//
// The engine's binding merge gate is "required checks green on the PR head SHA."
// This module generalizes WHICH checks are required from a hardcoded list into a
// DECLARED, per-repo gate list read from policy (`gates.required`). SafeGamer
// supplies the gate *implementations* (playwright-smoke, supabase-safety); the
// engine only knows the *names* and whether each one's check-run is green. That
// one seam is what makes the engine a platform, not a single-app tool.
//
// It is the single resolver for two questions:
//   1. WHAT gates are required?           -> resolveRequiredGates(policy)
//   2. Are they satisfied on this SHA?    -> evaluateGates({ checkRuns, required })
//
// A gate is satisfied only if it produced >=1 check-run and EVERY run for that
// name concluded "success". Anything else — missing, failure, neutral, cancelled,
// timed_out, or still-pending (null) — is NOT satisfied. Ambiguous output must
// never count as passed (design §7 "FAILED never passes"; merge-gate.mjs holds
// the same rule for the merge decision — kept independent on purpose so neither
// module can weaken the other).
//
// CLI:
//   gate-check.mjs list [--policy path]
//       -> prints the required gate names as a JSON array (or [] if undeclared).
//          Used by merge-gate.sh and ci.yml so the gate list has one source.
//   gate-check.mjs eval --checks checks.json [--required a,b,c] [--report] [--out f]
//       -> evaluates check-runs against the required list.
//          --required overrides policy; otherwise policy.gates.required is used.
//          checks.json: [{ "name": "...", "conclusion": "success" | null | ... }]
//   Exit: 0 = satisfied (or --report / list), 30 = gate blocks, 1 = usage/error.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const asArray = (x) => (Array.isArray(x) ? x : []);

// ---- Pure core --------------------------------------------------------------

// The declared required-gate list, in declaration order, de-duplicated. A repo
// with no `gates.required` returns [] — callers decide whether an empty contract
// is acceptable (it is vacuously satisfied) or a misconfiguration to warn about.
export function resolveRequiredGates(policy) {
  const raw = policy?.gates?.required;
  const names = asArray(raw)
    .map((n) => String(n).trim())
    .filter(Boolean);
  return [...new Set(names)];
}

// Evaluate check-runs against the required gate names. Same "ambiguous never
// passes" semantics as merge-gate.mjs's checksSatisfied, kept standalone so this
// module carries no dependency on the merge gate.
export function evaluateGates({ checkRuns, required } = {}) {
  const runsByName = new Map();
  for (const c of asArray(checkRuns)) {
    if (!c || c.name == null) continue;
    if (!runsByName.has(c.name)) runsByName.set(c.name, []);
    runsByName.get(c.name).push(c.conclusion ?? null);
  }

  const satisfied = [];
  const missing = [];
  const failed = [];
  for (const name of asArray(required)) {
    const concls = runsByName.get(name);
    if (!concls || concls.length === 0) {
      missing.push(name);
    } else if (!concls.every((c) => c === "success")) {
      failed.push({ name, conclusions: concls });
    } else {
      satisfied.push(name);
    }
  }
  return { ok: missing.length === 0 && failed.length === 0, satisfied, missing, failed };
}

export function renderGateReport(result, { dryRun = false, required = [] } = {}) {
  const head = dryRun
    ? result.ok
      ? "gate-check: WOULD PASS ✅ (report-only)"
      : "gate-check: WOULD BLOCK ⛔ (report-only)"
    : result.ok
      ? "gate-check: PASS ✅"
      : "gate-check: BLOCK ⛔";
  const lines = [head, "", `Required gates (${required.length}): ${required.length ? required.join(", ") : "(none declared)"}`];
  if (result.satisfied.length) lines.push(`Green: ${result.satisfied.join(", ")}`);
  if (result.missing.length) lines.push(`Not reported: ${result.missing.join(", ")}`);
  if (result.failed.length) {
    lines.push(
      `Not green: ${result.failed.map((f) => `${f.name} (${f.conclusions.map((c) => c ?? "pending").join("/")})`).join(", ")}`,
    );
  }
  return lines.join("\n") + "\n";
}

// ---- Policy loading (mirrors policy-get.mjs so there is one behavior) --------

function loadPolicy() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(policyPath, "utf8"));
}

// ---- CLI --------------------------------------------------------------------

function main(argv) {
  const sub = argv[0];

  if (sub === "list") {
    let policyPath = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--policy") policyPath = argv[++i];
      else { console.error(`gate-check: unknown arg ${argv[i]}`); process.exit(1); }
    }
    if (policyPath) process.env.AGENTS_POLICY_PATH = policyPath;
    const required = resolveRequiredGates(loadPolicy());
    if (required.length === 0) {
      console.error("gate-check: NOTICE — policy.gates.required is empty/undeclared; gate verification is vacuous.");
    }
    process.stdout.write(JSON.stringify(required) + "\n");
    process.exit(0);
  }

  if (sub === "eval") {
    const args = { checks: null, required: null, report: false, out: null, policy: null };
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--checks") args.checks = argv[++i];
      else if (a === "--required") args.required = argv[++i];
      else if (a === "--report") args.report = true;
      else if (a === "--out") args.out = argv[++i];
      else if (a === "--policy") args.policy = argv[++i];
      else { console.error(`gate-check: unknown arg ${a}`); process.exit(1); }
    }
    if (!args.checks) {
      console.error("usage: gate-check.mjs eval --checks checks.json [--required a,b,c] [--report] [--out f]");
      process.exit(1);
    }
    if (args.policy) process.env.AGENTS_POLICY_PATH = args.policy;

    let checkRuns;
    try {
      checkRuns = JSON.parse(readFileSync(args.checks, "utf8"));
    } catch (err) {
      console.error(`gate-check: cannot read ${args.checks}: ${err.message}`);
      process.exit(1);
    }

    const required =
      args.required != null
        ? args.required.split(",").map((s) => s.trim()).filter(Boolean)
        : resolveRequiredGates(loadPolicy());

    const result = evaluateGates({ checkRuns, required });
    if (args.out) writeFileSync(args.out, JSON.stringify({ ...result, required }, null, 2) + "\n");
    process.stdout.write(renderGateReport(result, { dryRun: args.report, required }));
    process.exit(args.report ? 0 : result.ok ? 0 : 30);
  }

  console.error("usage: gate-check.mjs <list|eval> ...");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
