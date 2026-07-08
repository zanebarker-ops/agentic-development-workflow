#!/usr/bin/env node
// Read a value from .agents/policy.yml by dot-path.
//
//   node .agents/scripts/policy-get.mjs seats.planner.model
//   node .agents/scripts/policy-get.mjs round_caps.hard_cap
//   node .agents/scripts/policy-get.mjs seats.worker.mode
//
// Prints the scalar (or JSON for objects/arrays) on stdout. Exits 1 if the
// path does not exist — callers must fail loudly, never guess a default.
// This is the ONLY sanctioned way for workflows/scripts to read policy;
// model IDs must never be hardcoded anywhere else (design §6, field lesson).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const policyPath = process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");

const path = process.argv[2];
if (!path) {
  console.error("usage: policy-get.mjs <dot.path>");
  process.exit(1);
}

const policy = parse(readFileSync(policyPath, "utf8"));

let node = policy;
for (const key of path.split(".")) {
  if (node === null || typeof node !== "object" || !(key in node)) {
    console.error(`policy-get: path not found: ${path} (missing segment: ${key})`);
    process.exit(1);
  }
  node = node[key];
}

if (node === null || typeof node !== "object") {
  process.stdout.write(String(node) + "\n");
} else {
  process.stdout.write(JSON.stringify(node) + "\n");
}
