# ADR-006: Merge queue, built report-only

**Status:** Accepted
**Date:** 2026-07-23
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §2, §7; integration plan §1.2 (*Agentic Workflow — Remaining Work & Repo Change List*) and the engine build handoff §4. Builds on [ADR-004](ADR-004-dispatcher-and-gate-contract.md) (dispatcher + gate contract) and [ADR-003](ADR-003-phase-2-binding-ready-dormant.md) (the trailer-preserving merge gate).

## Decision

Build the **merge queue** — the piece that makes the dispatcher's parallel work
*safe to land* — as a deterministic, unit-tested core shipped **report-only**
behind its own policy flag, exactly as the dispatcher (ADR-004) and merge gate
(ADR-003) shipped. The dispatcher runs N chains in parallel; without a queue,
N branches each green against an **old** base merge blindly and silently clobber
each other (the ADR-#62 failure). The queue **serializes** them: one PR at the
front of the queue is acted on per tick.

## What was built

### Deterministic core

- **`.agents/scripts/merge-queue.mjs`** (+ `.test.mjs`, 18 cases). Two pure functions:
  - `orderQueue(prs)` — deterministic serialize order: FIFO by `enqueuedAt`,
    tie-broken by PR number, undated entries last. Identical ordering discipline
    to `dispatch.mjs`'s `byAgeThenNumber`, so both consumers order work the same way.
  - `decideFront({ pr, requiredGates, checkRuns })` — the single action for the
    front PR, in priority order (each a failure default — never merge on ambiguity):
    - `SKIP` — not an open, non-draft PR (doesn't belong in the queue).
    - `REQUEUE` — `mergeable: CONFLICTING`: a rebase needs manual resolution; send
      it to the back, **never force-push a resolution** (§1.2).
    - `WAIT` — `mergeable: UNKNOWN` (GitHub hasn't computed it), or a required gate
      still **pending** on the head. Hold, retry next tick.
    - `REBASE` — mergeable but **behind base**: bring the latest base in, then
      re-verify gates on the rebased head (never merge stale code).
    - `MERGE` — up to date **and** every required gate green on the head SHA.
    - `BLOCK` — a required gate **genuinely failed** on the head (a non-null,
      non-`success` conclusion): escalate.
  - The green check reuses `gate-check.mjs`'s `evaluateGates` — the **one** gate
    rule (design §7 "FAILED never passes"), so the queue can never pass something
    the merge gate would fail. A deliberate refinement over the gate's buckets: the
    queue splits a *still-running* gate (conclusion `null` → `WAIT`, retry) from a
    *genuinely failed* one (`failure`/`neutral`/… → `BLOCK`, escalate). For the
    merge gate both are "not green"; for the **queue** they need different actions,
    or every PR whose CI hasn't finished would be escalated to a human.

### Driver workflow

- **`.github/workflows/a7-merge-queue.yml`** — scheduler (cron `*/15` +
  `workflow_dispatch`). Gathers the queue (open non-draft PRs to the base), orders
  it, gathers the **front** PR's state (mergeability, behind-base via the compare
  API, gate check-runs on the head SHA), runs `merge-queue.mjs`, and publishes the
  plan to the run summary. A single-flight **`concurrency:` group is the
  serializer** — at most one tick acts on the front at a time.
- **`.agents/policy.yml`** gains `merge_queue.{mode: shadow, base_branch: main,
  post_merge_smoke: true}`.
- **`.github/labels.json`** gains `merge:blocked` (a held PR — base conflict or a
  failed gate; used by the binding escalate path, inert in shadow).

### The MERGE action routes through the merge gate (trailer preservation)

The handoff (§4) is explicit: *preserve `Reviewed-By` trailers across squash —
don't regress it.* Rather than re-implement merging (and risk regressing the
squash-body logic `merge-gate.mjs` learned), the queue's `MERGE` action **hands
the front PR to `merge-gate.sh --execute`** — the single merge choke point, which
already rebuilds a squash body carrying every trailer (ADR-003). The queue thus
serializes *around* the existing gate; it never merges directly. `merge-gate.sh`
re-checks `enforcement.mode` itself, so a real merge needs **both** flags binding
(`merge_queue.mode` and `enforcement.mode`) — defense in depth.

### Post-merge integration smoke

`merge_queue.post_merge_smoke` (binding) re-runs `gates.required[]` on the **base**
after a merge (`ci.yml` on the base ref) to catch **semantic** conflicts — two PRs
each green in isolation that break together. `ci.yml` does not run on push to base
(it was trimmed to save minutes), so this is the base's re-verification.

## Native vs custom (the choice the handoff asks us to report)

We built the **custom serializer (`a7`)**, not GitHub's native merge queue, for
three reasons:

1. **Portability.** Native merge queue is a per-repo ruleset an owner configures in
   settings; the engine must drive all 11 repos from code + `policy.yml`. `a7`
   works the moment a repo adopts the engine, with no per-repo GitHub-settings step.
2. **Trailer preservation.** Native merge queue merges via its **own** path, which
   would bypass `merge-gate.mjs`'s trailer-preserving squash body — the exact
   regression the handoff warns against. Routing `MERGE` through `merge-gate.sh`
   guarantees it.
3. **One gate rule.** `a7` re-verifies via the same `gate-check.mjs`/`merge-gate.sh`
   contract the rest of the engine uses; native's "re-run required checks" is a
   parallel mechanism that could drift from `policy.gates.required[]`.

Native merge queue remains a valid **owner opt-in** at the flip for repos that want
it; the ADR notes it, `a7` is the portable default.

## Build-now / flip-later (one flag)

| `merge_queue.mode` | Shadow (default) | Binding |
|---|---|---|
| `a7-merge-queue` | orders the queue, decides the front action, posts the plan to the run summary; **changes nothing** | enacts the front action: `REBASE` via `update-branch` (never force-push), `MERGE` via `merge-gate.sh --execute` (trailer-preserving), `REQUEUE`/`BLOCK` via `merge:blocked` + comment (never silent), plus the post-merge smoke |

Flipping `merge_queue.mode` to binding is only meaningful once `enforcement.mode`
is also binding and `MERGE_BOT_TOKEN` is provisioned (both re-checked by
`merge-gate.sh`). At the flip, a4's direct `APPROVE → a6` dispatch (ADR-003)
should be rewired so approved PRs **enter the queue** rather than dispatching the
merge gate directly — the queue then serializes them through `a6`. That intake
rewire is the documented flip step; like ADR-004's `agent:queued` rewire, it is
deliberately **not** done here, so the live Phase 0–2 flow is unchanged.

## Deliberately deferred

- The a4 `APPROVE → queue` intake rewire (above) — a flip-time change.
- Cross-tick requeue governor (cap how many times a conflicting PR is requeued
  before it must escalate). Today `REQUEUE` re-queues and `BLOCK` escalates; a
  persistent conflict surfaces as `merge:blocked` via `BLOCK` when its gates fail,
  never silently. A dedicated requeue counter is a later refinement.
- Post-merge **verifier seat** and **janitor** (integration plan §1.4, Phase 3),
  and the `workflow_call` reusability conversion + `OVERLAY.md` (§4.3).

## Consequences

- The engine now has a deterministic, tested serializer for concurrent green PRs —
  at **zero cost and zero keys**, enforcing nothing until one policy flag flips.
- `npm run test:agents` grows by 18 cases; `lint`, `typecheck`, `test` all green.
  `a7-merge-queue.yml` is actionlint-clean (CI's `workflow-lint` job).
- One config flip (`merge_queue.mode`, atop `enforcement.mode` + `MERGE_BOT_TOKEN`)
  arms the queue; the a4 intake rewire is the documented remaining flip step.

## Required secrets

Unchanged for shadow: none beyond the live path's `ANTHROPIC_API_KEY`. At the flip,
`MERGE_BOT_TOKEN` (already the merge-gate identity, ADR-003) is the only identity
allowed to land a merge; `a7` falls back to `GITHUB_TOKEN`, which cannot merge
protected `main`, so a mis-flip fails loudly.
