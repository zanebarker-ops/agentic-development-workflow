#!/usr/bin/env node
// Discovery router — deterministic decision core (engine spec §4).
//
// TRUST INVARIANT (why this is a script, not a prompt): the worker may NOTICE and
// DESCRIBE a problem it hits while implementing the approved plan. It may NOT
// decide whether that problem modifies the current PR's scope. That decision is
// deterministic code, computed from the plan's declared scope + policy caps. The
// model doesn't get to argue past the boundary.
//
// Every discovery becomes a tracked issue (the filer does that). Size/scope
// decides only WHERE the fix lands:
//   INLINE   — small, in-scope, safe category, within budget -> fixed in this PR.
//   FOLLOWUP — big / out-of-scope / unsafe category / over budget -> own PR later.
//   ESCALATE — force_route match (repo-declared) -> human decides.
//
// Per-discovery decision, FIRST MATCH WINS (spec §4):
//   1. category/severity ∈ policy.discoveries.force_route  -> ESCALATE
//   2. file ∉ (plan.affected_files ∪ changed_files)        -> FOLLOWUP (out of scope)
//   3. category ∉ inline.allowed_categories                -> FOLLOWUP
//   4. estimated_lines > inline.max_fix_lines              -> FOLLOWUP (too big)
//   5. inline_count ≥ inline.max_inline_fixes
//      OR inline_lines + est > blast_radius_lines          -> FOLLOWUP + plan_underscoped
//   6. else                                                -> INLINE
// Three independent inline ceilings (category, per-fix size, count/blast) mean no
// single loosened knob reopens the mega-PR door.
//
// After the loop: if plan_underscoped AND the count of would-be-inline discoveries
// crosses round_caps.hard_cap, the plan is fundamentally under-scoped -> emit
// scope-change.md so a3 routes to agent:blocked for a re-plan.
//
// This module touches no code and no GitHub — it only decides. IO + side effects
// live in file-discoveries.sh (the only GitHub writer) and a3-execute.yml.
//
// CLI:
//   route-discoveries.mjs --discoveries f.ndjson --plan plans/issue-N.md \
//       --changed changed.txt [--out discovery-plan.json] \
//       [--scope-change-out scope-change.md] [--policy p.yml]
//   Exit 0 always (a3 branches on the emitted files); 1 = usage/read error.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";

const asArray = (x) => (Array.isArray(x) ? x : []);

