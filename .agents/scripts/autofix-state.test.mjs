import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  STATE_MARKER,
  parseState,
  advanceState,
  renderStateComment,
  shouldAdvance,
} from "./autofix-state.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "autofix-state.mjs");

test("parseState returns null for a non-state comment", () => {
  assert.equal(parseState("just a normal comment"), null);
  assert.equal(parseState(""), null);
  assert.equal(parseState(null), null);
});

test("parseState reads round/rounds_since_p1/head_sha from a rendered comment", () => {
  const body = renderStateComment({ round: 3, rounds_since_p1: 2, head_sha: "abc123" });
  assert.ok(body.includes(STATE_MARKER));
  assert.deepEqual(parseState(body), { round: 3, rounds_since_p1: 2, head_sha: "abc123" });
});

test("parseState returns null when JSON is malformed or fields missing", () => {
  const marker = STATE_MARKER;
  assert.equal(parseState(`${marker}\n\`\`\`json\n{ not json }\n\`\`\``), null);
  assert.equal(parseState(`${marker}\n\`\`\`json\n{"round": 1}\n\`\`\``), null); // missing rounds_since_p1
  assert.equal(parseState(`${marker}\n\`\`\`json\n{"round": "x", "rounds_since_p1": 0}\n\`\`\``), null);
});

test("advanceState from null starts at round 1", () => {
  assert.deepEqual(advanceState(null, { p1_count: 0, head_sha: "sha1" }), {
    round: 1,
    rounds_since_p1: 1,
    head_sha: "sha1",
  });
  assert.deepEqual(advanceState(null, { p1_count: 2, head_sha: "sha1" }), {
    round: 1,
    rounds_since_p1: 0,
    head_sha: "sha1",
  });
});

test("advanceState increments round; a clean round increments rounds_since_p1", () => {
  const s1 = advanceState(null, { p1_count: 0, head_sha: "a" });
  const s2 = advanceState(s1, { p1_count: 0, head_sha: "b" });
  assert.deepEqual(s2, { round: 2, rounds_since_p1: 2, head_sha: "b" });
});

test("advanceState resets rounds_since_p1 to 0 when a P1 is found", () => {
  const s1 = advanceState(null, { p1_count: 0, head_sha: "a" });
  const s2 = advanceState(s1, { p1_count: 0, head_sha: "b" });
  const s3 = advanceState(s2, { p1_count: 1, head_sha: "c" });
  assert.equal(s3.round, 3);
  assert.equal(s3.rounds_since_p1, 0);
});

test("advanceState keeps previous head_sha when none supplied", () => {
  const s1 = advanceState(null, { p1_count: 0, head_sha: "a" });
  const s2 = advanceState(s1, { p1_count: 0, head_sha: null });
  assert.equal(s2.head_sha, "a");
});

test("advanceState rejects a non-integer p1_count", () => {
  assert.throws(() => advanceState(null, { p1_count: -1, head_sha: "a" }), /non-negative integer/);
  assert.throws(() => advanceState(null, { p1_count: 1.5, head_sha: "a" }), /non-negative integer/);
});

test("render -> parse round-trips", () => {
  const state = { round: 7, rounds_since_p1: 5, head_sha: "deadbeef" };
  assert.deepEqual(parseState(renderStateComment(state)), state);
});

test("shouldAdvance: unchanged head does not advance; changed head does", () => {
  const prev = { round: 2, rounds_since_p1: 1, head_sha: "abc" };
  assert.equal(shouldAdvance(prev, "abc"), false); // same diff -> no round spent
  assert.equal(shouldAdvance(prev, "def"), true); // new diff -> advance
});

test("shouldAdvance: no prior state or no head supplied advances", () => {
  assert.equal(shouldAdvance(null, "abc"), true); // first round
  assert.equal(shouldAdvance({ round: 1, rounds_since_p1: 0, head_sha: "abc" }, null), true);
});

function sameHead(head, prevBody) {
  const res = spawnSync("node", [CLI, "same-head", "--head", head], {
    input: prevBody ?? "",
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

test("same-head CLI: matching SHA -> true", () => {
  const prev = renderStateComment({ round: 2, rounds_since_p1: 1, head_sha: "abc" });
  assert.equal(sameHead("abc", prev), "true");
});

test("same-head CLI: different SHA -> false", () => {
  const prev = renderStateComment({ round: 2, rounds_since_p1: 1, head_sha: "abc" });
  assert.equal(sameHead("zzz", prev), "false");
});

test("same-head CLI: no prior state -> false", () => {
  assert.equal(sameHead("abc", ""), "false");
});

test("same-head CLI: --head is required (fails loud)", () => {
  const res = spawnSync("node", [CLI, "same-head"], { input: "", encoding: "utf8" });
  assert.notEqual(res.status, 0);
});
