# ADR-009: The reusability seam — one engine, many repos

**Status:** Accepted
**Date:** 2026-07-23
**Context:** integration plan §4.3 (the reusability seam) and §4.4 (the SafeGamer overlay); the contract itself lives in [.agents/OVERLAY.md](../../.agents/OVERLAY.md). Builds on every prior ADR: what is being made reusable is the whole pipeline (ADR-001) with its panel (ADR-002), dormant binding layer (ADR-003), dispatcher + gate contract (ADR-004), discovery router (ADR-005), merge queue (ADR-006), cost ledger (ADR-007) and janitor (ADR-008).

## Decision

Ship the engine as **reusable workflows** (`on: workflow_call`) that each consumer
repo drives through a **thin caller** of the same filename, with everything
repo-specific attached at declared seams (policy, gates, seat overlays, hooks) —
never by forking the engine. The alternative, a template repo copied 11 times,
was rejected: template drift is unrecoverable, and every fix would need 11 PRs.

## The three problems this had to solve

### 1. The caller owns the checkout — so the engine must check ITSELF out

In a reusable workflow the `github` context always belongs to the **caller**, so
`actions/checkout` lands the *consumer's* repo in the workspace. The engine's own
`.agents/scripts/**`, seat prompts, adapters and schema are simply not on disk.
Every stage therefore resolves an **engine checkout** first:

- `github.job_workflow_ref` is empty in the engine's own runs → `$ENGINE` is `.`
  and every path is byte-for-byte what it was before the seam.
- In a consumer run it names the called workflow (`owner/repo/.github/workflows/
  a1-plan.yml@v1`), so the engine checks itself out to `.engine` pinned to
  `github.job_workflow_sha` — **the exact commit of the workflow being run**, so
  code and workflow can never disagree — and `$ENGINE` is `.engine`.
- `.engine/` is appended to `.git/info/exclude` so an engine checkout can never
  leak into a consumer's commits (a3 stages with `git add -A`).
- `npm ci` installs **only the engine's** dependencies (`working-directory:
  $ENGINE`). A consumer's own build tooling is its business — that is what the
  `worker-pre.sh` hook is for.

Engine files are read from `$ENGINE`; consumer files (`policy.yml`, `.agents/out/**`,
`.agents/hooks/**`, seat overlays, the code under change) stay workspace-relative.
That split *is* the seam.

### 2. Same filenames, because the engine chains itself by dispatch

GITHUB_TOKEN pushes fire no events (ADR-001), so stages chain with
`gh workflow run <file>.yml --ref <base>`. Run from a consumer, that dispatches
**that repo's own same-named caller** — so callers must keep the engine's
filenames, and nothing needs per-dispatch wiring. `ci.yml` is the deliberate
exception: it keeps the filename but is entirely the consumer's, because it must
run the consumer's gates.

### 3. `main` was hardcoded

`base_branch` (default `main`) now threads through every git operation: the plan
branch is cut from it, the freshness merge and diff baselines use it, `gh pr
create --base`, the branch-protection required-checks lookup, and the `--ref` of
every cross-stage dispatch. A repo that merges into `dev` sets it once per caller.

## The input surface (deliberately tiny)

`base_branch` and `policy_path`, plus `pr` (and `p1_count`/`reason` on a5) for the
dispatch-input stages, plus an optional `ENGINE_TOKEN` secret. **Everything else
that varies per repo is policy, not an input** — one dial, read through
`policy-get.mjs` from `AGENTS_POLICY_PATH`. That is what keeps the engine from
growing a per-repo flag every time a repo differs.

## The engine repo is public — because private could not work

The engine started private, with the self-checkout taking
`secrets.ENGINE_TOKEN || secrets.GITHUB_TOKEN` so consumers could supply a
read-only PAT. Provisioning proved that insufficient: GitHub allows a **private**
repo's reusable workflows to be used only by repos owned by the **same user or
organization**, and the first intended consumer (SafeGamer) lives in a different
org than this engine. No token fixes that — the restriction blocks `uses:`
resolution, not the checkout.

So the engine is **public**. Any owner can consume it, and no consumer secret is
needed at all. `ENGINE_TOKEN` is kept as an optional override for a private
fork/mirror, and the checkout keeps `persist-credentials: false` regardless — a
credential must never sit in `.git/config` in a job that also runs an LLM seat
with Read/Grep over the workspace.

Nothing in the repo is confidential: policy is modes/budgets/model IDs, and a
full-history secret scan was clean before publication. What *is* secret stays in
Actions secrets, which are per-repo and unaffected by visibility.

## Consequences

- Onboarding a repo is: callers + `policy.yml` + gate implementations + secrets +
  branch protection + labels (OVERLAY §5) — an afternoon, no engine edit.
- An engine change reaches a consumer only when it moves its pinned tag. Tags are
  the upgrade unit, so `v1` may only move for backward-compatible changes to the
  §2–§3 contracts; a break is a new major tag.
- The must-not-change contracts (discovery record, issue-body markers, label set,
  `gates.required[]`) are now *external API*, not internal detail.

## Deliberately deferred

- **`v1` is not tagged yet.** The conversion is verified by actionlint, the unit
  suites, and the engine's own runs (which exercise the `$ENGINE = .` path), but
  no consumer has smoke-tested a real cross-repo call. The first onboarding is
  what earns the tag — pinning `@v1` before that would promise a contract nothing
  has run.
- **Verification commands are still `npm`-shaped** in the worker prompt. A
  non-Node consumer needs them to come from policy (a `verify:` list) — that is
  the gate-contract work, not the seam.
- **`.claude/commands/*`** (the worker's internal specialist reviews) are prompts,
  not engine logic, and claude-code-action resolves them from the workspace: a
  consumer copies them in at onboarding (OVERLAY §3).
- **`src/`, `test/`** stay where they are: §4.3 allows keeping the toy target, and
  moving it to `examples/` would churn tsconfig/vitest/eslint/CI for no gain now
  that `examples/callers/` carries the reference-consumer material.
