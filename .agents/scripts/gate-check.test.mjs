import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveRequiredGates,
  evaluateGates,
  renderGateReport,
} from "./gate-check.mjs";

test("resolveRequiredGates reads gates.required, trims, dedupes, preserves order", () => {
  assert.deepEqual(
    resolveRequiredGates({ gates: { required: [" checks ", "workflow-lint", "checks", "secret-scan"] } }),
    ["checks", "workflow-lint", "secret-scan"],
  );
});

test("resolveRequiredGates returns [] for undeclared / empty / malformed", () => {
  assert.deepEqual(resolveRequiredGates({}), []);
  assert.deepEqual(resolveRequiredGates({ gates: {} }), []);
  assert.deepEqual(resolveRequiredGates({ gates: { required: [] } }), []);
  assert.deepEqual(resolveRequiredGates({ gates: { required: "checks" } }), []); // not an array
  assert.deepEqual(resolveRequiredGates(null), []);
});

test("evaluateGates: every required gate green -> ok", () => {
  const r = evaluateGates({
    checkRuns: [
      { name: "checks", conclusion: "success" },
      { name: "workflow-lint", conclusion: "success" },
      { name: "secret-scan", conclusion: "success" },
    ],
    required: ["checks", "workflow-lint", "secret-scan"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.satisfied, ["checks", "workflow-lint", "secret-scan"]);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.failed, []);
});

test("evaluateGates: a required gate that never reported is missing (blocks)", () => {
  const r = evaluateGates({
    checkRuns: [{ name: "checks", conclusion: "success" }],
    required: ["checks", "playwright-smoke"],
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["playwright-smoke"]);
});

test("evaluateGates: ambiguous conclusions never satisfy a gate", () => {
  for (const c of ["failure", "neutral", "cancelled", "timed_out", "skipped", null]) {
    const r = evaluateGates({
      checkRuns: [{ name: "supabase-safety", conclusion: c }],
      required: ["supabase-safety"],
    });
    assert.equal(r.ok, false, `conclusion ${c} must not satisfy`);
    assert.equal(r.failed[0].name, "supabase-safety");
  }
});

test("evaluateGates: one failing run among successes fails that gate", () => {
  const r = evaluateGates({
    checkRuns: [
      { name: "checks", conclusion: "success" },
      { name: "checks", conclusion: "failure" },
    ],
    required: ["checks"],
  });
  assert.equal(r.ok, false);
  assert.equal(r.failed[0].name, "checks");
});

test("evaluateGates: extra green checks not in the contract are ignored", () => {
  const r = evaluateGates({
    checkRuns: [
      { name: "checks", conclusion: "success" },
      { name: "some-optional-job", conclusion: "failure" },
    ],
    required: ["checks"],
  });
  assert.equal(r.ok, true);
});

test("evaluateGates: empty contract is vacuously satisfied", () => {
  assert.equal(evaluateGates({ checkRuns: [], required: [] }).ok, true);
});

test("evaluateGates coerces non-array inputs instead of throwing", () => {
  assert.deepEqual(evaluateGates({ checkRuns: null, required: null }), {
    ok: true,
    satisfied: [],
    missing: [],
    failed: [],
  });
  assert.equal(evaluateGates().ok, true);
});

test("evaluateGates ignores malformed check-run entries (no name)", () => {
  const r = evaluateGates({
    checkRuns: [null, { conclusion: "success" }, { name: "checks", conclusion: "success" }],
    required: ["checks"],
  });
  assert.equal(r.ok, true);
});

test("renderGateReport surfaces missing and not-green gates", () => {
  const required = ["checks", "playwright-smoke", "supabase-safety"];
  const result = evaluateGates({
    checkRuns: [
      { name: "checks", conclusion: "success" },
      { name: "supabase-safety", conclusion: "failure" },
    ],
    required,
  });
  const report = renderGateReport(result, { dryRun: true, required });
  assert.match(report, /WOULD BLOCK/);
  assert.match(report, /Not reported: playwright-smoke/);
  assert.match(report, /Not green: supabase-safety \(failure\)/);
});

test("renderGateReport marks pending (null) conclusions as pending", () => {
  const required = ["checks"];
  const result = evaluateGates({ checkRuns: [{ name: "checks", conclusion: null }], required });
  const report = renderGateReport(result, { dryRun: false, required });
  assert.match(report, /Not green: checks \(pending\)/);
});
