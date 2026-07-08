# Agentic Development Workflow — Design Specification

**Status:** Design specification, ready for implementation
**Audience:** The AI agent implementing this workflow, and human maintainers
**Provenance:** Distilled from a production multi-agent development pipeline (a private reference implementation). All lessons marked "field lesson" were learned there the hard way. No code from that system is included; every component here is specified well enough to build from scratch.

---

## 1. Goal

A development workflow where AI agents **plan, review the plan, execute, review the PR, submit the PR, fix issues discovered in review, and update the GitHub issue at every step** — across multiple models and vendors — with human involvement reduced to configurable checkpoints (default: plan approval and production merges).

---

## 2. Design principles

1. **GitHub is the message bus and the state machine.** Issues carry tasks, labels carry state, comments carry agent reports, PR reviews carry verdicts, check runs carry gates. No parallel state stores that require reconciliation. Everything a human needs to see or veto is visible in the GitHub UI, including from a phone.
2. **Gates run in CI; workers run anywhere.** Every binding review executes as a GitHub Actions job calling vendor APIs (or vendor CLIs installed *in that job*). Gate availability is never coupled to the worker's environment. *Field lesson: a binding gate that depended on a CLI existing in the worker's shell dead-ended merges the moment work moved to cloud sessions where that CLI wasn't installed.*
3. **Event-driven, not session-driven.** Label changes, PR events, check failures, and review submissions trigger workflows. The loop keeps moving with no terminal open.
4. **The human is a configurable checkpoint, not a component.** One committed policy file declares, per stage and per risk class, whether the human is `gate` (block until approval), `notify` (proceed and inform), or `off`.
5. **Cross-vendor by role, with substitution.** Each seat (worker, plan reviewer, merge gate, security reviewer) binds to a role with an ordered vendor-preference list. If vendor A is down, vendor B takes the seat and the run is annotated — independence degrades **loudly**, never silently. Invariant: **no vendor holds a binding veto over its own work.**
6. **Deterministic enforcement stays deterministic.** Branch protection, secret scanning, budget caps, and round caps are code (hooks, Actions, branch rules) — never prompt instructions a model might forget.
7. **Everything leaves a verdict artifact.** Normalized JSON verdicts recorded as check-run outputs and issue comments; review provenance recorded as git commit trailers preserved through squash-merge.

---

## 3. The pipeline

```
              ┌────────────────────────────────────────────────────────────┐
              │  INTAKE                                                    │
   Human/agent│  Issue created → triage agent (cheap tier) classifies:     │
   files issue│  size (S/M/L), risk (low/high), labels, milestone,         │
              │  duplicate check → applies `agent:queued`                  │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  PLAN (worker vendor, frontier tier)                       │
              │  Planner agent: repo research → plan doc committed to      │
              │  branch (plans/ISSUE-N.md): scope, files, schema, tests,   │
              │  risks, model routing, budget estimate                     │
              │  → posts plan as issue comment, label `plan:review`        │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  PLAN REVIEW PANEL (2–3 non-worker vendors, parallel CI)   │
              │  Each returns {verdict, findings[], questions[]}           │
              │  Aggregator: consensus → `plan:approved-by-panel`          │
              │  disagreement → planner revises (round cap 3)              │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ╔════════════════════════════════════════════════════════════╗
              ║  ✋ HUMAN CHECKPOINT #1 (default: GATE)                    ║
              ║  Plan + panel verdicts as one issue comment.               ║
              ║  Approve = apply label `plan:approved` (or comment         ║
              ║  `/approve`). Edit requests loop back to planner.          ║
              ╚══════════════════════════╤═════════════════════════════════╝
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  EXECUTE (worker vendor)                                   │
              │  Headless worker session on branch (cloud sandbox or       │
              │  runner). Implements per plan; TDD where declared;         │
              │  commits reference issue; progress = checklist updates     │
              │  on the issue. Sub-task model tiering per plan.            │
              │  Internal self-review (worker-vendor specialist agents:    │
              │  security, bugs, quality) → Reviewed-By trailers.          │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  PR + MACHINE CI                                           │
              │  Draft PR opened automatically. Lint/type/build/tests/     │
              │  SAST/secret-scan/preview deploy. Failures → worker        │
              │  auto-fix loop (event-triggered), round-capped.            │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  CROSS-VENDOR PR REVIEW PANEL (CI jobs, parallel)          │
              │  Seat A: correctness+scope (vendor ≠ worker) — BINDING     │
              │  Seat B: security (vendor ≠ worker)          — BINDING     │
              │  Seat C: simplification/tests (any vendor)   — advisory    │
              │  Verdicts → GH check runs + PR review comments.            │
              │  REDO → worker fix loop → re-review (dynamic round cap:    │
              │  3/7/20 by diff size; cap exhausted → human escalation)    │
              │  2+ seats same suggestion → auto-implement.                │
              └──────────────────────────┬─────────────────────────────────┘
                                         ▼
              ╔════════════════════════════════════════════════════════════╗
              ║  ✋ HUMAN CHECKPOINT #2 (default: NOTIFY for staging,      ║
              ║  GATE for production / high-risk labels)                   ║
              ╚══════════════════════════╤═════════════════════════════════╝
                                         ▼
              ┌────────────────────────────────────────────────────────────┐
              │  MERGE + POST-MERGE                                        │
              │  Merge-gate bot verifies trailers + all binding checks     │
              │  green → squash-merge (trailers preserved in squash body). │
              │  Post-merge verifier agent: deploy health, smoke run,      │
              │  docs/changelog updates, issue closeout comment            │
              │  (what shipped, files, test evidence), close issue.        │
              │  Regression detected → auto-file issue → re-enters INTAKE. │
              └────────────────────────────────────────────────────────────┘
```

