# ADR-004: Dispatcher + domain gate contract, built report-only

**Status:** Accepted
**Date:** 2026-07-23
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §2, §6, §7, §12 (Phase 4). Implements the first two components of the integration plan (*Agentic Workflow — Remaining Work & Repo Change List*): §1.1 the **dispatcher** and §1.3 the **domain gate contract**. Builds on [ADR-003](ADR-003-phase-2-binding-ready-dormant.md).

## Decision

Build the **consumer side of the loop** — the piece that runs queued work in
parallel and the seam that lets one engine drive many repos — as two deterministic,
unit-tested cores, each shipped **report-only** behind its own policy flag, exactly
as Phase 2 shipped the merge gate. Nothing changes labels or gates until an owner
flips a one-line policy field.

1. **Domain gate contract** (integration plan §1.3, the reusability seam).
   Generalize "which checks are required" from a hardcoded/branch-protection list
   into a **declared list in policy** — `gates.required[]`. The generic engine
   reads the *names* and verifies each is green on the PR head SHA; it never learns
   what a gate *does*. A consumer repo supplies the gate *implementations*
   (`playwright-smoke`, `supabase-safety`, `lighthouse`, …) and lists them in its
   own `policy.yml`; no engine-core edit. This is the seam that makes the engine a
   platform rather than a single-app tool.

2. **Dispatcher** (integration plan §1.1, the missing consumer). The engine ran one
   human-labelled chain at a time. `dispatch.mjs` decides, each scheduler tick,
   which queued chains to start under a **concurrency cap**, which follow-ups to
   **hold** because their files overlap an in-flight parent PR, and which held
   backlog to **drain** into the ready queue — all deterministically.

## What was built

### Domain gate contract

- **`.agents/scripts/gate-check.mjs`** (+ `.test.mjs`, 12 cases). Pure core:
  - `resolveRequiredGates(policy)` — the declared `gates.required[]`, trimmed and
    de-duplicated, order preserved; `[]` when undeclared.
  - `evaluateGates({ checkRuns, required })` — a gate is satisfied only if it
    produced ≥1 check-run and **every** run for that name concluded `success`.
    Missing, `failure`, `neutral`, `cancelled`, `timed_out`, `skipped`, or pending
    (`null`) never satisfy — *ambiguous output must never count as passed* (§7).
    This rule is duplicated from `merge-gate.mjs`'s `checksSatisfied` **on purpose**,
    so neither module can weaken the other.
  - CLI `list` (the required names as JSON — one resolver for every workflow) and
    `eval` (verify a gathered check-run set; exit `30` blocks).
- **`.agents/policy.yml`** gains `gates.required: [checks, workflow-lint, secret-scan]`
  — this repo's own published check-run (job) names, so the contract is live and
  truthful for the demo target today.
- **`merge-gate.sh`** now sources its required-checks list from
  `gate-check.mjs list` first (the declared contract), falling back to branch
  protection, then `$REQUIRED_CHECKS`, then empty-with-NOTICE. Names are matched
  against the Checks API, which returns **job names** (`checks`), not the
  `workflow / job` contexts branch protection uses — so the declared list is also
  a *correctness* fix over the context-name fallback.

### Dispatcher

- **`.agents/scripts/dispatch.mjs`** (+ `.test.mjs`, 16 cases). Pure `decide()`:
  - **Cap** — start at most `max_parallel − in-flight` chains; over-subscription
    never yields negative slots; a missing cap defaults to **0** (fail-safe: an
    unconfigured dispatcher starts nothing).
  - **Overlap-aware ordering** (the safety rule, §1.1) — a follow-up whose target
    files intersect its still-in-flight **parent PR's** diff is held, and the hold
    does **not** consume a slot (the next eligible issue starts instead). No parent,
    parent already merged, or no file overlap → eligible now. Deterministic file-set
    intersection on repo-relative paths — a check, not a guess. Prevents the
    "N green branches silently clobber each other" failure.
  - **Drain** — as slots free, promote the oldest held (`agent:found`) backlog into
    `agent:queued`, capped at the free-slot count so the queue is primed but never
    over-filled past the cap.
  - Queue order is FIFO by `createdAt`, tie-broken by issue number; undated items
    sort last so they can't jump the queue. Both drain rules default on; only an
    explicit `false` disables them.
- **`.agents/policy.yml`** gains `concurrency.{max_parallel: 2, mode: shadow}` and
  `drain.{promote_held, overlap_hold}` (integration plan build order §6.3: start at 2).
- **`.github/workflows/a0-dispatch.yml`** — scheduler (cron `*/15` +
  `workflow_dispatch`). Gathers in-flight / queued / held issues (labels queried
  OR-wise and unioned) plus in-flight PRs' changed files, runs `dispatch.mjs`, and
  publishes the plan to the run summary. A single-flight `concurrency:` group is the
  backstop against two ticks grabbing the same slot.
- **Labels** `agent:found` (undispatched backlog) and `agent:held` (overlap /
  cascade hold) added to `.github/labels.json`.

### The permanent human checkpoint

- `checkpoints.schema_destructive: gate` added to policy (integration plan §7) — a
  destructive migration routes to the escalation inbox even at full autonomy; the
  apply step stays human. Recorded now next to the gate contract because the domain
  gates (`supabase-safety`) are where it will be enforced.

## Build-now / flip-later (two independent flags)

| Flag | Shadow (default) | Binding |
|---|---|---|
| `concurrency.mode` | `a0-dispatch` posts the plan to the run summary; **changes no labels** | promotes drained backlog (`agent:found` → `agent:queued`) and marks overlap holds (`agent:held`) |
| `gates.required[]` | resolved and honored by `merge-gate.sh`, which is itself report-only until `enforcement.mode: binding` | required checks the merge gate enforces at the flip |

Flipping `concurrency.mode` to `binding` also requires making `agent:queued` a
**dispatcher-gated** state so the cap is real — today `a1-plan` starts on
`agent:queued` directly. That intake rewire is the documented flip step; it is
deliberately **not** done here, so the live Phase 0–2 flow is unchanged.

## Deliberately deferred

- **Discovery router** (integration plan §1.1 producer; build order #1). Its
  companion `discovery-router-spec.md` is not in this repo; building it faithfully
  needs that spec. The dispatcher is the *consumer* and is complete without it —
  it simply has no `agent:found` backlog or queued `parent`/`files` to act on until
  the router lands. The overlap check is wired to read those fields the moment they
  exist. `resolved:inline` (a discovery-router label) is deferred with it.
- **Merge queue** (§1.2), post-merge verifier / janitor / cost ledger (§1.4),
  `workflow_call` reusability conversion + `OVERLAY.md` (§4.3) — later increments.

## Consequences

- The engine now declares its gate contract in one place and has a deterministic,
  tested consumer for parallel work — at **zero cost and zero keys**, enforcing
  nothing.
- `npm run test:agents` grows from 42 to **70** cases; `lint`, `typecheck`, `test`
  all green. `a0-dispatch.yml` is YAML-validated (actionlint runs in CI's
  `workflow-lint` job).
- Two small config flips (`concurrency.mode`, plus the `agent:queued` intake
  rewire) arm the dispatcher; declaring a consumer repo's gates is an edit to *its*
  `policy.yml`, never to the engine.

## Required secrets

Unchanged: only `ANTHROPIC_API_KEY` for the live path. `a0-dispatch` uses the
default `GITHUB_TOKEN`; no new secret is introduced.
