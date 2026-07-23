#!/usr/bin/env node
// Panel-result carrier (design §2 "GitHub is the state machine", §7 chain of
// custody). The cross-vendor panel (a4) records its machine-readable verdict in
// ONE marker-delimited JSON block inside the advisory PR comment, so the merge
// gate (a6/merge-gate.sh) can read the panel's decision and the exact
// `Reviewed-By: <vendor>/<seat>` trailers the binding seats approved — without a
// parallel store to reconcile. This is the sibling of autofix-state.mjs (same
// marker-JSON-in-a-PR-comment pattern), kept separate so each has its own
// strict, failure-defaulting validator.
//
// Tracked per panel run:
//   decision          — APPROVE | REDO | BLOCKED | INERT (from aggregate)
//   p1_count          — P1 findings in the round
//   approved_trailers — ["Reviewed-By: <vendor>/<seat>", ...] for the binding
//                       seats that APPROVED (the merge-time trailers the gate
//                       needs; commit trailers can't carry them, §7)
//   head_sha          — the PR head SHA the panel reviewed. The gate honors the
//                       block ONLY if this equals the PR's current head — a
//                       stale review must never carry approvals onto new code
//                       (failure default, §7).
//
// CLI (used by the workflows):
//   node panel-result.mjs render --result result.json --head SHA  -> comment block
//   node panel-result.mjs parse  [--file F]                       -> JSON | "null"
//     (parse reads --file, else stdin)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PANEL_RESULT_MARKER = "<!-- panel-result -->";

// Parse the panel-result block out of a PR comment body. Returns null when the
// body is not a panel-result comment or any required field is missing/wrong —
// callers then treat it as "no usable panel result" (the gate falls back to a
// requirement nothing satisfies, so it BLOCKS: failure default, §7).
export function parsePanelResult(commentBody) {
  const text = String(commentBody ?? "");
  if (!text.includes(PANEL_RESULT_MARKER)) return null;
  // The fenced JSON immediately following the marker (mirrors autofix-state).
  const after = text.slice(text.indexOf(PANEL_RESULT_MARKER) + PANEL_RESULT_MARKER.length);
  const m = /```json\s*([\s\S]*?)```/.exec(after);
  if (!m) return null;
  let obj;
  try {
    obj = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const decision = typeof obj.decision === "string" && obj.decision ? obj.decision : null;
  const head_sha = typeof obj.head_sha === "string" && obj.head_sha ? obj.head_sha : null;
  const p1_count = Number.isInteger(obj.p1_count) && obj.p1_count >= 0 ? obj.p1_count : null;
  const approved_trailers = Array.isArray(obj.approved_trailers)
    ? obj.approved_trailers.filter((t) => typeof t === "string" && t.trim())
    : null;
  if (decision === null || head_sha === null || p1_count === null || approved_trailers === null) {
    return null;
  }
  return { decision, p1_count, approved_trailers, head_sha };
}

export function renderPanelResult({ decision, p1_count, approved_trailers, head_sha }) {
  const json = JSON.stringify(
    {
      decision,
      p1_count: Number.isInteger(p1_count) ? p1_count : 0,
      approved_trailers: Array.isArray(approved_trailers) ? approved_trailers : [],
      head_sha: head_sha ?? null,
    },
    null,
    2,
  );
  return [
    PANEL_RESULT_MARKER,
    "<details><summary>Panel result (machine-readable — read by the merge gate)</summary>",
    "",
    "```json",
    json,
    "```",
    "",
    "</details>",
    "",
  ].join("\n");
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function main(argv) {
  const cmd = argv[0];
  if (cmd === "render") {
    let resultFile = null;
    let head = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--result") resultFile = argv[++i];
      else if (argv[i] === "--head") head = argv[++i];
      else { console.error(`panel-result: unknown arg ${argv[i]}`); process.exit(1); }
    }
    if (!resultFile || !head) {
      console.error("panel-result render: --result FILE and --head SHA are required");
      process.exit(1);
    }
    const result = JSON.parse(readFileSync(resultFile, "utf8"));
    process.stdout.write(
      renderPanelResult({
        decision: result.decision,
        p1_count: result.p1_count,
        approved_trailers: result.approved_trailers,
        head_sha: head,
      }),
    );
    return;
  }
  if (cmd === "parse") {
    let file = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--file") file = argv[++i];
      else { console.error(`panel-result: unknown arg ${argv[i]}`); process.exit(1); }
    }
    const body = file ? readFileSync(file, "utf8") : readStdin();
    const parsed = parsePanelResult(body);
    process.stdout.write(parsed ? JSON.stringify(parsed) + "\n" : "null\n");
    return;
  }
  console.error("usage: panel-result.mjs (render --result F --head SHA | parse [--file F])");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