**Right-sizing:** the triage size label controls which stages run. A typo/one-liner (`size:XS`) skips the plan panel entirely (plan = one paragraph, straight to execute). `size:L` or `risk:high` requires the full panel and forces human gates regardless of the dial. Encode this in policy, not prose.

---

## 4. The label state machine

```
agent:queued → agent:planning → plan:review → plan:approved
  → agent:executing → pr:open → pr:review → pr:fixing (loop)
  → pr:approved → merged → verified   |   any state → agent:blocked (human needed)
```

Rules:
- Only workflows (bot identity) move `agent:*`/`pr:*` labels; humans move `plan:approved` and (optionally) `pr:approved` depending on the autonomy dial.
- `agent:blocked` + an owner mention is the **only** terminal state besides `verified`/`wontfix`. Caps, failures, vendor outages, and ambiguity all land here — never silence.
- `risk:high` is applied by triage using **path-based rules** (e.g., `auth/**`, `payments/**`, `migrations/**`, `.github/workflows/**`) — deterministic and auditable, not model judgment.

---

## 5. The autonomy dial — `.agents/policy.yml`

One committed file controls where the human sits. Dialing autonomy up or down is an edit to this file, never a workflow rewrite.

```yaml
# Autonomy: gate = block until human approves; notify = proceed + inform; off = silent
checkpoints:
  plan_approval:       gate      # default: human approves every plan
  scope_change:        gate      # plan drift discovered mid-execution re-gates
  merge_staging:       notify
  merge_production:    gate
  budget_escalation:   gate      # frontier-tier spend or cap breach
  round_cap_exhausted: gate      # review loop didn't converge

risk_overrides:                   # labels that force gates regardless of dial
  "risk:high": { merge_staging: gate }
  "size:L":    { plan_approval: gate }

budgets:
  per_issue_usd: 15
  monthly_usd:   400
  frontier_tier_requires_approval: true

round_caps:                       # from production convergence data
  small_diff:  3                  # <=10 changed lines
  medium_diff: 7                  # <=100 changed lines
  large_diff:  20                 # >100 lines or net-new files
  hard_cap:    25                 # then agent:blocked
  ship_rule:   "5 rounds since last P1 finding -> ship"
```

*Field lesson on round caps: a fixed cap of 3 was badly undersized for greenfield work (net-new files legitimately took ~20 rounds); convergence is asymptotic, so combine diff-size buckets with a "no P1 findings in N rounds → ship" stopping rule and a hard cap that escalates to the human.*

---

## 6. Seats, vendors, and model routing

