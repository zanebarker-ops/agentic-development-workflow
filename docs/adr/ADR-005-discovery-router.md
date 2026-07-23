# ADR-005: Discovery router, built shadow

**Status:** Accepted
**Date:** 2026-07-23
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §2, §8, §10; the *Discovery Router — Engine Spec*. This is build-order #1 of the integration plan and the **producer** whose output the dispatcher ([ADR-004](ADR-004-dispatcher-and-gate-contract.md)) consumes. Deferred in ADR-004 pending its companion spec; that spec is now in hand, so it is built here.

## Decision

Build the discovery router as a **deterministic decision core** (`route-discoveries.mjs`)
sitting between the worker *noticing* a problem and anything *fixing* it, plus a
single GitHub-writing filer (`file-discoveries.sh`). Ship it in
`discoveries.mode: shadow` — it files tracked issues and posts a rollup, but
applies **zero** inline fixes — exactly the build-now/flip-later pattern used for
the merge gate (ADR-003) and the dispatcher (ADR-004).

**The trust invariant is the whole point.** The worker may *notice* and *describe*
a problem; it may **not** decide whether that problem modifies the current PR's
scope. That decision is deterministic code, computed from the plan's declared
scope + policy caps — not a prompt the model can argue past. Every discovery
becomes a tracked issue regardless of size; size/scope decides only *where the fix
lands*, never *whether it is tracked*. Nothing is lost.

## What was built

### Deterministic core — `route-discoveries.mjs` (+ `.test.mjs`, 18 cases)

The worker appends one JSON record per noticed problem to
`.agents/out/discoveries.ndjson` (shape in `.agents/schema/discovery.schema.json`)
— **data, not a decision**. The router reads that, the plan's `Affected files` +
`Blast radius`, the real `git diff --name-only` set, and policy, then routes each
discovery by **first match wins** (spec §4):

1. `category`/`severity` ∈ `force_route` → **ESCALATE**
2. file ∉ (plan affected ∪ changed) → **FOLLOWUP** (out of scope)
3. category ∉ `inline.allowed_categories` → **FOLLOWUP**
4. `estimated_lines` > `inline.max_fix_lines` → **FOLLOWUP** (too big)
5. count ≥ `max_inline_fixes` **or** running lines + est > blast radius →
   **FOLLOWUP** + flag `plan_underscoped`
6. else → **INLINE**

Three *independent* inline ceilings (category, per-fix size, count/blast) mean no
single loosened knob reopens the mega-PR door. After the loop, if
`plan_underscoped` and the count of inline-*eligible* discoveries crosses
`round_caps.hard_cap`, the plan is fundamentally under-scoped → emit
`scope-change.md`, which a3's existing checkpoint (design §10) routes to a re-plan.
`dedup_key = sha1(basename(file) | sorted top-5 title tokens)` is computed here so
the filer can link duplicates rather than re-file. The core touches no code and no
GitHub — it only decides.

### Filer — `file-discoveries.sh` (the only GitHub writer)

Runs **after** the PR exists and after verification, so a failing run never
litters child issues. Joins routing (`discovery-plan.json`, by `id`) with content
(the ndjson) and files an issue for **every** entry:

- **escalate** → `agent:blocked` + owner mention.
- **inline** → binding: `agent:found` + `resolved:inline`, and `Closes #<issue>`
  appended to the parent PR body; shadow: `agent:found` backlog (nothing was
  applied, so the PR does not close it — the rollup says so).
- **followup** → `agent:found`, auto-queued (`agent:queued`) only under the
  **cascade governor** (spec §5a): child `discovery-depth` < `cascade_depth` **and**
  fewer than `max_auto_queued_per_run` already queued this run; else filed **held**.

Dedup searches open `agent:found` issues for `discovery-key: <key>` and links
instead of re-filing. **Body markers are the state store** (`Parent`,
`Fixed-in-PR`, `discovery-depth`, `Files`, `discovery-key`) — the dispatcher and a
future janitor read them; no separate DB. A verbose rollup comment lands on the
origin PR (every item is a tracked issue, with queued/held/dup/escalated counts).

### Wiring

- **`a3-execute.yml`** gains the spec §6 sequence between *worker* and *commit*:
  resolve `discoveries.mode` → **route** (deterministic; may emit `scope-change.md`)
  → **bounded inline pass** (binding only; worker re-invoked constrained to
  `inline[]`) → **inline-overflow backstop** (binding; grossly-over-estimate diff →
  `scope-change.md`) → existing scope-change checkpoint. After the PR opens:
  **file** discoveries → optional **overlay hook** → **escalation block** (a
  force-routed discovery blocks the parent and skips the review panel). The panel
  dispatch is guarded on no pending escalation.
- **`policy.yml`** gains the `discoveries.*` block (§7): `mode`, `always_file_issue`,
  `inline.{allowed_categories, max_inline_fixes, max_fix_lines, default_blast_radius_lines}`,
  `followup.{auto_queue, max_auto_queued_per_run, cascade_depth, dedup}`, and an
  empty `force_route[]` (repo-supplied via the overlay).
- **`worker.md`** gains the **Discovery Protocol** section (§8): describe, don't
  decide; never edit outside plan scope to "quickly fix"; repo-relative paths only;
  when unsure, `file_followup`.
- **labels** `resolved:inline` added (`agent:found`/`agent:held` already landed in
  ADR-004 — the dispatcher and router meet exactly there).

## The overlay contract (spec §11) — kept out of the core

A consuming repo attaches its specifics **only** through seams, never by editing
`.agents/scripts/`:

| Seam | Mechanism |
|---|---|
| What is force-escalated | `discoveries.force_route[]` (e.g. `{category: security, severity: P1}`, `{category: schema, destructive: true}`) |
| Which categories may go inline | `discoveries.inline.allowed_categories` |
| Post-file bookkeeping | optional `.agents/hooks/discovery-post-file.sh`, called with `discovery-plan.json` if present |
| Isolation for follow-ups | the repo's own worker overlay (a branch is enough for the engine) |

A repo with no special needs supplies an empty `force_route` and no hook, and the
router works unchanged. `force_route` matching is generic: a discovery matches a
rule when every key in the rule equals the record's field — the engine never
hardcodes which categories are dangerous.

## Build-now / flip-later

`discoveries.mode`: **shadow** (default) files issues + rollup, applies zero inline
fixes; **binding** activates the bounded inline pass. Rollout (spec §12): land in
shadow, watch classification for 5–10 PRs, tune `allowed_categories`/caps against
the noise floor, then flip. The one flip is a policy edit; the core is untouched.

## Consequences

- The loop is now closed: the worker's mid-run findings become **tracked issues**,
  small/in-scope ones destined for the parent PR and big/out-of-scope ones spawned
  as their own queued (or held) issues that the ADR-004 dispatcher runs in
  parallel — capped, overlap-aware, cascade-governed.
- `npm run test:agents` grows from 70 to **88** cases; `lint`, `typecheck`, `test`
  all green; all workflows pass actionlint (v1.7.7).
- Everything runs at **zero extra cost in shadow** (no inline apply, no second
  worker session). The binding inline pass and the SafeGamer overlay (`force_route`,
  `discovery-post-file.sh`) are the only things gated behind the flip / a consumer
  repo.

## Required secrets

Unchanged: only `ANTHROPIC_API_KEY`. The router core and filer use no vendor key;
the binding inline pass reuses the existing worker seat.
