import { test } from "node:test";
import assert from "node:assert/strict";
import { intersects, decide, renderDispatchReport } from "./dispatch.mjs";

const P = (over = {}) => ({
  concurrency: { max_parallel: 2 },
  drain: { promote_held: true, overlap_hold: true },
  ...over,
});

test("intersects: shares a repo-relative path", () => {
  assert.equal(intersects(["src/a.ts", "src/b.ts"], ["src/b.ts"]), true);
  assert.equal(intersects(["src/a.ts"], ["src/b.ts"]), false);
  assert.equal(intersects([], ["x"]), false);
  assert.equal(intersects(null, null), false);
});

test("cap: starts up to (max_parallel - in-flight), oldest first", () => {
  const plan = decide({
    policy: P(),
    inFlight: [{ number: 1, prFiles: [] }],
    queued: [
      { number: 30, createdAt: "2026-07-03" },
      { number: 20, createdAt: "2026-07-01" },
      { number: 25, createdAt: "2026-07-02" },
    ],
    held: [],
  });
  // cap 2, one in flight -> exactly one slot -> the oldest (20) starts.
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.deferred, [{ number: 25 }, { number: 30 }]);
  assert.equal(plan.slots, 0);
});

test("cap: no free slots -> nothing starts, all deferred", () => {
  const plan = decide({
    policy: P(),
    inFlight: [{ number: 1 }, { number: 2 }],
    queued: [{ number: 20, createdAt: "2026-07-01" }],
    held: [],
  });
  assert.deepEqual(plan.start, []);
  assert.deepEqual(plan.deferred, [{ number: 20 }]);
  assert.deepEqual(plan.promote, []);
});

test("cap: over-subscribed in-flight never yields negative slots", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 1 } }),
    inFlight: [{ number: 1 }, { number: 2 }, { number: 3 }],
    queued: [{ number: 20, createdAt: "2026-07-01" }],
    held: [{ number: 40, createdAt: "2026-06-01" }],
  });
  assert.equal(plan.slots, 0);
  assert.deepEqual(plan.start, []);
  assert.deepEqual(plan.promote, []);
});

test("overlap: follow-up overlapping its in-flight parent PR is held, not started", () => {
  const plan = decide({
    policy: P(),
    inFlight: [{ number: 12, prFiles: ["src/a.ts", "src/b.ts"] }],
    queued: [{ number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/b.ts"] }],
    held: [],
  });
  assert.deepEqual(plan.start, []);
  assert.equal(plan.holdOverlap.length, 1);
  assert.equal(plan.holdOverlap[0].number, 20);
  assert.equal(plan.holdOverlap[0].parent, 12);
});

test("overlap: follow-up NOT overlapping its parent runs in parallel now", () => {
  const plan = decide({
    policy: P(),
    inFlight: [{ number: 12, prFiles: ["src/a.ts"] }],
    queued: [{ number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/c.ts"] }],
    held: [],
  });
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.holdOverlap, []);
});

test("overlap: parent not in flight (already merged) -> no hold", () => {
  const plan = decide({
    policy: P(),
    inFlight: [],
    queued: [{ number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/a.ts"] }],
    held: [],
  });
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.holdOverlap, []);
});

test("overlap: an overlapping hold does NOT consume a slot; the next eligible issue starts", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 2 } }),
    inFlight: [{ number: 12, prFiles: ["src/a.ts"] }],
    queued: [
      { number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/a.ts"] }, // overlaps -> hold
      { number: 21, createdAt: "2026-07-02", files: ["src/z.ts"] }, // eligible -> start
    ],
    held: [],
  });
  assert.equal(plan.holdOverlap[0].number, 20);
  assert.deepEqual(plan.start, [{ number: 21 }]);
});

test("overlap_hold disabled: overlapping follow-up is allowed to start", () => {
  const plan = decide({
    policy: P({ drain: { overlap_hold: false } }),
    inFlight: [{ number: 12, prFiles: ["src/a.ts"] }],
    queued: [{ number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/a.ts"] }],
    held: [],
  });
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.holdOverlap, []);
});

test("drain: free slots promote the oldest held issues, capped at free slots", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 3 } }),
    inFlight: [{ number: 1 }],
    queued: [], // nothing ready
    held: [
      { number: 42, createdAt: "2026-07-05" },
      { number: 40, createdAt: "2026-07-01" },
      { number: 41, createdAt: "2026-07-03" },
    ],
  });
  // 3 cap - 1 in flight = 2 free slots, no queued -> promote 2 oldest: 40, 41.
  assert.deepEqual(plan.promote, [{ number: 40 }, { number: 41 }]);
});

test("drain: starts consume slots before promotion; leftover slots promote", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 3 } }),
    inFlight: [],
    queued: [{ number: 20, createdAt: "2026-07-01" }],
    held: [
      { number: 41, createdAt: "2026-07-03" },
      { number: 40, createdAt: "2026-07-02" },
    ],
  });
  // 3 slots; start #20 -> 2 left; promote 2 oldest held (40, 41).
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.promote, [{ number: 40 }, { number: 41 }]);
});

test("drain: no free slots -> no promotion even with backlog", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 1 } }),
    inFlight: [],
    queued: [{ number: 20, createdAt: "2026-07-01" }],
    held: [{ number: 40, createdAt: "2026-06-01" }],
  });
  assert.deepEqual(plan.start, [{ number: 20 }]);
  assert.deepEqual(plan.promote, []);
});

test("promote_held disabled: backlog is never promoted", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 3 }, drain: { promote_held: false } }),
    inFlight: [],
    queued: [],
    held: [{ number: 40, createdAt: "2026-06-01" }],
  });
  assert.deepEqual(plan.promote, []);
});

test("missing max_parallel defaults to 0 -> nothing starts (fail-safe)", () => {
  const plan = decide({
    policy: {},
    inFlight: [],
    queued: [{ number: 20, createdAt: "2026-07-01" }],
    held: [{ number: 40, createdAt: "2026-06-01" }],
  });
  assert.equal(plan.maxParallel, 0);
  assert.deepEqual(plan.start, []);
  assert.deepEqual(plan.promote, []);
});

test("undated queued items sort after dated ones and tie-break by number", () => {
  const plan = decide({
    policy: P({ concurrency: { max_parallel: 2 } }),
    inFlight: [],
    queued: [
      { number: 50 }, // undated -> last
      { number: 22, createdAt: "2026-07-01" },
      { number: 21, createdAt: "2026-07-01" }, // same date, lower number wins
    ],
    held: [],
  });
  assert.deepEqual(plan.start, [{ number: 21 }, { number: 22 }]);
  assert.deepEqual(plan.deferred, [{ number: 50 }]);
});

test("decide tolerates entirely missing inputs", () => {
  const plan = decide();
  assert.equal(plan.maxParallel, 0);
  assert.deepEqual(plan.start, []);
  assert.deepEqual(plan.holdOverlap, []);
  assert.deepEqual(plan.promote, []);
});

test("renderDispatchReport lists every bucket and the hold reason", () => {
  const plan = decide({
    policy: P(),
    inFlight: [{ number: 12, prFiles: ["src/a.ts"] }],
    queued: [{ number: 20, createdAt: "2026-07-01", parent: 12, files: ["src/a.ts"] }],
    held: [{ number: 40, createdAt: "2026-06-01" }],
  });
  const report = renderDispatchReport(plan);
  assert.match(report, /Start now \(0\)/);
  assert.match(report, /Hold — overlaps in-flight parent \(1\): #20/);
  assert.match(report, /Promote from backlog \(1\): #40/);
  assert.match(report, /#20: target files overlap in-flight parent PR #12/);
});
