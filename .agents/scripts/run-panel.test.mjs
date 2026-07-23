import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { selectAdapter, resolveModel, VENDOR_ADAPTERS, PANEL_SEATS } from "./run-panel.mjs";

const VMODELS = { openai: "gpt-5", google: "gemini-2.5-pro", xai: "grok-4" };

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const schema = JSON.parse(readFileSync(join(repoRoot, ".agents", "schema", "verdict.schema.json"), "utf8"));
const validate = new Ajv2020({ allErrors: true }).compile(schema);

// --- selectAdapter: deterministic seat -> adapter routing -------------------

test("selectAdapter picks the first vendor whose key is present", () => {
  const c = selectAdapter(["openai", "google"], ["OPENAI_API_KEY"], false);
  assert.deepEqual(c, { mode: "real", vendor: "openai", adapter: "openai.sh", keyEnv: "OPENAI_API_KEY" });
});

test("selectAdapter falls through to a later vendor when the first has no key", () => {
  const c = selectAdapter(["openai", "google"], ["GEMINI_API_KEY"], false);
  assert.equal(c.mode, "real");
  assert.equal(c.vendor, "google");
  assert.equal(c.adapter, "gemini.sh");
});

test("selectAdapter returns null (SKIPPED) when no key and stub disabled", () => {
  assert.equal(selectAdapter(["openai", "google"], [], false), null);
});

test("selectAdapter falls back to the stub for the first mappable vendor", () => {
  const c = selectAdapter(["xai", "openai"], [], true);
  assert.equal(c.mode, "stub");
  assert.equal(c.vendor, "xai");
  assert.equal(c.adapter, "stub.sh");
});

test("selectAdapter never routes to anthropic (worker vendor is not on the panel)", () => {
  assert.equal(VENDOR_ADAPTERS.anthropic, undefined);
  // a hypothetical anthropic-first seat with no other key + stub -> stub stands
  // in for the first *mappable* vendor, never anthropic.
  const c = selectAdapter(["anthropic", "google"], [], true);
  assert.equal(c.vendor, "google");
});

// --- resolveModel: vendor-aware model on substitution -----------------------

test("resolveModel uses the seat's model on its primary vendor", () => {
  assert.equal(resolveModel("openai", true, "gpt-5", VMODELS), "gpt-5");
});

test("resolveModel uses the fallback vendor's default model on substitution", () => {
  // review-security (primary google) substituting to openai must NOT send
  // gemini-2.5-pro (which OpenAI 404s on) — it uses openai's default.
  assert.equal(resolveModel("openai", false, "gemini-2.5-pro", VMODELS), "gpt-5");
});

test("resolveModel returns null when a fallback vendor has no default model", () => {
  assert.equal(resolveModel("openai", false, "gemini-2.5-pro", {}), null);
});

test("resolveModel falls back to the vendor default when a primary has no model", () => {
  assert.equal(resolveModel("openai", true, null, VMODELS), "gpt-5");
  assert.equal(resolveModel("openai", true, null, {}), null);
});

// --- stub adapter: keyless, schema-valid verdict ----------------------------

test("stub adapter emits a schema-valid verdict without any key", () => {
  const input = JSON.stringify({ seat: "review-security", seat_prompt: "p", plan: "pl", diff: "+a\n-b\n", context: "c" });
  const res = spawnSync("bash", [join(repoRoot, ".agents", "adapters", "stub.sh")], {
    input, encoding: "utf8", env: { ...process.env, STUB_VENDOR: "google" },
  });
  assert.equal(res.status, 0, res.stderr);
  const v = JSON.parse(res.stdout);
  assert.ok(validate(v), JSON.stringify(validate.errors));
  assert.equal(v.seat, "review-security");
  assert.equal(v.vendor, "google");
  assert.equal(v.verdict, "APPROVE");
  assert.deepEqual(v.findings, []);
});

test("stub adapter requires STUB_VENDOR (fails loud, never silent)", () => {
  const res = spawnSync("bash", [join(repoRoot, ".agents", "adapters", "stub.sh")], {
    input: "{}", encoding: "utf8", env: { ...process.env, STUB_VENDOR: "" },
  });
  assert.notEqual(res.status, 0);
});

// --- driver integration: stub mode writes valid verdicts for every seat -----

test("run-panel in stub mode writes a schema-valid verdict per seat", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  writeFileSync(join(dir, "plan.txt"), "Plan.\n");
  writeFileSync(join(dir, "diff.txt"), "diff --git a/x b/x\n+added\n-removed\n");
  writeFileSync(join(dir, "context.txt"), "PR context.\n");
  const out = join(dir, "out");
  const res = spawnSync("node", [
    join(here, "run-panel.mjs"),
    "--plan-file", join(dir, "plan.txt"),
    "--diff-file", join(dir, "diff.txt"),
    "--context-file", join(dir, "context.txt"),
    "--out-dir", out,
    "--seats", PANEL_SEATS.join(","),
  ], { encoding: "utf8", env: { ...process.env, PANEL_STUB: "1", OPENAI_API_KEY: "", GEMINI_API_KEY: "", XAI_API_KEY: "" } });
  assert.equal(res.status, 0, res.stderr);
  for (const seat of PANEL_SEATS) {
    const f = join(out, `${seat}.json`);
    assert.ok(existsSync(f), `${seat}.json missing`);
    const v = JSON.parse(readFileSync(f, "utf8"));
    assert.ok(validate(v), JSON.stringify(validate.errors));
    assert.equal(v.seat, seat);
    assert.notEqual(v.vendor, "anthropic");
  }
});

test("run-panel skips every seat when no key and stub disabled (no files)", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  const out = join(dir, "out");
  const res = spawnSync("node", [
    join(here, "run-panel.mjs"), "--out-dir", out, "--seats", PANEL_SEATS.join(","),
  ], { encoding: "utf8", env: { ...process.env, PANEL_STUB: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "", XAI_API_KEY: "" } });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readdirSync(out), []);
});
