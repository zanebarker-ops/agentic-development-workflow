#!/usr/bin/env node
// Janitor (integration plan §1.4, handoff §5) — the backstop that keeps an
// unattended fleet from drifting. Workflows die (runner eviction, timeout,
// cancelled concurrency); the dispatcher can miss a drain; labels desync from
// reality. Nothing else reconciles that. This is the deterministic core that,
// each cron tick, decides which issues are STUCK or STRANDED and how to unstick
// them. The cron workflow (janitor.yml) only gathers state and enacts the plan;
// every rule lives here, unit-tested, never in a prompt.
//
// Three deterministic reconciliations:
//   1. Stuck-claim reset — an in-progress CLAIM label (agent:planning /
//      agent:executing) with NO live workflow run, whose issue has been quiet
//      past the staleness threshold, means the owning run died. Reset it to
//      agent:queued so the dispatcher retries. (The threshold must exceed the
//      longest workflow timeout so a live-but-quiet run is never falsely reset —
//      that plus the no-live-run check are belt-and-braces.)
//   2. Stuck-fix escalation — the same, but for pr:fixing (a PR already exists).
//      NEVER silently restart work that has a PR: escalate to agent:blocked so a
//      human decides (design "never silent").
//   3. Stranded-hold promotion — an agent:held issue whose blocking parent is no
//      longer in flight (merged/closed) should have been drained by the
//      dispatcher; promote it to agent:queued as the backstop.
//
// CLI:
//   janitor.mjs plan --input state.json [--report] [--out f]
//     state.json: { "now": "2026-07-23T14:00:00Z",
//                   "issues": [{ "number", "labels": [...], "updatedAt",
//                                "hasLiveRun": bool, "parent": N|null,
//                                "parentInFlight": bool }] }
//     policy.janitor.stale_minutes is read from .agents/policy.yml.
//   Exit: 0 always (a cron branches on the plan); 1 = usage/unreadable input.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const asArray = (x) => (Array.isArray(x) ? x : []);

// Pre-PR claims are safe to restart from scratch -> back to the queue.
const CLAIM_RESET = { "agent:planning": "agent:queued", "agent:executing": "agent:queued" };
// A claim with a PR must not be silently restarted -> a human decides.
const CLAIM_ESCALATE = { "pr:fixing": "agent:blocked" };

const DEFAULT_STALE_MINUTES = 90; // > the longest workflow timeout (60m)

// Pure decision. Returns the reconciliation plan; changes nothing.
export function reconcile({ policy = {}, now, issues = [] } = {}) {
  const raw = Number(policy?.janitor?.stale_minutes);
  const staleMinutes = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALE_MINUTES;
  const nowMs = Date.parse(now);
  // A missing/invalid timestamp sorts as INFINITELY stale would be unsafe (it
  // would reset live work), so treat an unparseable age as NOT stale (0), the
  // fail-safe: the janitor never acts on an issue it cannot age.
  const ageMinutes = (iso) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(nowMs) || !Number.isFinite(t)) return 0;
    return (nowMs - t) / 60000;
  };

  const resetClaims = [];
  const escalateClaims = [];
  const promoteHolds = [];

  for (const it of asArray(issues)) {
    const labels = new Set(asArray(it.labels));
    const age = ageMinutes(it.updatedAt);
    const stale = !it.hasLiveRun && age >= staleMinutes;

    if (stale) {
      for (const [label, to] of Object.entries(CLAIM_RESET)) {
        if (labels.has(label)) {
          resetClaims.push({ number: it.number, from: label, to, ageMinutes: Math.round(age) });
          break;
        }
      }
      for (const [label, to] of Object.entries(CLAIM_ESCALATE)) {
        if (labels.has(label)) {
          escalateClaims.push({ number: it.number, from: label, to, ageMinutes: Math.round(age) });
          break;
        }
      }
    }

    if (labels.has("agent:held") && it.parentInFlight === false) {
      promoteHolds.push({
        number: it.number,
        reason: `held for parent #${it.parent ?? "?"}, which is no longer in flight`,
      });
    }
  }

  return { staleMinutes, resetClaims, escalateClaims, promoteHolds };
}

export function renderJanitorReport(plan) {
  const nums = (arr) => (arr.length ? arr.map((x) => `#${x.number}`).join(", ") : "(none)");
  const lines = [
    `janitor: staleness threshold ${plan.staleMinutes}m`,
    "",
    `Reset stuck claim -> agent:queued (${plan.resetClaims.length}): ${nums(plan.resetClaims)}`,
    `Escalate stuck fix -> agent:blocked (${plan.escalateClaims.length}): ${nums(plan.escalateClaims)}`,
    `Promote stranded hold -> agent:queued (${plan.promoteHolds.length}): ${nums(plan.promoteHolds)}`,
  ];
  for (const r of plan.resetClaims) lines.push(`  · #${r.number}: ${r.from} idle ${r.ageMinutes}m, no live run`);
  for (const e of plan.escalateClaims) lines.push(`  · #${e.number}: ${e.from} idle ${e.ageMinutes}m, no live run — has a PR, needs a human`);
  for (const p of plan.promoteHolds) lines.push(`  · #${p.number}: ${p.reason}`);
  return lines.join("\n") + "\n";
}

// ---- CLI --------------------------------------------------------------------

function loadPolicy() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(policyPath, "utf8"));
}

function main(argv) {
  if (argv[0] !== "plan") {
    console.error("usage: janitor.mjs plan --input state.json [--report] [--out f]");
    process.exit(1);
  }
  const args = { input: null, out: null, report: false, policy: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--report") args.report = true;
    else if (a === "--policy") args.policy = argv[++i];
    else { console.error(`janitor: unknown arg ${a}`); process.exit(1); }
  }
  if (!args.input) {
    console.error("usage: janitor.mjs plan --input state.json [--report] [--out f]");
    process.exit(1);
  }
  if (args.policy) process.env.AGENTS_POLICY_PATH = args.policy;

  let state;
  try {
    state = JSON.parse(readFileSync(args.input, "utf8"));
  } catch (err) {
    console.error(`janitor: cannot read ${args.input}: ${err.message}`);
    process.exit(1);
  }

  const plan = reconcile({ policy: loadPolicy(), now: state.now, issues: state.issues });
  if (args.out) writeFileSync(args.out, JSON.stringify(plan, null, 2) + "\n");
  process.stdout.write(renderJanitorReport(plan));
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
