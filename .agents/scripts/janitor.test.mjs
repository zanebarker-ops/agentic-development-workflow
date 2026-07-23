import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcile, renderJanitorReport } from "./janitor.mjs";

const NOW = "2026-07-23T12:00:00Z";
const minsAgo = (m) => new Date(Date.parse(NOW) - m * 60000).toISOString();
const P = (over = {}) => ({ janitor: { stale_minutes: 90 }, ...over });

const ISSUE = (o) => ({
  number: 1,
  labels: [],
  updatedAt: minsAgo(200),
  hasLiveRun: false,
  parent: null,
  parentInFlight: false,
  ...o,
});

test("stuck agent:executing with no live run, past threshold -> reset to agent:queued", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 5, labels: ["agent:executing"], updatedAt: minsAgo(120) })],
  });
  assert.deepEqual(plan.resetClaims, [{ number: 5, from: "agent:executing", to: "agent:queued", ageMinutes: 120 }]);
  assert.deepEqual(plan.escalateClaims, []);
});

test("stuck agent:planning -> reset to agent:queued", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 6, labels: ["agent:planning"], updatedAt: minsAgo(100) })],
  });
  assert.equal(plan.resetClaims[0].from, "agent:planning");
  assert.equal(plan.resetClaims[0].to, "agent:queued");
});

test("stuck pr:fixing (has a PR) escalates to agent:blocked, never silently restarts", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 7, labels: ["pr:fixing"], updatedAt: minsAgo(120) })],
  });
  assert.deepEqual(plan.resetClaims, []);
  assert.deepEqual(plan.escalateClaims, [{ number: 7, from: "pr:fixing", to: "agent:blocked", ageMinutes: 120 }]);
});

test("a LIVE run is never reset, however stale the issue looks", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 8, labels: ["agent:executing"], updatedAt: minsAgo(500), hasLiveRun: true })],
  });
  assert.deepEqual(plan.resetClaims, []);
  assert.deepEqual(plan.escalateClaims, []);
});

test("a claim quiet but WITHIN the threshold is left alone (live-but-quiet run)", () => {
  // 45m < 90m threshold: a3/a5 can run 60m without touching the issue.
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 9, labels: ["agent:executing"], updatedAt: minsAgo(45) })],
  });
  assert.deepEqual(plan.resetClaims, []);
});

test("stranded hold (parent no longer in flight) -> promote to agent:queued", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 10, labels: ["agent:held"], parent: 3, parentInFlight: false, updatedAt: minsAgo(5) })],
  });
  assert.equal(plan.promoteHolds.length, 1);
  assert.equal(plan.promoteHolds[0].number, 10);
  assert.match(plan.promoteHolds[0].reason, /#3/);
});

test("a hold whose parent is STILL in flight is left alone", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 11, labels: ["agent:held"], parent: 3, parentInFlight: true })],
  });
  assert.deepEqual(plan.promoteHolds, []);
});

test("a non-claim, non-held issue is never touched", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 12, labels: ["agent:queued"], updatedAt: minsAgo(999) })],
  });
  assert.deepEqual(plan.resetClaims, []);
  assert.deepEqual(plan.escalateClaims, []);
  assert.deepEqual(plan.promoteHolds, []);
});

test("default staleness (90m) applies when policy omits it", () => {
  const plan = reconcile({
    policy: {},
    now: NOW,
    issues: [ISSUE({ number: 13, labels: ["agent:executing"], updatedAt: minsAgo(89) })],
  });
  assert.equal(plan.staleMinutes, 90);
  assert.deepEqual(plan.resetClaims, []); // 89 < 90
});

test("an unparseable updatedAt is treated as NOT stale (fail-safe: never reset)", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [ISSUE({ number: 14, labels: ["agent:executing"], updatedAt: "not-a-date" })],
  });
  assert.deepEqual(plan.resetClaims, []);
});

test("reconcile tolerates entirely missing input", () => {
  const plan = reconcile();
  assert.deepEqual(plan.resetClaims, []);
  assert.deepEqual(plan.escalateClaims, []);
  assert.deepEqual(plan.promoteHolds, []);
});

test("renderJanitorReport lists every bucket and reasons", () => {
  const plan = reconcile({
    policy: P(),
    now: NOW,
    issues: [
      ISSUE({ number: 5, labels: ["agent:executing"], updatedAt: minsAgo(120) }),
      ISSUE({ number: 7, labels: ["pr:fixing"], updatedAt: minsAgo(120) }),
      ISSUE({ number: 10, labels: ["agent:held"], parent: 3, parentInFlight: false }),
    ],
  });
  const report = renderJanitorReport(plan);
  assert.match(report, /Reset stuck claim -> agent:queued \(1\): #5/);
  assert.match(report, /Escalate stuck fix -> agent:blocked \(1\): #7/);
  assert.match(report, /Promote stranded hold -> agent:queued \(1\): #10/);
});
