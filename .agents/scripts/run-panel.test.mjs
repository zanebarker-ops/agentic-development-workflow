import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { selectAdapter, composeSeatPrompt, VENDOR_ADAPTERS, PANEL_SEATS } from "./run-panel.mjs";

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

// --- reusability seam: consumer policy path + seat overlays ----------------

test("run-panel reads policy from AGENTS_POLICY_PATH (consumer policy, seam §4.3)", () => {
  // A policy that turns every panel seat off must silence the panel. If the
  // driver ignored AGENTS_POLICY_PATH it would fall back to the engine's own
  // policy (seats in shadow) and write verdicts anyway.
  const dir = mkdtempSync(join(tmpdir(), "panel-policy-"));
  const policy = join(dir, "policy.yml");
  writeFileSync(policy, "seats:\n" + PANEL_SEATS.map((s) => `  ${s}:\n    mode: "off"\n    vendors: [openai]\n`).join(""));
  const out = join(dir, "out");
  const res = spawnSync("node", [join(here, "run-panel.mjs"), "--out-dir", out], {
    encoding: "utf8",
    env: { ...process.env, PANEL_STUB: "1", AGENTS_POLICY_PATH: policy },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readdirSync(out), []);
});

test("composeSeatPrompt returns the engine seat unchanged when no overlay exists", () => {
  const engineSeats = join(repoRoot, ".agents", "seats");
  const empty = mkdtempSync(join(tmpdir(), "overlay-none-"));
  const p = composeSeatPrompt("review-security", engineSeats, empty);
  assert.equal(p, readFileSync(join(engineSeats, "review-security.md"), "utf8"));
});

test("composeSeatPrompt appends a consumer overlay AFTER the engine seat", () => {
  const engineSeats = join(repoRoot, ".agents", "seats");
  const consumer = mkdtempSync(join(tmpdir(), "overlay-"));
  mkdirSync(join(consumer, "seats"), { recursive: true });
  writeFileSync(join(consumer, "seats", "review-security.overlay.md"), "RLS conventions live in supabase/migrations.\n");
  const p = composeSeatPrompt("review-security", engineSeats, join(consumer, "seats"));
  const base = readFileSync(join(engineSeats, "review-security.md"), "utf8");
  assert.ok(p.startsWith(base), "engine seat must come first");
  assert.ok(p.includes("RLS conventions live in supabase/migrations."));
  assert.ok(p.indexOf("Repository overlay") > base.length - 1, "overlay must be labelled and appended");
});

test("composeSeatPrompt returns null for an unknown seat (SKIPPED, never silent)", () => {
  assert.equal(composeSeatPrompt("no-such-seat", join(repoRoot, ".agents", "seats"), tmpdir()), null);
});
