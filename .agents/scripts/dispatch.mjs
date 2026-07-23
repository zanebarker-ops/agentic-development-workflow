#!/usr/bin/env node
// Dispatcher — the missing consumer (integration plan §1.1).
//
// The engine plans, executes, reviews and merges ONE issue-chain at a time,
// human-labelled. The discovery router *produces* queued work (parents +
// follow-ups) but nothing runs it in parallel. This is the deterministic core
// that decides, each scheduler tick, which queued issue-chains to start now,
// which to hold, and which held (backlog) issues to promote — always within a
// concurrency cap. The scheduler workflow (a0-dispatch.yml) only gathers the
// state and enacts the decision; every rule that could race or clobber lives
// here, unit-tested, never in a prompt or YAML.
//
// Three rules, all deterministic:
//   1. Concurrency cap — start at most (max_parallel - in-flight) chains
//      (policy.concurrency.max_parallel).
//   2. Overlap-aware ordering (the safety rule) — a follow-up whose target
//      files intersect its still-in-flight PARENT PR's diff must wait for the
//      parent to merge; no overlap => eligible now. The file sets are known
//      (discovery plan + `git diff --name-only`), so this is a check, not a
//      guess. Prevents the ADR-#62 "N branches silently clobber each other."
//   3. Drain — as a slot frees, promote the oldest held (agent:found) issue to
//      agent:queued so the ready queue never starves (auto_queue overflow /
//      cascade-depth holds get drained oldest-first).
//
// CLI:
//   dispatch.mjs --input state.json [--report] [--out f]
//     state.json: { "inFlight": [{ "number": 12, "prFiles": ["src/a.ts"] }],
//                   "queued":   [{ "number": 20, "createdAt": "2026-07-01T…",
//                                  "parent": 12, "files": ["src/a.ts"] }],
//                   "held":     [{ "number": 31, "createdAt": "2026-07-02T…" }] }
//     policy.concurrency / policy.drain are read from .agents/policy.yml.
//   Exit: 0 always (a scheduler branches on the printed/emitted plan; a bad
//   policy or unreadable input exits 1).

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const asArray = (x) => (Array.isArray(x) ? x : []);

// True if the two path lists share at least one repo-relative path. Paths are
// compared as exact strings — the discovery plan and `git diff --name-only` both
// emit repo-relative paths (integration plan §3: "repo-relative paths only").
export function intersects(a, b) {
  const set = new Set(asArray(b));
  return asArray(a).some((x) => set.has(x));
}

// Deterministic queue order: oldest first (FIFO by createdAt), tie-broken by
// issue number ascending. A missing/blank createdAt sorts LAST so an undated
// item can never jump ahead of a dated one.
function byAgeThenNumber(a, b) {
  const ca = a.createdAt || "￿";
  const cb = b.createdAt || "￿";
  if (ca < cb) return -1;
  if (ca > cb) return 1;
  return (a.number ?? 0) - (b.number ?? 0);
}

// Pure decision. Returns the plan; changes nothing.
export function decide({ policy = {}, inFlight = [], queued = [], held = [] } = {}) {
  const rawCap = policy?.concurrency?.max_parallel;
  const maxParallel = Number.isInteger(rawCap) && rawCap >= 0 ? rawCap : 0;
  // Both drain rules default ON; only an explicit `false` disables them.
  const overlapHold = policy?.drain?.overlap_hold !== false;
  const promoteHeld = policy?.drain?.promote_held !== false;

  const inflightArr = asArray(inFlight);
  const inflightByNumber = new Map(inflightArr.map((i) => [i.number, i]));
  let slots = Math.max(0, maxParallel - inflightArr.length);

  const start = [];
  const holdOverlap = [];
  const deferred = []; // ready, but no free slot this tick

  for (const cand of asArray(queued).slice().sort(byAgeThenNumber)) {
    const parent = cand.parent != null ? inflightByNumber.get(cand.parent) : undefined;
    if (overlapHold && parent && intersects(cand.files, parent.prFiles)) {
      holdOverlap.push({
        number: cand.number,
        parent: cand.parent,
        reason: `target files overlap in-flight parent PR #${cand.parent}; hold until it merges`,
      });
      continue;
    }
    if (slots > 0) {
      start.push({ number: cand.number });
      slots--;
    } else {
      deferred.push({ number: cand.number });
    }
  }

  // Drain: fill the freed slots from the held backlog, oldest first. Promote at
  // most `slots` so the ready queue is primed but never over-filled past the cap.
  const promote = [];
  if (promoteHeld && slots > 0) {
    for (const h of asArray(held).slice().sort(byAgeThenNumber).slice(0, slots)) {
      promote.push({ number: h.number });
    }
  }

  return {
    maxParallel,
    inFlight: inflightArr.length,
    slots,
    start,
    holdOverlap,
    deferred,
    promote,
  };
}

export function renderDispatchReport(plan) {
  const nums = (arr, key = "number") => (arr.length ? arr.map((x) => `#${x[key]}`).join(", ") : "(none)");
  const lines = [
    `dispatcher: cap ${plan.maxParallel} · in-flight ${plan.inFlight} · free slots ${plan.slots + plan.start.length}`,
    "",
    `Start now (${plan.start.length}): ${nums(plan.start)}`,
    `Promote from backlog (${plan.promote.length}): ${nums(plan.promote)}`,
    `Hold — overlaps in-flight parent (${plan.holdOverlap.length}): ${nums(plan.holdOverlap)}`,
    `Deferred — cap reached (${plan.deferred.length}): ${nums(plan.deferred)}`,
  ];
  for (const h of plan.holdOverlap) lines.push(`  · #${h.number}: ${h.reason}`);
  return lines.join("\n") + "\n";
}

// ---- CLI --------------------------------------------------------------------

function loadPolicy() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(policyPath, "utf8"));
}

function main(argv) {
  const args = { input: null, out: null, report: false, policy: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--report") args.report = true;
    else if (a === "--policy") args.policy = argv[++i];
    else { console.error(`dispatch: unknown arg ${a}`); process.exit(1); }
  }
  if (!args.input) {
    console.error("usage: dispatch.mjs --input state.json [--report] [--out f]");
    process.exit(1);
  }
  if (args.policy) process.env.AGENTS_POLICY_PATH = args.policy;

  let state;
  try {
    state = JSON.parse(readFileSync(args.input, "utf8"));
  } catch (err) {
    console.error(`dispatch: cannot read ${args.input}: ${err.message}`);
    process.exit(1);
  }

  const policy = loadPolicy();
  const plan = decide({
    policy,
    inFlight: state.inFlight,
    queued: state.queued,
    held: state.held,
  });

  if (args.out) writeFileSync(args.out, JSON.stringify(plan, null, 2) + "\n");
  process.stdout.write(renderDispatchReport(plan));
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