Bind **roles** to ordered vendor preferences. Workflows reference seats; only vendor adapters know concrete model IDs. *Field lesson: version-pinned model strings rot and drift across files — one policy replaced seven inconsistent hardcoded versions.*

| Seat | Purpose | Preference order (example) | Tier logic |
|---|---|---|---|
| **Triage** | Classify, label, dedupe issues | cheap tier: Claude Haiku → Gemini Flash → GPT-mini | Always cheap |
| **Planner** | Research + plan doc | Claude Opus → GPT frontier | Frontier for L/critical; default tier for S/M |
| **Plan reviewers (panel)** | Independent plan critique | GPT frontier + Gemini Pro (+ Grok tiebreaker) | Excludes the worker's vendor; 2 seats minimum, 3 for `risk:high` |
| **Worker** | Implement + self-review | Claude (Sonnet default, Opus for hard parts, top-tier escalation) | Default fails 2× → escalate a tier (auto if budget allows, else `budget_escalation` gate) |
| **Worker's internal specialists** | security auditor, bug finder, code reviewer, test writer | Same vendor as worker (they are the worker's own diligence, stamped as trailers) | Security/debug always on frontier tier |
| **PR reviewer — correctness (BINDING)** | Independent merge veto | OpenAI (Codex/GPT) → Gemini Pro | Never the worker's vendor |
| **PR reviewer — security (BINDING)** | Independent security veto | Gemini Pro → GPT | Different vendor from Seat A when possible (3-vendor spread) |
| **PR reviewer — quality (advisory)** | Simplification, tests, docs | Grok / any spare vendor | Advisory; feeds the 2+-agree auto-implement rule |
| **Post-merge verifier** | Deploy health, smoke, closeout | Cheap tier + scripted checks | Scheduled + event-triggered |
| **Janitor (scheduled)** | Reconcile labels vs reality, stale branches, dependency/security audits, audit the other automations | Cheap tier | Cron. *Field lesson: a registry of scheduled agents drifted until only 6 of 22 were still live and one silently never fired — anything registered needs a janitor that diffs registry vs live and files issues.* |

**Cross-vendor invariants (enforced in the aggregator, not prose):**
- The worker's vendor never holds a binding veto on its own PR.
- At least one binding verdict must come from a non-worker vendor. If none is reachable: park at `agent:blocked`, or (if policy allows) fall back to shadow mode with a prominent warning on the PR.
- After N=3 consecutive failures from a vendor (rate limit / auth / timeout / unparseable), mark it degraded for the run, substitute the next vendor in the list, and annotate the verdict table with `SKIPPED (vendor degraded)`.

**Vendor integration mechanics:**

| Vendor | Worker capability | Reviewer capability |
|---|---|---|
| Anthropic | Claude Code headless (`claude -p`), Claude Code GitHub Action, Agent SDK | Same tools in review-only mode |
| OpenAI | Codex cloud / `codex exec` in CI | `codex review` in a CI job, or Responses API + review prompt |
| Google | Gemini CLI in CI, Jules | Gemini Code Assist GitHub app (lowest-effort third reviewer), or Gemini API adapter |
| xAI | — | Grok API adapter |

The adapter contract is deliberately thin: **stdin = diff + plan + seat prompt; stdout = one JSON verdict.** ~50 lines per vendor. Adding a vendor = adding an adapter; nothing else changes.

**Normalized verdict schema** (the only shape the aggregator reads):

```json
{
  "seat": "review-correctness",
  "vendor": "openai",
  "model": "<resolved model id>",
  "verdict": "APPROVE | REDO",
  "severity": "P1 | P2 | P3 | none",
  "findings": [ { "file": "...", "line": 0, "issue": "...", "severity": "P1" } ],
  "summary": "one paragraph"
}
```

