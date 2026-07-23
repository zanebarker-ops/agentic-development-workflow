#!/usr/bin/env node
// Merge queue (integration plan §1.2) — makes parallel merges SAFE.
//
// The engine has a merge *gate* (per-PR: required trailers + gates green on the
// head SHA, in merge-gate.sh) but no *queue* ACROSS concurrent green PRs. Without
// one, N branches each green against an OLD base merge blindly and silently
// clobber each other — the ADR-#62 failure. This is the deterministic core that
// SERIALIZES them: it orders the queue and decides the single action for the PR
// at the front each tick. The driver workflow (a7-merge-queue.yml) only gathers
// PR state and enacts the decision; every rule that could race or clobber lives
// here, unit-tested, never in a prompt or YAML.
//
// The rule per front-of-queue PR (§1.2): rebase onto the latest base → re-run the
// required gates on the rebased head → merge only if STILL green → re-queue
// (never force) on conflict. The engine's actual merge stays the single choke
// point (merge-gate.sh via a6) — the MERGE action HANDS the front PR to it, so
// the queue serializes without duplicating the gate's trailer/draft/UNKNOWN rules.
//
// Two pure functions:
//   orderQueue(prs)                          -> deterministic serialize order
//   decideFront({ pr, requiredGates, checkRuns }) -> the one action for the front
//
// The gate-green check reuses gate-check.mjs's evaluateGates — the ONE gate rule
// (design §7 "FAILED never passes"); the queue does not get its own copy that
// could drift from the contract.
//
// CLI (used by a7-merge-queue.yml):
//   merge-queue.mjs order  --input queue.json [--out f]
//     queue.json: [{ "number": 12, "enqueuedAt": "2026-07-01T…" }, ...]
//   merge-queue.mjs decide --pr pr.json --checks checks.json
//                          [--required a,b,c] [--policy p] [--out f]
//     pr.json:    { "number", "state", "isDraft", "mergeable", "isBehindBase", "headSha" }
//     checks.json:[{ "name": "checks", "conclusion": "success" | null | ... }]
//   Exit: 0 (a driver branches on the emitted action); 1 = usage/unreadable input.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { evaluateGates, resolveRequiredGates } from "./gate-check.mjs";

const asArray = (x) => (Array.isArray(x) ? x : []);

// Deterministic serialize order: FIFO by enqueuedAt, tie-broken by PR number
// ascending. A missing/blank enqueuedAt sorts LAST so an undated PR can never
// jump the queue. Mirrors dispatch.mjs's byAgeThenNumber so both consumers order
// work the same way.
function byAgeThenNumber(a, b) {
  const ca = a.enqueuedAt || "￿";
  const cb = b.enqueuedAt || "￿";
  if (ca < cb) return -1;
  if (ca > cb) return 1;
  return (a.number ?? 0) - (b.number ?? 0);
}

export function orderQueue(prs) {
  return asArray(prs).slice().sort(byAgeThenNumber);
}

// The front-of-queue decision. Serializing means we act on exactly ONE PR per
// tick (the front); the rest wait their turn. Deterministic actions:
//   MERGE   — up to date with base AND every required gate green on the head SHA.
//             The driver hands it to the merge gate (a6); this never merges here.
//   REBASE  — mergeable but behind base: bring the latest base into the head, then
//             re-verify the gates on the rebased head (never merge stale code).
//   REQUEUE — conflicts with base: a rebase needs manual resolution; send it to
//             the back and move on — NEVER force-push a resolution (§1.2).
//   WAIT    — gates still pending on the head, or GitHub has not computed
//             mergeability yet: ambiguous, so hold — never merge on unknown (§7).
//   BLOCK   — a required gate FAILED on the head: not mergeable; escalate.
//   SKIP    — not an open, non-draft PR: it does not belong in the queue.
export function decideFront({ pr = {}, requiredGates = [], checkRuns = [] } = {}) {
  const number = pr.number;

  if (pr.state !== "OPEN" || pr.isDraft === true) {
    return { number, action: "SKIP", reason: "not an open, non-draft PR — removed from the queue" };
  }

  const mergeable = String(pr.mergeable ?? "UNKNOWN").toUpperCase();
  if (mergeable === "CONFLICTING") {
    return {
      number,
      action: "REQUEUE",
      reason: "conflicts with base — needs a manual rebase; requeued behind others (never force-merged)",
    };
  }
  if (mergeable !== "MERGEABLE") {
    return {
      number,
      action: "WAIT",
      reason: "GitHub has not finished computing mergeability (UNKNOWN) — holding rather than merging on ambiguity",
    };
  }

  if (pr.isBehindBase === true) {
    return {
      number,
      action: "REBASE",
      reason: "behind base — bring the latest base into the head, then re-verify gates on the rebased head",
    };
  }

  // Up to date with base: the gates on the head are the last word. Reuse the ONE
  // gate rule for the "all green?" decision so the queue can never pass something
  // the merge gate would fail.
  const gates = evaluateGates({ checkRuns, required: requiredGates });
  if (gates.ok) {
    return { number, action: "MERGE", reason: "up to date with base and every required gate is green", gates };
  }

  // Not all green. The queue must distinguish a GENUINE failure (escalate — a
  // human is needed) from a gate still RUNNING (just wait and retry next tick).
  // evaluateGates lumps a pending run (conclusion null) into `failed` because for
  // the merge GATE "ambiguous never passes"; here we split them: a gate is
  // hard-failed only if it produced a non-null, non-success conclusion. Missing
  // (no run yet) and all-pending (null) gates are WAIT, never BLOCK.
  const hardFailed = gates.failed.filter((f) => f.conclusions.some((c) => c != null && c !== "success"));
  if (hardFailed.length) {
    return {
      number,
      action: "BLOCK",
      reason: `required gate(s) not green: ${hardFailed
        .map((f) => `${f.name} (${f.conclusions.map((c) => c ?? "pending").join("/")})`)
        .join(", ")}`,
      gates,
    };
  }
  const pending = [...gates.missing, ...gates.failed.filter((f) => !hardFailed.includes(f)).map((f) => f.name)];
  return {
    number,
    action: "WAIT",
    reason: `required gate(s) still pending on the head: ${pending.join(", ")}`,
    gates,
  };
}

