import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, normalizeSuggestion, renderMarkdown } from "./aggregate-verdicts.mjs";

const BINDING = ["review-correctness", "review-security"];

function verdict(overrides = {}) {
  return {
    seat: "review-correctness",
    vendor: "openai",
    model: "gpt-5",
    verdict: "APPROVE",
    severity: "none",
    findings: [],
    summary: "Looks correct.",
    ...overrides,
  };
}

const wrap = (raw, source = "mem") => ({ source, raw });

test("all binding seats approve -> APPROVE", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict()),
      wrap(verdict({ seat: "review-security", vendor: "google", model: "gemini-2.5-pro" })),
    ],
  });
  assert.equal(r.decision, "APPROVE");
});

test("any binding REDO blocks -> REDO", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict()),
      wrap(verdict({
        seat: "review-security", vendor: "google", verdict: "REDO", severity: "P1",
        findings: [{ file: "src/a.ts", line: 3, issue: "SQL injection", severity: "P1" }],
      })),
    ],
  });
  assert.equal(r.decision, "REDO");
  assert.equal(r.p1_count, 1);
});

test("missing binding seat renders SKIPPED and blocks", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [wrap(verdict())],
  });
  assert.equal(r.decision, "BLOCKED");
  const skipped = r.rows.find((row) => row.seat === "review-security");
  assert.match(skipped.status, /SKIPPED/);
});

test("worker vendor cannot bind its own work", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict({ vendor: "anthropic", model: "claude-sonnet-5" })),
      wrap(verdict({ seat: "review-security", vendor: "anthropic", model: "claude-sonnet-5" })),
    ],
  });
  assert.equal(r.decision, "BLOCKED");
  assert.ok(r.rows.every((row) => /IGNORED/.test(row.status)));
});

test("invalid verdict recorded FAILED, never passed", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap({ seat: "review-correctness", vendor: "openai", verdict: "APPROVE" }), // missing fields
      wrap(null, "verdicts/broken.json"), // unparseable file
      wrap(verdict({ seat: "review-security", vendor: "google" })),
    ],
  });
  assert.equal(r.decision, "BLOCKED");
  assert.equal(r.rows.filter((row) => /FAILED/.test(row.status)).length, 2);
});

test("2+ seats raising the same suggestion -> auto_apply", () => {
  const f = { file: "src/a.ts", line: 10, issue: "Missing null check on user input", severity: "P2" };
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict({ verdict: "REDO", severity: "P2", findings: [f] })),
      wrap(verdict({
        seat: "review-quality", vendor: "xai", model: "grok-4",
        verdict: "APPROVE", severity: "P2",
        findings: [{ ...f, issue: "missing NULL check, on user input!" }],
      })),
      wrap(verdict({ seat: "review-security", vendor: "google" })),
    ],
  });
  assert.equal(r.auto_apply.length, 1);
  assert.deepEqual(r.auto_apply[0].seats, ["review-correctness", "review-quality"]);
});

test("approved_trailers: one per binding APPROVE, naming the actual vendor", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict({ seat: "review-correctness", vendor: "openai" })),
      wrap(verdict({ seat: "review-security", vendor: "google" })),
    ],
  });
  assert.equal(r.decision, "APPROVE");
  assert.deepEqual(r.approved_trailers, [
    "Reviewed-By: google/review-security",
    "Reviewed-By: openai/review-correctness",
  ]);
});

test("approved_trailers uses the fallback vendor that actually ran the seat", () => {
  // review-security prefers google but ran on openai (only OPENAI_API_KEY set).
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      wrap(verdict({ seat: "review-correctness", vendor: "openai" })),
      wrap(verdict({ seat: "review-security", vendor: "openai" })),
    ],
  });
  assert.ok(r.approved_trailers.includes("Reviewed-By: openai/review-security"));
});

test("approved_trailers omits REDO, FAILED, and worker-vendor seats", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [
      // binding APPROVE -> trailer
      wrap(verdict({ seat: "review-correctness", vendor: "openai" })),
      // binding REDO -> no trailer
      wrap(verdict({ seat: "review-security", vendor: "google", verdict: "REDO", severity: "P1",
        findings: [{ file: "a.ts", line: 1, issue: "bug", severity: "P1" }] })),
      // worker-vendor APPROVE -> ignored, no trailer
      wrap(verdict({ seat: "review-correctness", vendor: "anthropic" })),
      // invalid -> FAILED, no trailer
      wrap({ seat: "review-security", vendor: "openai", verdict: "APPROVE" }),
    ],
  });
  assert.deepEqual(r.approved_trailers, ["Reviewed-By: openai/review-correctness"]);
});

test("approved_trailers is empty when no binding seat approves", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [wrap(verdict({ vendor: "anthropic" }))],
  });
  assert.deepEqual(r.approved_trailers, []);
});

test("normalizeSuggestion folds case/punctuation/whitespace", () => {
  assert.equal(
    normalizeSuggestion("  Missing NULL-check,   on user input! "),
    normalizeSuggestion("missing null check on user input"),
  );
});

test("markdown table includes every row and the decision", () => {
  const r = aggregate({
    bindingSeats: BINDING,
    workerVendor: "anthropic",
    verdicts: [wrap(verdict())],
  });
  const md = renderMarkdown(r);
  assert.match(md, /review-correctness/);
  assert.match(md, /SKIPPED/);
  assert.match(md, /Decision: BLOCKED/);
});