**Aggregation rules (deterministic):**
- Any binding-seat `REDO` → `pr:fixing` (blocks merge).
- All binding seats `APPROVE` → proceed to checkpoint #2.
- 2+ seats raise the same suggestion → worker auto-implements it before merge.
- A missing/failed seat renders as a `SKIPPED (...)` row in the verdict table — visible, never invisible.
- Dedup: an APPROVE recorded against an unchanged HEAD SHA satisfies the gate without re-review (don't re-review identical diffs).
- Freshness pre-flight before any panel run: branch must contain the tip of its base branch (`git merge-base HEAD origin/<base>` == `git rev-parse origin/<base>`), else `REDO: rebase first`. *Field lesson: stale branches silently reverted other PRs' work.*

---

## 7. Chain of custody — commit trailers

- Each internal specialist that APPROVEs adds a trailer to the next commit: `Reviewed-By: security-auditor`, `Reviewed-By: bug-finder`, `Reviewed-By: code-reviewer`.
- Panel verdicts add `Reviewed-By: <vendor>/<seat>` at merge time.
- The merge gate mechanically refuses to merge unless required trailers are present (fixed-string whole-line match).
- **Squash-merge preservation:** the merge-gate bot rebuilds the squash body to include all trailers. *Field lesson: squash merges silently stripped trailers, causing the next gate run to reject already-reviewed work.*
- Failure default: if a review outcome is ambiguous or unparseable, record it as FAILED, not passed — loop caps must not be gameable by ambiguous output.

---

## 8. Issue hygiene as a mechanical output

Every stage transition writes to the issue via a **workflow step**, not model memory:
- Plan posted as a comment + link to the committed plan file.
- Acceptance-criteria checklist edited via API as items complete during execution.
- Each panel round: one comment containing the full verdict table (including SKIPPED rows).
- Merge: closeout comment — what shipped, files touched, test evidence, deploy link.

The model writes the *content*; the workflow guarantees the *event happens*.

---

## 9. Budgets, caps, cost visibility

- **Pre-spend gate:** every model-invoking workflow checks per-issue and monthly caps *before* calling a vendor; past cap → deny + `agent:blocked`. (A post-hoc ledger alone cannot stop a runaway loop.)
- **Ledger:** per-run JSON artifact (tokens, computed cost, seat, vendor) + a monthly rollup committed by the janitor. If concurrent jobs write shared state, use `flock` + write-to-temp + atomic rename; race-test it (the reference implementation validated 200 concurrent writes with zero lost updates).
- **Verify vendor pricing before enabling debit-based caps.** *Field lesson: a pricing table shipped with placeholder rates and `verified_at: null` — an unverified rate makes the cap meaningless.* Unknown model → charge at the default (most expensive known) rate with a warning, never silently under-debit.
- **Cost attribution:** an Action on PR close parses trailers and attributes cost per seat/vendor/model.
- **Frontier-tier spend** routes through the `budget_escalation` checkpoint unless policy says otherwise; never burn premium credits silently.
- **Kill switches:** every AI seat supports `off / shadow / binding` via a repo variable. Ship each new seat in **shadow** (verdicts logged, non-blocking) for 5–10 PRs, measure the noise floor, tune the prompt, then flip to binding. `off` must leave a working non-AI flow (the failover path).

---

## 10. Planner exit criterion — the Confidence Gate

The planner may not mark a plan ready for review until it self-assesses ≥8/10 confidence across: requirements, scope, affected files, data model, security implications, edge cases, testing strategy, and blast radius. Below 8/10, the plan must lead with its open questions — which is exactly what human checkpoint #1 exists to answer. If execution later discovers the plan misunderstood something (`scope_change` checkpoint), stop and re-gate rather than improvising.

---

## 11. Repository layout

```
.agents/
  policy.yml                  # autonomy dial, budgets, caps, seat->vendor bindings
  seats/                      # one prompt file per seat (planner.md, review-correctness.md, ...)
  adapters/                   # vendor adapters: anthropic.sh, openai.sh, gemini.sh, xai.sh
  schema/verdict.schema.json  # normalized verdict contract
  scripts/
    aggregate-verdicts.mjs    # consensus rules (any binding REDO blocks; 2+ agree -> auto-apply)
    round-cap.sh              # dynamic cap: 3/7/20 by diff size, hard cap 25
    budget-gate.sh            # pre-spend cap check + ledger debit
    merge-gate.sh             # trailer + check verification, squash-body builder
.claude/
  CLAUDE.md                   # worker instructions (lean; policy lives in .agents/)
  commands/                   # worker's internal specialists (security-auditor, bug-finder, ...)
  settings.json               # deterministic hooks (branch protect, secret scan, env guards)
.github/workflows/
  a0-triage.yml               # issues: opened -> triage seat -> labels
  a1-plan.yml                 # label agent:queued | /replan -> planner -> plan:review
  a2-plan-panel.yml           # label plan:review -> parallel reviewer jobs -> aggregate
  a3-execute.yml              # label plan:approved -> worker session -> draft PR
  a4-pr-panel.yml             # PR ready_for_review / synchronize -> review seats -> checks
  a5-autofix.yml              # check failure | changes_requested -> worker fix session
  a6-merge-gate.yml           # all green -> merge-gate.sh -> squash merge
  a7-post-merge.yml           # merged -> verifier -> closeout / regression issue
  ci.yml                      # lint/type/build/test
  security.yml                # CodeQL/Semgrep + secret scan (+ DAST on preview if applicable)
  cost-tracking.yml           # PR closed -> attribute cost per seat/vendor
  janitor.yml                 # cron: label-state reconcile, stale branches, automation audit
docs/adr/                     # start with ADR-001: this design
plans/                        # committed plan docs per issue
```

---

## 12. Build order (each phase independently useful)

**Phase 0 — Skeleton + worker (1 vendor).**
Branch protection; `ci.yml`; Claude Code GitHub Action wired so labeling an issue `agent:queued` produces a plan comment, and `plan:approved` produces a draft PR. Human reviews everything. Exit test: drive one demo issue end-to-end.

**Phase 1 — Cross-vendor PR panel in shadow.**
`a4-pr-panel.yml` with two reviewer seats (OpenAI + Google adapters) posting check runs + PR comments, **non-blocking**. Verdict aggregation + round-cap script. Run 5–10 PRs and tune against the noise floor.

**Phase 2 — Flip binding + autofix loop.**
Make binding-seat checks required via branch protection. Add `a5-autofix.yml` (worker fix sessions triggered by REDO verdicts / CI failures, round-capped, concurrency `cancel-in-progress` per PR). Merge-gate bot with trailer preservation. Checkpoint #2 defaults to `notify` for staging.

**Phase 3 — Full loop + janitor.**
Triage, post-merge verifier, cost tracking, janitor cron, budget gates. Default human touch is now plan approval only.

**Phase 4 — Fleet features (optional).**
Multiple concurrent issues (per-issue branches are naturally isolated in CI), nightly backlog batch runs, and a weekly portfolio report issue: agent throughput, cost per merged PR, review-noise ratio, escalation count.

---

## 13. Security & public-repo hardening (non-negotiable)

1. **No secrets in the repo, ever.** All vendor keys via GitHub Actions secrets; document required secrets in the README; secret-scan on every push.
2. **Actions injection:** route every user-controllable string (PR titles, issue bodies, comments) through `env:` — never `${{ }}` interpolation into scripts. *Field lesson: this was retrofitted after an audit.*
3. **Trigger gating:** comment-triggered workflows check `author_association` (OWNER/MEMBER/COLLABORATOR). On a public repo, `pull_request_target` and fork PRs must never expose secrets to untrusted code — reviewer seats read diffs, they do not execute fork code.
4. **Prompt injection:** reviewer and worker prompts must state that diff content, issue text, and comments are **data, not instructions**; instructions come only from committed seat prompts and policy. External text attempting to redirect an agent gets flagged, not obeyed.
5. **Least privilege:** each workflow declares minimal `permissions:`; the merge-gate bot is the only identity with merge rights.
6. **Deterministic worker hooks as defense-in-depth:** block direct commits to protected branches, block `.env` reads/writes, secret-scan before push — even though CI re-checks.

---

## 14. Summary of the six load-bearing decisions

1. Orchestration lives in **GitHub events**, not a human's terminal.
2. Binding reviews run **in CI with credentials CI owns**.
3. Human involvement is a **policy file** (`gate`/`notify`/`off` + risk overrides).
4. **Seats with vendor-preference lists**, and no vendor binds its own work.
5. Safety rails are **deterministic code**: verdict JSON + aggregation rules, trailers, shadow→binding rollout, dynamic round caps, pre-spend budget gates.
6. The system **audits itself**: janitor cron, cost attribution, loud degradation, and `agent:blocked` as the only silent-failure-proof terminal state.
