# ADR-001: Adopt the agentic development workflow (Phase 0)

**Status:** Accepted
**Date:** 2026-07-08
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) is the single source of truth for this build. This ADR records the Phase 0 implementation decisions, the confidence-gate answers that shaped them, and every deviation from the spec.

## Decision

Implement the design spec's Phase 0 on this repository: GitHub is the message
bus and state machine; the planner and worker seats run as GitHub Actions jobs
using the Claude Code GitHub Action; all label transitions, comments, commits,
PR creation, caps, and gates are deterministic workflow steps or scripts —
never prompt instructions.

## Confidence-gate answers (owner, 2026-07-08)

1. **Target stack:** none existed (empty repo). A minimal TypeScript/Node 22
   library (`src/`, vitest, eslint, strict tsc) was scaffolded as the demo
   target so agents have something real to plan against. CI matches it.
2. **Vendor credentials:** `ANTHROPIC_API_KEY` only for now. OpenAI/Gemini/xAI
   keys arrive with Phase 1; their seats are declared in `policy.yml` with
   `mode: "off"` until then.
3. **Branch model:** single `main`, no staging branch, no preview deploys.
   `merge_staging` remains in policy for future use.
4. **Budgets/checkpoints:** design-doc defaults ($15/issue, $400/month,
   frontier requires approval; `plan_approval` and `merge_production` gated).
5. **Visibility:** private today, may become public — §13 hardening applied
   in full from day one.

## Phase 0 deviations and notable choices

1. **`GITHUB_TOKEN` event chaining.** Pushes, PRs, and labels created with the
   workflow token do not trigger other workflows (GitHub anti-recursion rule).
   Consequences and mitigations:
   - `a3-execute` explicitly dispatches `ci.yml` via `workflow_dispatch`
     (the documented exception) so agent branches still get CI.
   - The human-applied labels (`agent:queued`, `plan:approved`) trigger
     normally — the Phase 0 loop needs no bot-applied trigger labels.
   - **Phase 2 requires a real bot identity** (GitHub App preferred, or a
     fine-grained PAT) for the merge gate and for event chaining in the
     autofix loop. Decision deferred to Phase 2 by design.
2. **Label triggers are not `author_association`-gated.** Applying labels
   already requires triage permission on the repo, so GitHub's permission
   model provides the gate. Comment triggers (`/replan`) are explicitly
   `author_association`-gated per §13.3.
3. **Policy parsing.** `policy.yml` stays the single source of truth (spec §5)
   and is read exclusively through `.agents/scripts/policy-get.mjs` (using the
   `yaml` package). No model ID appears anywhere else — this is the anti-drift
   measure the spec's field lesson demands.
4. **Planner branch is force-pushed on replan.** `agent/issue-<N>` before
   approval contains only the plan; `/replan` regenerates it. After execution
   starts, the branch is never force-pushed.
5. **Budget gate ships vacuous.** Per spec §9, an unverified pricing table
   must not pretend to debit. `budget-gate.sh` verifies caps are readable and
   enforces them **only when a ledger exists**; until Phase 3 it prints a loud
   NOTICE that spend is not yet controlled, rather than a fake PASS.
6. **Merge gate ships disabled.** `merge-gate.sh` exits non-zero by design so
   nothing can accidentally merge; merging is manual until Phase 2.
7. **No `Reviewed-By` trailers yet.** The internal specialist commands exist
   (`.claude/commands/`), but trailers are only stamped once specialists run
   as enforced steps (Phase 2, alongside the merge gate that checks them).
   Stamping unearned trailers would corrupt the chain of custody.
8. **Review seats pre-staged.** Seat prompts for correctness/security/quality
   review, triage, and post-merge verification are committed now (so Phase 1
   is a workflow + key change, not a prompt-writing exercise) but bound to
   `mode: "off"` in policy. Per spec §9 they will ship in `shadow` first.
9. **Verdict aggregation is implemented and tested now** (`aggregate-verdicts.mjs`
   + `node:test` suite) even though no panel runs until Phase 1 — it encodes
   the cross-vendor invariants (worker vendor never binds its own work;
   FAILED never counts as passed; SKIPPED rows always visible) that later
   phases must not re-litigate.
10. **First push creates `main`.** The repo was empty; with the owner's
    approval the Phase 0 history was pushed to `main` (default branch) so
    label-triggered workflows can fire, with development continuing on
    `claude/agentic-workflow-setup-bi4fgo`.
11. **CI on agent PRs shows via dispatched runs, not `pull_request` checks,**
    until the Phase 2 bot identity exists. Branch protection should therefore
    require the `ci.yml` jobs by name; the dispatched run's check-runs attach
    to the same SHA. Verified live on issue #1: the bot-opened `pull_request`
    run is gated to `action_required` and runs nothing, while the dispatched
    `workflow_dispatch` run's three check-runs (`checks`, `secret-scan`,
    `workflow-lint`) attach to the head SHA and pass — so `gh pr checks` and
    the legacy combined-status can read empty/pending even though the required
    check-runs are green.
12. **`setup-labels` needed `contents: read`.** A workflow `permissions:` block
    is exhaustive — any scope omitted defaults to `none`. `setup-labels.yml`
    granted only `issues: write`, so `actions/checkout` could not fetch (GitHub
    masks the 403 as `remote: Repository not found`) and the label sync was
    skipped. Fixed in PR #2 by adding `contents: read`. Lesson: every workflow
    that checks out the repo must grant `contents: read` explicitly.
13. **GitHub Actions must be allowed to create PRs.** `a3-execute` opens the
    draft PR with the `GITHUB_TOKEN`, which requires the repo setting **"Allow
    GitHub Actions to create and approve pull requests"**
    (`can_approve_pull_request_reviews=true`), off by default. Without it
    `gh pr create` fails with "GitHub Actions is not permitted to create or
    approve pull requests" and the run escalates `agent:blocked`. Added as a
    one-time setup step; a Phase 2 GitHub App would supersede it.
14. **`ci.yml` needs `pull-requests: read` for gitleaks.** On `pull_request`
    events `gitleaks-action` lists the PR's commits via the API; with only
    `contents: read` that call 403s ("Resource not accessible by integration")
    and `secret-scan` fails on every PR — while `push`/`workflow_dispatch` runs
    scan the git range and are unaffected, which hid it. Granting
    `pull-requests: read` fixes it.

## Consequences

- **Verified live end-to-end on 2026-07-08:** issue #1 was driven
  queued → plan → `plan:approved` → worker → workflow-opened draft PR → CI
  green → merged (PR #3), exercising both AI seats and the deterministic tail.
- Labeling an issue `agent:queued` produces a reviewed plan; `plan:approved`
  produces a draft PR — with zero terminal sessions.
- The human gate surface is exactly two labels in Phase 0.
- Everything that later phases automate (panels, autofix, merge gate,
  ledger) already has its deterministic contract committed: verdict schema,
  aggregation rules, round caps, budget gate interface, adapter contract.