export function renderQueueReport({ order = [], decision = null } = {}) {
  const lines = [
    `merge-queue: ${order.length} PR(s) in the queue`,
    `Order: ${order.length ? order.map((p) => `#${p.number}`).join(" → ") : "(empty)"}`,
    "",
  ];
  if (decision) {
    lines.push(`Front: #${decision.number} → ${decision.action}`, `  ${decision.reason}`);
  } else {
    lines.push("Front: (none — queue empty)");
  }
  return lines.join("\n") + "\n";
}

// ---- Policy loading (mirrors dispatch.mjs / gate-check.mjs) ------------------

function loadPolicy() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(policyPath, "utf8"));
}

// ---- CLI --------------------------------------------------------------------

function main(argv) {
  const sub = argv[0];

  if (sub === "order") {
    let input = null;
    let out = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--input") input = argv[++i];
      else if (argv[i] === "--out") out = argv[++i];
      else { console.error(`merge-queue: unknown arg ${argv[i]}`); process.exit(1); }
    }
    if (!input) {
      console.error("usage: merge-queue.mjs order --input queue.json [--out f]");
      process.exit(1);
    }
    let queue;
    try {
      queue = JSON.parse(readFileSync(input, "utf8"));
    } catch (err) {
      console.error(`merge-queue: cannot read ${input}: ${err.message}`);
      process.exit(1);
    }
    const order = orderQueue(queue);
    const front = order.length ? order[0].number : null;
    if (out) writeFileSync(out, JSON.stringify({ order, front }, null, 2) + "\n");
    process.stdout.write(
      `merge-queue: ${order.length} PR(s) in the queue\n` +
        `Order: ${order.length ? order.map((p) => `#${p.number}`).join(" → ") : "(empty)"}\n` +
        `Front: ${front != null ? `#${front}` : "(none — queue empty)"}\n`,
    );
    process.exit(0);
  }

  if (sub === "decide") {
    const args = { pr: null, checks: null, required: null, policy: null, out: null };
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--pr") args.pr = argv[++i];
      else if (a === "--checks") args.checks = argv[++i];
      else if (a === "--required") args.required = argv[++i];
      else if (a === "--policy") args.policy = argv[++i];
      else if (a === "--out") args.out = argv[++i];
      else { console.error(`merge-queue: unknown arg ${a}`); process.exit(1); }
    }
    if (!args.pr) {
      console.error("usage: merge-queue.mjs decide --pr pr.json --checks checks.json [--required a,b,c] [--out f]");
      process.exit(1);
    }
    if (args.policy) process.env.AGENTS_POLICY_PATH = args.policy;

    let pr;
    try {
      pr = JSON.parse(readFileSync(args.pr, "utf8"));
    } catch (err) {
      console.error(`merge-queue: cannot read ${args.pr}: ${err.message}`);
      process.exit(1);
    }
    let checkRuns = [];
    if (args.checks) {
      try {
        checkRuns = JSON.parse(readFileSync(args.checks, "utf8"));
      } catch (err) {
        console.error(`merge-queue: cannot read ${args.checks}: ${err.message}`);
        process.exit(1);
      }
    }
    const required =
      args.required != null
        ? args.required.split(",").map((s) => s.trim()).filter(Boolean)
        : resolveRequiredGates(loadPolicy());

    const decision = decideFront({ pr, requiredGates: required, checkRuns });
    if (args.out) writeFileSync(args.out, JSON.stringify(decision, null, 2) + "\n");
    process.stdout.write(`Front: #${decision.number} → ${decision.action}\n  ${decision.reason}\n`);
    process.exit(0);
  }

  console.error("usage: merge-queue.mjs <order|decide> ...");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
