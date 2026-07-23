import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractReviewedBy,
  stripReviewedBy,
  verifyTrailers,
  checksSatisfied,
  buildSquashBody,
  evaluate,
} from "./merge-gate.mjs";

test("extractReviewedBy pulls whole-line trailers, normalizes spacing", () => {
  const msg = [
    "feat: do the thing",
    "",
    "Reviewed-By:   security-auditor",
    "Reviewed-By: openai/review-correctness",
    "Not-A-Trailer: nope",
    "prose mentioning Reviewed-By: inline should be caught only whole-line",
  ].join("\n");
  assert.deepEqual(extractReviewedBy(msg), [
    "Reviewed-By: security-auditor",
    "Reviewed-By: openai/review-correctness",
  ]);
});

test("extractReviewedBy handles CRLF and empty input", () => {
  assert.deepEqual(extractReviewedBy("a\r\nReviewed-By: bug-finder\r\n"), ["Reviewed-By: bug-finder"]);
  assert.deepEqual(extractReviewedBy(""), []);
  assert.deepEqual(extractReviewedBy(null), []);
});

test("stripReviewedBy removes only whole-line trailers", () => {
  const out = stripReviewedBy("body\nReviewed-By: code-reviewer\nmore");
  assert.equal(out, "body\nmore");
});

