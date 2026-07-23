import { test } from "node:test";
import assert from "node:assert/strict";
import { orderQueue, decideFront, renderQueueReport } from "./merge-queue.mjs";

const REQUIRED = ["checks", "workflow-lint", "secret-scan"];
const green = (names = REQUIRED) => names.map((name) => ({ name, conclusion: "success" }));

const PR = (over = {}) => ({
  number: 7,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  isBehindBase: false,
  headSha: "abc",
  ...over,
});

// ---- orderQueue: deterministic serialize order ------------------------------

test("orderQueue: FIFO by enqueuedAt, tie-broken by number", () => {
  const order = orderQueue([
    { number: 30, enqueuedAt: "2026-07-03" },
    { number: 20, enqueuedAt: "2026-07-01" },
    { number: 25, enqueuedAt: "2026-07-02" },
  ]);
  assert.deepEqual(order.map((p) => p.number), [20, 25, 30]);
});

test("orderQueue: undated PRs sort last and tie-break by number", () => {
  const order = orderQueue([
    { number: 50 }, // undated -> last
    { number: 22, enqueuedAt: "2026-07-01" },
    { number: 21, enqueuedAt: "2026-07-01" }, // same time, lower number first
  ]);
  assert.deepEqual(order.map((p) => p.number), [21, 22, 50]);
});

test("orderQueue: tolerates non-array / empty input", () => {
  assert.deepEqual(orderQueue(null), []);
  assert.deepEqual(orderQueue([]), []);
});

test("orderQueue does not mutate its input", () => {
  const input = [{ number: 2, enqueuedAt: "b" }, { number: 1, enqueuedAt: "a" }];
  orderQueue(input);
  assert.deepEqual(input.map((p) => p.number), [2, 1]);
});

// ---- decideFront: the one action for the front PR ---------------------------

test("MERGE: up to date + all required gates green", () => {
  const d = decideFront({ pr: PR(), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "MERGE");
  assert.equal(d.number, 7);
});

test("REBASE: mergeable but behind base -> rebase then re-verify (never merge stale)", () => {
  const d = decideFront({ pr: PR({ isBehindBase: true }), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "REBASE");
});

test("REQUEUE: conflicting with base -> requeue, never force", () => {
  const d = decideFront({ pr: PR({ mergeable: "CONFLICTING" }), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "REQUEUE");
  assert.match(d.reason, /never force/i);
});

test("WAIT: mergeability UNKNOWN -> hold, never merge on ambiguity", () => {
  const d = decideFront({ pr: PR({ mergeable: "UNKNOWN" }), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "WAIT");
});

test("WAIT: a required gate is still pending on the head", () => {
  const checks = [
    { name: "checks", conclusion: "success" },
    { name: "workflow-lint", conclusion: null }, // pending
    // secret-scan not reported yet
  ];
  const d = decideFront({ pr: PR(), requiredGates: REQUIRED, checkRuns: checks });
  assert.equal(d.action, "WAIT");
  assert.match(d.reason, /pending/);
});

test("BLOCK: a required gate FAILED on the head", () => {
  const checks = [
    { name: "checks", conclusion: "success" },
    { name: "workflow-lint", conclusion: "failure" },
    { name: "secret-scan", conclusion: "success" },
  ];
  const d = decideFront({ pr: PR(), requiredGates: REQUIRED, checkRuns: checks });
  assert.equal(d.action, "BLOCK");
  assert.match(d.reason, /workflow-lint/);
});

test("BLOCK: an ambiguous conclusion (neutral) never satisfies -> not MERGE", () => {
  for (const c of ["neutral", "cancelled", "timed_out", "skipped"]) {
    const checks = [
      { name: "checks", conclusion: "success" },
      { name: "workflow-lint", conclusion: c },
      { name: "secret-scan", conclusion: "success" },
    ];
    const d = decideFront({ pr: PR(), requiredGates: REQUIRED, checkRuns: checks });
    assert.notEqual(d.action, "MERGE", `conclusion ${c} must not merge`);
  }
});

test("SKIP: a draft PR does not belong in the queue", () => {
  const d = decideFront({ pr: PR({ isDraft: true }), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "SKIP");
});

test("SKIP: a closed/merged PR is removed from the queue", () => {
  const d = decideFront({ pr: PR({ state: "MERGED" }), requiredGates: REQUIRED, checkRuns: green() });
  assert.equal(d.action, "SKIP");
});

test("conflict is checked before behind-base (a conflicting PR can't be auto-rebased)", () => {
  const d = decideFront({
    pr: PR({ mergeable: "CONFLICTING", isBehindBase: true }),
    requiredGates: REQUIRED,
    checkRuns: green(),
  });
  assert.equal(d.action, "REQUEUE");
});

test("empty required gates -> MERGE is vacuous, but the real merge still runs the gate", () => {
  // The queue serializes; merge-gate.sh (a6) is the choke point that blocks on an
  // UNKNOWN/undeclared gate source. Here we only assert the core does not invent
  // a failure when no gates are declared.
  const d = decideFront({ pr: PR(), requiredGates: [], checkRuns: [] });
  assert.equal(d.action, "MERGE");
});

test("decideFront tolerates entirely missing input (fail-safe SKIP)", () => {
  const d = decideFront();
  assert.equal(d.action, "SKIP"); // no state -> not OPEN -> not in the queue
});

// ---- report -----------------------------------------------------------------

test("renderQueueReport shows order and the front decision", () => {
  const order = orderQueue([
    { number: 20, enqueuedAt: "2026-07-01" },
    { number: 25, enqueuedAt: "2026-07-02" },
  ]);
  const decision = decideFront({ pr: PR({ number: 20 }), requiredGates: REQUIRED, checkRuns: green() });
  const report = renderQueueReport({ order, decision });
  assert.match(report, /2 PR\(s\) in the queue/);
  assert.match(report, /#20 → #25/);
  assert.match(report, /Front: #20 → MERGE/);
});

test("renderQueueReport handles an empty queue", () => {
  const report = renderQueueReport({ order: [], decision: null });
  assert.match(report, /\(empty\)/);
  assert.match(report, /Front: \(none/);
});