// ---- dedup key (spec §5) ----------------------------------------------------
// sha1( basename(file) + "|" + sort(top-5 title keyword tokens) ). Stable across
// runs and repos so the filer can match an existing open agent:found issue rather
// than re-filing. Tokens: lowercase alphanumeric words of length >= 3, first five
// in appearance order, then sorted — deterministic and order-insensitive.
export function titleTokens(title) {
  const seen = new Set();
  const out = [];
  for (const w of String(title ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (w.length < 3 || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length === 5) break;
  }
  return out.sort();
}

export function dedupKey(file, title) {
  const base = basename(String(file ?? ""));
  const payload = `${base}|${titleTokens(title).join(",")}`;
  return createHash("sha1").update(payload).digest("hex");
}

// ---- force_route matching (spec §4.1, §11) ----------------------------------
// A discovery matches a rule when EVERY key in the rule equals the discovery's
// field (strict ===). An empty rule set never matches. Repos declare the rules;
// the engine never hardcodes which categories are dangerous.
export function matchForceRoute(discovery, rules) {
  for (const rule of asArray(rules)) {
    if (rule && typeof rule === "object") {
      const keys = Object.keys(rule);
      if (keys.length > 0 && keys.every((k) => discovery[k] === rule[k])) return rule;
    }
  }
  return null;
}

// ---- core routing (spec §4) -------------------------------------------------
export function route({
  discoveries = [],
  affectedFiles = [],
  changedFiles = [],
  blastRadiusLines = null,
  policy = {},
  hardCap = Infinity,
} = {}) {
  const inlineCfg = policy?.inline ?? {};
  const allowed = asArray(inlineCfg.allowed_categories);
  const maxInline = Number.isFinite(inlineCfg.max_inline_fixes) ? inlineCfg.max_inline_fixes : 0;
  const maxFixLines = Number.isFinite(inlineCfg.max_fix_lines) ? inlineCfg.max_fix_lines : 0;
  const blast =
    Number.isFinite(blastRadiusLines) && blastRadiusLines > 0
      ? blastRadiusLines
      : Number.isFinite(inlineCfg.default_blast_radius_lines)
        ? inlineCfg.default_blast_radius_lines
        : 0;
  const forceRules = asArray(policy?.force_route);

  const inScope = new Set([...asArray(affectedFiles), ...asArray(changedFiles)]);

  const inline = [];
  const followup = [];
  const escalate = [];
  let inlineCount = 0;
  let inlineLines = 0;
  let planUnderscoped = false;
  let wouldBeInline = 0; // discoveries that pass filters 1-4 (legitimately inline-eligible)

  for (const d of asArray(discoveries)) {
    const key = dedupKey(d.file, d.title);
    const base = { id: d.id, file: d.file, dedup_key: key };
    const est = Number.isFinite(d.estimated_lines) ? d.estimated_lines : 0;

    // 1. force_route -> ESCALATE
    const rule = matchForceRoute(d, forceRules);
    if (rule) {
      escalate.push({ ...base, reason: `force_route match ${JSON.stringify(rule)}` });
      continue;
    }
    // 2. out of scope -> FOLLOWUP
    if (!inScope.has(d.file)) {
      followup.push({ ...base, reason: `out of scope: ${d.file} not in plan Affected-files ∪ changed set` });
      continue;
    }
    // 3. category not inline-allowed -> FOLLOWUP
    if (!allowed.includes(d.category)) {
      followup.push({ ...base, reason: `category '${d.category}' not in inline.allowed_categories` });
      continue;
    }
    // 4. too big -> FOLLOWUP
    if (est > maxFixLines) {
      followup.push({ ...base, reason: `estimated_lines ${est} > inline.max_fix_lines ${maxFixLines}` });
      continue;
    }
    // Passed the safety filters: legitimately inline-eligible.
    wouldBeInline++;
    // 5. count / blast-radius budget -> FOLLOWUP + plan_underscoped
    if (inlineCount >= maxInline) {
      planUnderscoped = true;
      followup.push({ ...base, reason: `inline count cap reached (max_inline_fixes ${maxInline})` });
      continue;
    }
    if (inlineLines + est > blast) {
      planUnderscoped = true;
      followup.push({ ...base, reason: `would exceed blast radius (${inlineLines}+${est} > ${blast})` });
      continue;
    }
    // 6. INLINE
    inline.push({ ...base, reason: "in-scope, safe category, within size/count/blast budget" });
    inlineCount++;
    inlineLines += est;
  }

  const scopeChange = planUnderscoped && wouldBeInline >= hardCap;

  return {
    inline,
    followup,
    escalate,
    budget: { inline_count: inlineCount, inline_lines: inlineLines, blast_radius_lines: blast },
    planUnderscoped,
    scopeChange,
  };
}

// ---- plan parsing (tolerant; CLI-only, keeps route() pure) -------------------
// Affected files: the list items under a "## Affected files" heading. Each may be
// a `code`-spanned repo-relative path; we take the first backticked token, else a
// bare path-looking token. Blast radius: the first integer under "## Blast radius"
// (prose like "Minimal." yields none -> caller uses the policy default).
export function parseAffectedFiles(planText) {
  const lines = String(planText ?? "").split(/\r?\n/);
  const files = [];
  let inSection = false;
  for (const line of lines) {
    const heading = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      inSection = /affected files/i.test(heading[1]);
      continue;
    }
    if (!inSection) continue;
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!item) continue;
    const backticked = /`([^`]+)`/.exec(item[1]);
    let token = backticked ? backticked[1] : item[1].split(/[\s—:]/)[0];
    token = String(token).trim();
    if (token && (token.includes("/") || /\.[a-z0-9]+$/i.test(token))) files.push(token);
  }
  return [...new Set(files)];
}

export function parseBlastRadius(planText) {
  const lines = String(planText ?? "").split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const heading = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      inSection = /blast radius/i.test(heading[1]);
      continue;
    }
    if (inSection) {
      const m = /(\d+)/.exec(line);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

// ---- CLI --------------------------------------------------------------------
function loadPolicy(policyPath) {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const p = policyPath ?? process.env.AGENTS_POLICY_PATH ?? join(repoRoot, ".agents", "policy.yml");
  return parse(readFileSync(p, "utf8"));
}

function parseNdjson(text) {
  const records = [];
  let skipped = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      skipped++;
    }
  }
  return { records, skipped };
}

function main(argv) {
  const args = { discoveries: null, plan: null, changed: null, out: null, scopeChangeOut: null, policy: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--discoveries") args.discoveries = argv[++i];
    else if (a === "--plan") args.plan = argv[++i];
    else if (a === "--changed") args.changed = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--scope-change-out") args.scopeChangeOut = argv[++i];
    else if (a === "--policy") args.policy = argv[++i];
    else { console.error(`route-discoveries: unknown arg ${a}`); process.exit(1); }
  }
  if (!args.discoveries) {
    console.error("usage: route-discoveries.mjs --discoveries f.ndjson --plan p.md --changed c.txt [--out f] [--scope-change-out f]");
    process.exit(1);
  }

  // No discoveries file / empty -> an empty plan is a valid, common result.
  let ndjson = "";
  try {
    ndjson = readFileSync(args.discoveries, "utf8");
  } catch {
    ndjson = "";
  }
  const { records, skipped } = parseNdjson(ndjson);
  if (skipped) console.error(`route-discoveries: skipped ${skipped} malformed discovery line(s)`);

  const planText = args.plan ? (() => { try { return readFileSync(args.plan, "utf8"); } catch { return ""; } })() : "";
  const changedText = args.changed ? (() => { try { return readFileSync(args.changed, "utf8"); } catch { return ""; } })() : "";
  const changedFiles = changedText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  const policy = loadPolicy(args.policy);
  const discPolicy = policy?.discoveries ?? {};
  const hardCap = Number.isFinite(policy?.round_caps?.hard_cap) ? policy.round_caps.hard_cap : Infinity;

  const plan = route({
    discoveries: records,
    affectedFiles: parseAffectedFiles(planText),
    changedFiles,
    blastRadiusLines: parseBlastRadius(planText),
    policy: discPolicy,
    hardCap,
  });

  const out = JSON.stringify(plan, null, 2) + "\n";
  if (args.out) writeFileSync(args.out, out);
  else process.stdout.write(out);

  if (plan.scopeChange && args.scopeChangeOut) {
    const body = [
      "# Scope change — the plan is under-scoped",
      "",
      `The worker's discoveries would require ${plan.budget.inline_count} inline fix(es) and more`,
      `were bumped to follow-ups by the count/blast-radius budget; the number of legitimately`,
      `inline-eligible discoveries crossed the hard cap (round_caps.hard_cap).`,
      "",
      "This means the approved plan misunderstood the blast radius. Per design §10 this stops",
      "for a re-plan rather than improvising a mega-PR. Comment `/replan` with guidance, then",
      "re-approve the revised plan.",
      "",
      "See `.agents/out/discovery-plan.json` for the full per-discovery verdict.",
      "",
    ].join("\n");
    writeFileSync(args.scopeChangeOut, body);
    console.error("route-discoveries: plan under-scoped past hard cap — wrote scope-change.md");
  }

  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