test("verifyTrailers ok only when every required trailer present", () => {
  const commits = ["feat: x\n\nReviewed-By: security-auditor\nReviewed-By: bug-finder"];
  const ok = verifyTrailers({
    commitMessages: commits,
    required: ["Reviewed-By: security-auditor", "Reviewed-By: bug-finder"],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);

  const bad = verifyTrailers({
    commitMessages: commits,
    required: ["Reviewed-By: security-auditor", "Reviewed-By: code-reviewer"],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, ["Reviewed-By: code-reviewer"]);
});

test("verifyTrailers with no requirements passes vacuously", () => {
  assert.equal(verifyTrailers({ commitMessages: [], required: [] }).ok, true);
});

test("verifyTrailers is satisfied by extraTrailers (merge-time panel approvals)", () => {
  // Panel approvals never appear on commits — they arrive as extraTrailers.
  const r = verifyTrailers({
    commitMessages: ["feat: x\n\nReviewed-By: security-auditor"],
    required: ["Reviewed-By: security-auditor", "Reviewed-By: openai/review-correctness"],
    extraTrailers: ["Reviewed-By: openai/review-correctness"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.missing, []);
});

test("verifyTrailers: a required panel trailer absent from BOTH sources blocks", () => {
  const r = verifyTrailers({
    commitMessages: ["feat: x\n\nReviewed-By: security-auditor"],
    required: ["Reviewed-By: security-auditor", "Reviewed-By: google/review-security"],
    extraTrailers: ["Reviewed-By: openai/review-correctness"], // wrong seat
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["Reviewed-By: google/review-security"]);
});

test("verifyTrailers normalizes extraTrailers spacing before matching", () => {
  const r = verifyTrailers({
    commitMessages: [],
    required: ["Reviewed-By: openai/review-correctness"],
    extraTrailers: ["  Reviewed-By:   openai/review-correctness  "],
  });
  assert.equal(r.ok, true);
});

test("checksSatisfied: all green passes", () => {
  const r = checksSatisfied({
    checkRuns: [
      { name: "ci / checks", conclusion: "success" },
      { name: "ci / secret-scan", conclusion: "success" },
    ],
    required: ["ci / checks", "ci / secret-scan"],
  });
  assert.equal(r.ok, true);
});

test("checksSatisfied: missing required check is not satisfied", () => {
  const r = checksSatisfied({
    checkRuns: [{ name: "ci / checks", conclusion: "success" }],
    required: ["ci / checks", "ci / secret-scan"],
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["ci / secret-scan"]);
});

test("checksSatisfied: ambiguous conclusion (neutral/null/failure) never passes", () => {
  for (const c of ["failure", "neutral", "cancelled", "timed_out", null]) {
    const r = checksSatisfied({
      checkRuns: [{ name: "ci / checks", conclusion: c }],
      required: ["ci / checks"],
    });
    assert.equal(r.ok, false, `conclusion ${c} must not satisfy`);
  }
});

test("checksSatisfied: one failing run among successes fails the name", () => {
  const r = checksSatisfied({
    checkRuns: [
      { name: "ci / checks", conclusion: "success" },
      { name: "ci / checks", conclusion: "failure" },
    ],
    required: ["ci / checks"],
  });
  assert.equal(r.ok, false);
  assert.equal(r.failed[0].name, "ci / checks");
});

test("buildSquashBody dedups, sorts and preserves all trailers after prose", () => {
  const body = buildSquashBody({
    summary: "Closes #7\n\nImplements the plan.\nReviewed-By: security-auditor",
    commits: [
      "feat: a\n\nReviewed-By: security-auditor\nReviewed-By: bug-finder",
      "fix: b\n\nReviewed-By: code-reviewer",
    ],
    extraTrailers: ["Reviewed-By: openai/review-correctness", "  Reviewed-By: google/review-security  "],
  });
  const trailerBlock = [
    "Reviewed-By: bug-finder",
    "Reviewed-By: code-reviewer",
    "Reviewed-By: google/review-security",
    "Reviewed-By: openai/review-correctness",
    "Reviewed-By: security-auditor",
  ].join("\n");
  // prose first, then exactly one blank line, then the deduped sorted trailer block.
  assert.equal(body, `Closes #7\n\nImplements the plan.\n\n${trailerBlock}\n`);
});

test("buildSquashBody with no trailers returns just prose", () => {
  assert.equal(buildSquashBody({ summary: "just a body", commits: [] }), "just a body\n");
});

test("evaluate: green + all trailers -> ok, squash body carries trailers", () => {
  const r = evaluate({
    summary: "Closes #7",
    commits: ["feat: x\n\nReviewed-By: security-auditor\nReviewed-By: bug-finder\nReviewed-By: code-reviewer"],
    checkRuns: [{ name: "ci / checks", conclusion: "success" }],
    requiredTrailers: [
      "Reviewed-By: security-auditor",
      "Reviewed-By: bug-finder",
      "Reviewed-By: code-reviewer",
    ],
    requiredChecks: ["ci / checks"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.reasons, []);
  assert.match(r.squashBody, /Reviewed-By: security-auditor/);
});

test("evaluate: specialist trailers on commits + panel trailers via extraTrailers -> ok", () => {
  // P1 acceptance (a): the two binding seats approved (openai/review-correctness,
  // google/review-security) delivered as extraTrailers; the three specialist
  // trailers are on the commit. Gate passes and the squash body carries all five.
  const r = evaluate({
    summary: "Closes #7",
    commits: [
      "feat: x\n\nReviewed-By: security-auditor\nReviewed-By: bug-finder\nReviewed-By: code-reviewer",
    ],
    checkRuns: [{ name: "checks", conclusion: "success" }],
    requiredTrailers: [
      "Reviewed-By: security-auditor",
      "Reviewed-By: bug-finder",
      "Reviewed-By: code-reviewer",
      "Reviewed-By: openai/review-correctness",
      "Reviewed-By: google/review-security",
    ],
    requiredChecks: ["checks"],
    extraTrailers: [
      "Reviewed-By: openai/review-correctness",
      "Reviewed-By: google/review-security",
    ],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.reasons, []);
  for (const t of [
    "Reviewed-By: bug-finder",
    "Reviewed-By: code-reviewer",
    "Reviewed-By: google/review-security",
    "Reviewed-By: openai/review-correctness",
    "Reviewed-By: security-auditor",
  ]) {
    assert.ok(r.squashBody.includes(t), `squash body missing ${t}`);
  }
});

test("evaluate: fallback-vendor panel approval satisfies the seat requirement", () => {
  // P1 acceptance (c): review-security ran on its fallback vendor (openai), so
  // the required trailer names openai — and the matching extraTrailer satisfies it.
  const r = evaluate({
    summary: "Closes #7",
    commits: ["feat: x\n\nReviewed-By: security-auditor\nReviewed-By: bug-finder\nReviewed-By: code-reviewer"],
    checkRuns: [{ name: "checks", conclusion: "success" }],
    requiredTrailers: [
      "Reviewed-By: security-auditor",
      "Reviewed-By: bug-finder",
      "Reviewed-By: code-reviewer",
      "Reviewed-By: openai/review-security",
    ],
    requiredChecks: ["checks"],
    extraTrailers: ["Reviewed-By: openai/review-security"],
  });
  assert.equal(r.ok, true);
});

test("evaluate degrades (never throws) when a gather returns null/undefined", () => {
  // Regression: a failed Checks-API gather (e.g. 403) handed null; the gate must
  // report BLOCK, not crash.
  const r = evaluate({
    summary: "b",
    commits: null,
    checkRuns: null,
    requiredTrailers: ["Reviewed-By: security-auditor"],
    requiredChecks: null,
  });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(" "), /missing required trailer/);
  assert.equal(evaluate().ok, true); // no requirements at all -> vacuously ok
});

test("pure helpers coerce non-array inputs instead of throwing", () => {
  assert.deepEqual(checksSatisfied({ checkRuns: null, required: null }), {
    ok: true,
    missing: [],
    failed: [],
  });
  assert.equal(verifyTrailers({ commitMessages: undefined, required: null }).ok, true);
  assert.equal(buildSquashBody({ summary: "x", commits: null, extraTrailers: null }), "x\n");
});

test("evaluate: missing trailer AND red check -> blocked with reasons", () => {
  const r = evaluate({
    summary: "Closes #7",
    commits: ["feat: x\n\nReviewed-By: security-auditor"],
    checkRuns: [{ name: "ci / checks", conclusion: "failure" }],
    requiredTrailers: ["Reviewed-By: security-auditor", "Reviewed-By: code-reviewer"],
    requiredChecks: ["ci / checks"],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 2);
});
