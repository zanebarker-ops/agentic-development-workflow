#!/usr/bin/env node
// Panel driver (design §3 "cross-vendor PR review panel", §12 Phase 1).
//
// Deterministic seat -> vendor -> adapter selection and verdict collection.
// The only non-deterministic part (the vendor API call) lives in the adapters;
// aggregation and comment posting are separate, later steps. This script never
// decides pass/fail — it only gathers verdicts for aggregate-verdicts.mjs.
//
//   run-panel.mjs --plan-file P --diff-file D --context-file C --out-dir OUT
//                 [--seats review-correctness,review-security,review-quality]
//
// Env:
//   OPENAI_API_KEY / GEMINI_API_KEY / XAI_API_KEY  select the real adapter for
//     a seat (first of its vendor-preference list whose key is present).
//   PANEL_STUB=1  fall back to the keyless stub adapter for any seat whose
//     vendors all lack a key (lets the panel run end-to-end in shadow).
//   With neither a key nor PANEL_STUB, the seat is SKIPPED (no file written) and
//   the aggregator renders it as a visible SKIPPED row.
//
// Exit code is always 0 unless usage/policy is broken: a seat that errors is a
// skipped row, never a hard failure — the panel is advisory in shadow.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// vendor -> { adapter filename, key env var }. anthropic is deliberately absent:
// it is the worker vendor and may never sit on the cross-vendor panel.
export const VENDOR_ADAPTERS = {
  openai: { adapter: "openai.sh", keyEnv: "OPENAI_API_KEY" },
  google: { adapter: "gemini.sh", keyEnv: "GEMINI_API_KEY" },
  xai: { adapter: "xai.sh", keyEnv: "XAI_API_KEY" },
};

// The PR-review seats that make up the panel (design §3). review-quality is
// advisory; correctness/security are the binding-from-Phase-2 seats.
export const PANEL_SEATS = ["review-correctness", "review-security", "review-quality"];

// Pure and testable: decide how to run a seat given its vendor-preference list,
// which key env vars are present, and whether the stub fallback is enabled.
// Returns null when the seat must be SKIPPED.
export function selectAdapter(vendors, availableKeys, stub) {
  for (const vendor of vendors) {
    const spec = VENDOR_ADAPTERS[vendor];
    if (spec && availableKeys.includes(spec.keyEnv)) {
      return { mode: "real", vendor, adapter: spec.adapter, keyEnv: spec.keyEnv };
    }
  }
  if (stub) {
    const vendor = vendors.find((v) => VENDOR_ADAPTERS[v]) ?? "openai";
    return { mode: "stub", vendor, adapter: "stub.sh" };
  }
  return null;
}

function readPolicySeats() {
  // Reusability seam (§4.3): policy belongs to the CONSUMER, not the engine —
  // AGENTS_POLICY_PATH is how a1..a7 point every script at it (workspace-
  // relative). repoRoot is only the fallback for the engine's own runs.
  const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  const policy = parseYaml(readFileSync(policyPath, "utf8"));
  return policy.seats ?? {};
}

// Seat prompt = the ENGINE's seat (resolved next to this script) plus, if the
// consuming repo supplies one, its `<seat>.overlay.md` appended (OVERLAY.md §3).
// The overlay adds repo conventions; it is appended AFTER the engine seat and
// labelled, so it can never be mistaken for — or silently replace — the seat's
// own non-negotiables. Exported for tests.
export function composeSeatPrompt(seat, engineSeatsDir, overlaySeatsDir) {
  const enginePath = join(engineSeatsDir, `${seat}.md`);
  if (!existsSync(enginePath)) return null;
  const base = readFileSync(enginePath, "utf8");
  const overlayPath = join(overlaySeatsDir, `${seat}.overlay.md`);
  if (!existsSync(overlayPath)) return base;
  return `${base}\n\n---\n\n# Repository overlay (additions only — never overrides the seat above)\n\n${readFileSync(overlayPath, "utf8")}`;
}

