#!/usr/bin/env node
// Deterministic verdict aggregation (design §6 "Aggregation rules").
//
//   node aggregate-verdicts.mjs \
//     --binding review-correctness,review-security \
//     --worker-vendor anthropic \
//     [--out result.json] [--markdown table.md] \
//     verdicts/*.json
//
// Rules implemented here — and only here, never in prompts:
//   * Every verdict must validate against .agents/schema/verdict.schema.json;
//     an unparseable/invalid verdict is recorded FAILED, never passed.
//   * A binding verdict from the worker's vendor is IGNORED — no vendor holds
//     a binding veto over its own work.
//   * Any valid binding REDO            -> decision REDO
//   * Every binding seat valid APPROVE  -> decision APPROVE
//   * Anything else (missing/failed/ignored binding seat, or no binding
//     verdict from a non-worker vendor) -> decision BLOCKED
//   * 2+ distinct seats raising the same normalized finding -> auto_apply[]
//   * Missing/failed seats render as SKIPPED/FAILED rows — visible, never
//     invisible.
//
// Exit code: 0 = APPROVE, 10 = REDO, 20 = BLOCKED, 1 = usage/internal error.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const schemaPath = join(repoRoot, ".agents", "schema", "verdict.schema.json");

export function normalizeSuggestion(text) {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

export function aggregate({ bindingSeats, workerVendor, verdicts }) {
  // verdicts: array of { source, raw } where raw is the parsed JSON (or null
  // when the file itself was unreadable/unparseable).
  const ajv = new Ajv2020({ allErrors: true });
  const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, "utf8")));

  const rows = [];
  const valid = [];

  for (const { source, raw } of verdicts) {
    if (raw === null || !validate(raw)) {
      rows.push({
        seat: raw?.seat ?? `(unparseable: ${source})`,
        vendor: raw?.vendor ?? "?",
        model: raw?.model ?? "?",
        verdict: "FAILED",
        severity: "?",
        status: "FAILED (invalid or unparseable verdict)",
      });
      continue;
    }
    const isBinding = bindingSeats.includes(raw.seat);
    if (isBinding && raw.vendor === workerVendor) {
      rows.push({
        seat: raw.seat, vendor: raw.vendor, model: raw.model,
        verdict: raw.verdict, severity: raw.severity,
        status: "IGNORED (worker vendor cannot bind its own work)",
      });
      continue;
    }
    rows.push({
      seat: raw.seat, vendor: raw.vendor, model: raw.model,
      verdict: raw.verdict, severity: raw.severity,
      status: isBinding ? "BINDING" : "advisory",
    });
    valid.push(raw);
  }

  // SKIPPED rows for expected binding seats that produced nothing usable.
  const coveredBinding = new Set(
    rows.filter((r) => r.status === "BINDING").map((r) => r.seat),
  );
  for (const seat of bindingSeats) {
    if (!coveredBinding.has(seat) && !rows.some((r) => r.seat === seat)) {
      rows.push({
        seat, vendor: "-", model: "-", verdict: "-", severity: "-",
        status: "SKIPPED (no verdict produced)",
      });
    }
  }

  const bindingValid = valid.filter((v) => bindingSeats.includes(v.seat) && v.vendor !== workerVendor);
  const anyRedo = bindingValid.some((v) => v.verdict === "REDO");
  const allBindingApproved =
    bindingSeats.length > 0 &&
    bindingSeats.every((seat) =>
      bindingValid.some((v) => v.seat === seat && v.verdict === "APPROVE"),
    );
  const hasNonWorkerBinding = bindingValid.length > 0;

  let decision;
  if (anyRedo) decision = "REDO";
  else if (allBindingApproved && hasNonWorkerBinding) decision = "APPROVE";
  else decision = "BLOCKED";

  // 2+ distinct seats, same normalized suggestion -> auto-implement list.
  const bySuggestion = new Map();
  for (const v of valid) {
    for (const f of v.findings) {
      const key = normalizeSuggestion(f.issue);
      if (!key) continue;
      if (!bySuggestion.has(key)) bySuggestion.set(key, { issue: f.issue, seats: new Set() });
      bySuggestion.get(key).seats.add(v.seat);
    }
  }
  const auto_apply = [...bySuggestion.values()]
    .filter((s) => s.seats.size >= 2)
    .map((s) => ({ issue: s.issue, seats: [...s.seats].sort() }));

  const p1_count = valid.flatMap((v) => v.findings).filter((f) => f.severity === "P1").length;

  // Merge-time Reviewed-By trailers (design §7): one per binding, non-worker
  // seat that APPROVED, naming the ACTUAL vendor that reviewed (which may be a
  // fallback vendor, not vendors.0). The panel comment carries these to the
  // merge gate, which requires them; a REDO/FAILED/worker-vendor verdict yields
  // no trailer, so an unapproved seat correctly blocks (failure default).
  const approved_trailers = [
    ...new Set(
      bindingValid
        .filter((v) => v.verdict === "APPROVE")
        .map((v) => `Reviewed-By: ${v.vendor}/${v.seat}`),
    ),
  ].sort();

  return { decision, rows, auto_apply, p1_count, approved_trailers };
}

export function renderMarkdown(result) {
  const lines = [
    "| Seat | Vendor | Model | Verdict | Severity | Status |",
    "|---|---|---|---|---|---|",
    ...result.rows.map(
      (r) => `| ${r.seat} | ${r.vendor} | ${r.model} | ${r.verdict} | ${r.severity} | ${r.status} |`,
    ),
    "",
    `**Decision: ${result.decision}**` +
      (result.p1_count ? ` — ${result.p1_count} P1 finding(s)` : ""),
  ];
  if (result.auto_apply.length) {
    lines.push("", "Raised by 2+ seats (auto-implement before merge):");
    for (const s of result.auto_apply) lines.push(`- ${s.issue} _(${s.seats.join(", ")})_`);
  }
  return lines.join("\n") + "\n";
}

function main(argv) {
  const args = { binding: [], workerVendor: null, out: null, markdown: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--binding") args.binding = argv[++i].split(",").filter(Boolean);
    else if (a === "--worker-vendor") args.workerVendor = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--markdown") args.markdown = argv[++i];
    else args.files.push(a);
  }
  if (!args.workerVendor || args.binding.length === 0) {
    console.error("usage: aggregate-verdicts.mjs --binding seat1,seat2 --worker-vendor vendor [--out f] [--markdown f] verdicts...");
    process.exit(1);
  }

  const verdicts = args.files.map((source) => {
    try {
      return { source, raw: JSON.parse(readFileSync(source, "utf8")) };
    } catch {
      return { source, raw: null };
    }
  });

  const result = aggregate({
    bindingSeats: args.binding,
    workerVendor: args.workerVendor,
    verdicts,
  });

  const json = JSON.stringify(result, null, 2);
  if (args.out) writeFileSync(args.out, json + "\n");
  if (args.markdown) writeFileSync(args.markdown, renderMarkdown(result));
  console.log(json);
  process.exit(result.decision === "APPROVE" ? 0 : result.decision === "REDO" ? 10 : 20);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
