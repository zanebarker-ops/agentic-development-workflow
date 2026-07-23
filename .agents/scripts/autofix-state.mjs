#!/usr/bin/env node
// Autofix round-state — the deterministic bookkeeping the a5 fix loop needs to
// feed round-cap.sh (design §5 dynamic round cap, §2 "GitHub is the state
// machine"). State lives in ONE marker-delimited comment on the PR, so it is
// visible in the GitHub UI and needs no parallel store to reconcile.
//
// Tracked per PR:
//   round            — how many review/fix rounds have run (1-based)
//   rounds_since_p1  — rounds since the last P1 finding (feeds the ship rule)
//   head_sha         — the head SHA the last round reviewed (dedup: an identical
//                      diff must not spend a fresh round)
//
// The round loop is Phase 2 (a5-autofix.yml); this module is its pure core.
//
// CLI (used by the workflow):
//   node autofix-state.mjs parse   < comment-body.txt      -> JSON state or "null"
//   node autofix-state.mjs advance --p1 N --head SHA [--prev-file F]
//                                                          -> new comment body
//     (prev read from --prev-file, else stdin; empty/absent => first round)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const STATE_MARKER = "<!-- autofix-state -->";

// Parse the state out of a PR comment body. Returns null when the body is not an
// autofix-state comment or the JSON is unrecoverable — callers then treat it as
// "no prior round" (advance() starts at round 1).
export function parseState(commentBody) {
  const text = String(commentBody ?? "");
  if (!text.includes(STATE_MARKER)) return null;
  const m = /```json\s*([\s\S]*?)```/.exec(text);
  if (!m) return null;
  let obj;
  try {
    obj = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const round = Number.isInteger(obj.round) ? obj.round : null;
  const rounds_since_p1 = Number.isInteger(obj.rounds_since_p1) ? obj.rounds_since_p1 : null;
  if (round === null || rounds_since_p1 === null) return null;
  return { round, rounds_since_p1, head_sha: typeof obj.head_sha === "string" ? obj.head_sha : null };
}

// Advance the state after a review round that saw `p1_count` P1 findings against
// `head_sha`. First round (prev null) => round 1. A P1 finding resets the
// clean-round counter; otherwise it increments (design §5 ship rule).
export function advanceState(prev, { p1_count, head_sha }) {
  if (!Number.isInteger(p1_count) || p1_count < 0) {
    throw new Error(`advanceState: p1_count must be a non-negative integer, got ${p1_count}`);
  }
  if (prev === null || prev === undefined) {
    return { round: 1, rounds_since_p1: p1_count > 0 ? 0 : 1, head_sha: head_sha ?? null };
  }
  return {
    round: prev.round + 1,
    rounds_since_p1: p1_count > 0 ? 0 : prev.rounds_since_p1 + 1,
    head_sha: head_sha ?? prev.head_sha ?? null,
  };
}

// Dedup guard (§5): a round must not be spent on a diff already reviewed. The
// head SHA identifies the diff, so an unchanged head since the last recorded
// round means "same diff — do not advance". A first round (prev null) or a head
// we cannot compare (no head supplied) advances. Pure and testable; the workflow
// branches on the `same-head` CLI below rather than re-deriving this in shell.
export function shouldAdvance(prev, head_sha) {
  if (prev === null || prev === undefined) return true;
  if (!head_sha) return true;
  return prev.head_sha !== head_sha;
}

export function renderStateComment(state) {
  const json = JSON.stringify(
    { round: state.round, rounds_since_p1: state.rounds_since_p1, head_sha: state.head_sha ?? null },
    null,
    2,
  );
  return [
    STATE_MARKER,
    "**Autofix round state** _(maintained by a5-autofix; do not edit)_",
    "",
    "```json",
    json,
    "```",
    "",
    `Round ${state.round}; ${state.rounds_since_p1} round(s) since the last P1 finding.`,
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
  if (cmd === "parse") {
    const state = parseState(readStdin());
    process.stdout.write(state ? JSON.stringify(state) + "\n" : "null\n");
    return;
  }
  if (cmd === "advance") {
    let p1 = null;
    let head = null;
    let prevFile = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--p1") p1 = Number(argv[++i]);
      else if (argv[i] === "--head") head = argv[++i];
      else if (argv[i] === "--prev-file") prevFile = argv[++i];
      else { console.error(`autofix-state: unknown arg ${argv[i]}`); process.exit(1); }
    }
    if (!Number.isInteger(p1) || p1 < 0) {
      console.error("autofix-state advance: --p1 <non-negative int> is required");
      process.exit(1);
    }
    const prevText = prevFile ? readFileSync(prevFile, "utf8") : readStdin();
    const next = advanceState(parseState(prevText), { p1_count: p1, head_sha: head });
    process.stdout.write(renderStateComment(next));
    return;
  }
  if (cmd === "same-head") {
    let head = null;
    let prevFile = null;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--head") head = argv[++i];
      else if (argv[i] === "--prev-file") prevFile = argv[++i];
      else { console.error(`autofix-state: unknown arg ${argv[i]}`); process.exit(1); }
    }
    if (!head) {
      console.error("autofix-state same-head: --head SHA is required");
      process.exit(1);
    }
    const prevText = prevFile ? readFileSync(prevFile, "utf8") : readStdin();
    // Prints "true" when the head is UNCHANGED since the last round (i.e. a fresh
    // round should NOT be spent); "false" otherwise. The workflow branches on it.
    const same = !shouldAdvance(parseState(prevText), head);
    process.stdout.write(same ? "true\n" : "false\n");
    return;
  }
  console.error("usage: autofix-state.mjs (parse | advance --p1 N --head SHA [--prev-file F] | same-head --head SHA [--prev-file F])");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