function parseArgs(argv) {
  const args = { plan: null, diff: null, context: null, outDir: null, seats: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--plan-file") args.plan = argv[++i];
    else if (a === "--diff-file") args.diff = argv[++i];
    else if (a === "--context-file") args.context = argv[++i];
    else if (a === "--out-dir") args.outDir = argv[++i];
    else if (a === "--seats") args.seats = argv[++i].split(",").filter(Boolean);
    else { console.error(`run-panel: unknown arg ${a}`); process.exit(1); }
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args.outDir) { console.error("run-panel: --out-dir is required"); process.exit(1); }
  mkdirSync(args.outDir, { recursive: true });

  const seatsCfg = readPolicySeats();
  const stub = /^(1|true)$/i.test(process.env.PANEL_STUB ?? "");
  const availableKeys = Object.values(VENDOR_ADAPTERS)
    .map((s) => s.keyEnv)
    .filter((k) => (process.env[k] ?? "") !== "");

  // Seats to run: explicit --seats, else the panel seats that policy has turned
  // on (mode shadow or binding). Seats that are "off" never run.
  const seats = (args.seats ?? PANEL_SEATS).filter((seat) => {
    const mode = seatsCfg[seat]?.mode;
    return args.seats ? true : mode === "shadow" || mode === "binding";
  });

  const readOr = (p) => (p && existsSync(p) ? readFileSync(p, "utf8") : "");
  const plan = readOr(args.plan);
  const diff = readOr(args.diff);
  const context = readOr(args.context);

  const summary = [];
  for (const seat of seats) {
    const cfg = seatsCfg[seat];
    if (!cfg) { console.error(`run-panel: seat ${seat} not in policy — skipping`); summary.push(`${seat}: SKIPPED (not in policy)`); continue; }

    const choice = selectAdapter(cfg.vendors ?? [], availableKeys, stub);
    if (!choice) { console.error(`run-panel: ${seat} SKIPPED (no vendor key; PANEL_STUB unset)`); summary.push(`${seat}: SKIPPED (no key)`); continue; }

    // Engine seat + optional consumer overlay. The overlay lives in the
    // WORKSPACE (the repo under review), the seat next to this script.
    const seatPrompt = composeSeatPrompt(
      seat,
      join(repoRoot, ".agents", "seats"),
      join(process.cwd(), ".agents", "seats"),
    );
    if (seatPrompt === null) { console.error(`run-panel: ${seat} SKIPPED (no seat prompt)`); summary.push(`${seat}: SKIPPED (no prompt)`); continue; }

    const input = JSON.stringify({ seat, seat_prompt: seatPrompt, plan, diff, context });

    const env = { ...process.env, ADAPTER_MODEL: cfg.model ?? "" };
    if (choice.mode === "stub") { env.STUB_VENDOR = choice.vendor; delete env.ADAPTER_MODEL; }

    const adapterPath = join(repoRoot, ".agents", "adapters", choice.adapter);
    const res = spawnSync("bash", [adapterPath], { input, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

    if (res.status !== 0 || !res.stdout?.trim()) {
      console.error(`run-panel: ${seat} adapter failed (${choice.vendor}/${choice.mode}); rendering SKIPPED`);
      if (res.stderr) console.error(res.stderr.trim());
      summary.push(`${seat}: SKIPPED (adapter error)`);
      continue;
    }
    let verdict;
    try { verdict = JSON.parse(res.stdout); } catch {
      console.error(`run-panel: ${seat} produced non-JSON; rendering SKIPPED`);
      summary.push(`${seat}: SKIPPED (bad output)`);
      continue;
    }
    writeFileSync(join(args.outDir, `${seat}.json`), JSON.stringify(verdict, null, 2) + "\n");
    summary.push(`${seat}: ${choice.mode.toUpperCase()} via ${choice.vendor} -> ${verdict.verdict}`);
  }

  console.log(summary.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
