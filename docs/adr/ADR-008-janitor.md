# ADR-008: Janitor cron, built report-only

**Status:** Accepted
**Date:** 2026-07-23
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §2, §4 (label state machine); integration plan §1.4 and the engine build handoff §5. Builds on the dispatcher (ADR-004) and follows the build-now/flip-later pattern of ADR-004/006/007.

## Decision

Build the **janitor** — the unattended-fleet backstop — as a deterministic,
unit-tested core shipped **report-only** behind its own policy flag. The happy
path assumes every workflow finishes and every label tracks reality; an
unattended fleet drifts when it doesn't (runner eviction, timeout, a cancelled
`concurrency` run, a drain the dispatcher missed). Nothing else reconciles that.

## What was built

### Deterministic core

- **`.agents/scripts/janitor.mjs`** (+ `.test.mjs`, 12 cases). Pure
  `reconcile({ policy, now, issues })` returns three action lists:
  - **Reset stuck claim** — an in-progress claim label (`agent:planning` /
    `agent:executing`) with **no live workflow run** whose issue has been quiet
    past `janitor.stale_minutes` → the owning run died → reset to `agent:queued`
    so the dispatcher retries.
  - **Escalate stuck fix** — the same staleness, but for `pr:fixing` (a PR already
    exists). The janitor **never silently restarts** work that has a PR → escalate
    to `agent:blocked` for a human (design "never silent").
  - **Promote stranded hold** — an `agent:held` issue whose blocking parent is no
    longer in flight (merged/closed) should have been drained by the dispatcher →
    promote to `agent:queued` as the backstop.
  - Two fail-safes: the staleness threshold defaults to **90 minutes** — greater
    than the longest workflow timeout (60m) — so a *live-but-quiet* run is never
    falsely reset; and an unparseable `updatedAt` is treated as **not stale** (the
    janitor never acts on an issue it cannot age).

### Driver workflow

- **`.github/workflows/janitor.yml`** — hourly cron + `workflow_dispatch`.
  Gathers open claim/held issues (labels, `updatedAt`), the set of live head
  branches (in-progress runs → `agent/issue-N`), and — for held issues — the
  `Parent: #N` body marker and whether that parent is still in flight. Runs
  `janitor.mjs`, publishes the plan to the run summary. Single-flight
  `concurrency:` group. Binding enact relabels + comments (visible, never silent).
- **`.agents/policy.yml`** gains `janitor.{mode: shadow, stale_minutes: 90}`.

## Build-now / flip-later (one flag)

| `janitor.mode` | Shadow (default) | Binding |
|---|---|---|
| `janitor.yml` | posts the reconciliation plan to the run summary; **changes nothing** | resets stuck claims (→ `agent:queued`), escalates stuck fixes (→ `agent:blocked` + owner), promotes stranded holds (→ `agent:queued`), each with a visible comment |

The janitor reads the same label state machine every other component uses and
introduces **no new label** — it only moves issues between existing states, so it
is safe to flip independently of the dispatcher/queue flags.

## Deliberately deferred

- **Orphan pruning** (branches with no open PR + closed issue; stale
  worktrees/beads). Worktrees/beads are the SafeGamer overlay, not engine core;
  branch pruning is destructive and a later refinement once the reset/escalate/
  promote reconciliations are calibrated.
- **Reset-count governor** — cap how many times the janitor resets the same issue
  before it escalates instead (a persistently-dying claim is itself a signal).
  Today a genuinely failing chain already reaches `agent:blocked` via its own
  escalation path; a dedicated counter is a follow-up.

## Consequences

- The fleet now has a deterministic, tested backstop for the drift the happy path
  misses — at **zero cost and zero keys**, changing nothing until one flag flips.
- `npm run test:agents` grows by 12 cases; `lint`, `typecheck`, `test` all green;
  `janitor.yml` is actionlint-clean.

## Required secrets

None. `janitor.yml` uses the default `GITHUB_TOKEN`; no new secret is introduced.
