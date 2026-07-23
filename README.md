# Agentic Development Workflow

A fully agentic, multi-model development pipeline where AI agents plan, review
plans, execute, review PRs, fix findings, and keep the GitHub issue updated at
every step — with the human reduced to configurable checkpoints. The complete
specification lives in [docs/agentic-workflow-design.md](docs/agentic-workflow-design.md);
decisions and deviations are recorded in [docs/adr/](docs/adr/).

The small TypeScript library in `src/` is the **demo target** — the codebase
the agents plan against and modify. The pipeline itself lives in `.agents/`,
`.claude/`, and `.github/workflows/`.

**Phase status:** Phase 2 **built dormant** on top of the Phase 1 shadow panel.
Phase 0 was verified live end-to-end on issue #1 (2026-07-08); the panel posts an
advisory verdict on every agent PR (keyless via a deterministic stub). The Phase 2
autofix loop and merge gate now exist but are **inert behind
`enforcement.mode: shadow`** — nothing auto-fixes or auto-merges. Flipping to
binding is a config change plus vendor keys and calibration; see
[ADR-003](docs/adr/ADR-003-phase-2-binding-ready-dormant.md) for the flip
checklist, and [§ Roadmap](#roadmap).

## How work flows (Phase 0–1)

1. A collaborator labels an issue **`agent:queued`**.
2. `a1-plan.yml` runs the **planner seat** (Claude, model from
   `.agents/policy.yml`): it researches the repo, writes
   `plans/issue-<N>.md`, commits it to branch `agent/issue-<N>`, posts the
   plan as an issue comment, and applies **`plan:review`**.
3. **Human checkpoint #1**: you read the plan on the issue.
   - Approve → apply label **`plan:approved`**.
   - Revise → comment `/replan` followed by guidance (collaborators only).
4. `a3-execute.yml` runs the **worker seat** on `agent/issue-<N>`: implements
   the plan, runs lint/typecheck/tests, then the workflow commits, pushes,
   opens a **draft PR** referencing the issue, dispatches CI, and applies
   **`pr:open`**.
5. `a4-pr-panel.yml` (dispatched by a3) runs the **cross-vendor review panel**
   in **shadow**: reviewer seats from other vendors post an **advisory** verdict
   table on the PR — non-blocking, no labels move. With no vendor key it runs
   via a deterministic **stub**; a real `OPENAI_API_KEY`/`GEMINI_API_KEY` turns
   it into a genuine review with no code change. The comment also carries a
   machine-readable **`<!-- panel-result -->`** block — the decision, P1 count,
   the reviewed head SHA, and the exact `Reviewed-By: <vendor>/<seat>` trailers
   the binding seats approved. That block is how a panel approval reaches the
   merge gate once flipped (panel approvals are merge-time additions, not commit
   trailers — design §7).
6. `a6-merge-gate.yml` (Phase 2, **report-only in shadow**) is dispatched
   automatically by a4 on a panel **APPROVE** (the stub seats approve in shadow),
   so **every PR** gets a `WOULD MERGE / WOULD BLOCK` comment showing the
   trailer/check status the gate will require once flipped (including the
   `Required checks source:` line and, for a draft PR, a note that binding mode
   would mark it ready first). You review and **merge the PR manually** — the
   binding panel, the round-capped autofix loop (`a5-autofix.yml`), and the real
   merge gate stay dormant until `enforcement.mode` flips to `binding`. **Once
   binding:** that same APPROVE→a6 dispatch performs the merge — the gate reads
   the `<!-- panel-result -->` block (honored only when its head SHA matches the
   PR's current head), verifies the required trailers and CI checks, then
   `gh pr ready`s the draft and squash-merges under the merge-bot identity,
   preserving every trailer. A **REDO** hands the PR to the autofix loop instead
   (that dispatch stays binding-gated).

Every failure, ambiguity, or exhausted cap lands on **`agent:blocked`** with a
mention to the owner — never silence.

## The label state machine

```
agent:queued → agent:planning → plan:review → plan:approved
  → agent:executing → pr:open → pr:review → pr:fixing (loop)
  → pr:approved → merged → verified   |   any state → agent:blocked (human needed)
```

| Label | Applied by | Meaning |
|---|---|---|
| `agent:found` | discovery router | discovered work filed as a tracked issue; dispatcher drains oldest-first |
| `resolved:inline` | discovery router | discovery fixed inline in its parent PR (Closed by that PR) |
| `agent:queued` | human / triage / dispatcher | start the pipeline on this issue |
| `agent:held` | dispatcher | ready but held: overlaps an in-flight parent PR, or a cascade-depth hold |
| `agent:planning` | workflow | planner session in progress |
| `plan:review` | workflow | plan posted, awaiting approval |
| `plan:approved` | **human only** | checkpoint #1 passed; triggers execution |
| `agent:executing` | workflow | worker session in progress |
| `pr:open` | workflow | draft PR exists |
| `pr:review` / `pr:fixing` / `pr:approved` | workflow (Phase 1–2) | review panel loop |
| `verified` | workflow (Phase 3) | merged + post-merge verification passed (terminal) |
| `agent:blocked` | workflow | human needed: failed gate, cap, or ambiguity |
| `wontfix` | human | closed without action (terminal) |
| `size:*`, `risk:*` | human (later: triage) | right-sizing + gate overrides (see policy) |

Rules: only workflows move `agent:*`/`pr:*` labels; humans move
`plan:approved` (and `pr:approved` once the dial allows). `agent:blocked` and
`verified`/`wontfix` are the only terminal states.

## The autonomy dial

[`.agents/policy.yml`](.agents/policy.yml) is the single source of truth for
checkpoints (`gate` / `notify` / `off`), budgets, round caps, and seat→
vendor/model bindings. Changing your involvement is an edit to that file,
never a workflow rewrite. Current defaults: **plan approval and production
merges are gated**; everything else notifies.

## Required secrets

| Secret | Needed from | Used by |
|---|---|---|
| `ANTHROPIC_API_KEY` | **Phase 0 (now)** | planner + worker seats (`a1-plan.yml`, `a3-execute.yml`) |
| `OPENAI_API_KEY` | Phase 1 (optional in shadow) | correctness review seat |
| `GEMINI_API_KEY` | Phase 1 (optional in shadow) | security review seat |
| `XAI_API_KEY` | optional | advisory quality seat |
| `MERGE_BOT_TOKEN` | Phase 2 **flip** only | merge-gate identity (`a6`) — the only identity with merge rights (§13.5); unset in shadow |

Set them under **Settings → Secrets and variables → Actions**. No secret is
ever committed; gitleaks scans every push (`ci.yml`). In Phase 1 the PR panel
runs in **shadow** and needs **no vendor key**: absent a key, each seat falls
back to a deterministic stub. Add a real key (and set `PANEL_STUB: "0"` in
`a4-pr-panel.yml`) to turn that seat into a genuine review — no code change.

## One-time setup

1. Add the `ANTHROPIC_API_KEY` secret (above).
2. Enable **Settings → Actions → General → Workflow permissions → "Allow
   GitHub Actions to create and approve pull requests."** `a3-execute` opens
   the draft PR with the workflow token; without this, `gh pr create` fails
   with "GitHub Actions is not permitted to create or approve pull requests"
   and the run escalates `agent:blocked`.
3. Run the **setup-labels** workflow (Actions tab → setup-labels → Run
   workflow) to sync the label set from `.github/labels.json`.
4. Configure branch protection on `main` (Settings → Branches): require the
   three `ci.yml` checks by their **job** names — `checks`, `workflow-lint`,
   and `secret-scan` (branch protection matches the job name; keep these in sync
   with `a6`'s `REQUIRED_CHECKS` env). They attach to the branch SHA via the
   dispatched run — see [ADR-001](docs/adr/ADR-001-agentic-workflow.md) §11.
   Disallow direct pushes. Do this **before** merging agent PRs.
5. Open an issue describing a small change and label it `agent:queued`.

> **gitleaks license note.** `ci.yml`'s `secret-scan` job uses
> `gitleaks/gitleaks-action@v2`, which requires a `GITLEAKS_LICENSE` secret when
> the repository owner is a GitHub **organization** (it is free for personal
> accounts). Without it the `secret-scan` job fails — and if you made
> `secret-scan` a required check (step 4), that failure blocks every PR. Add the
> license secret before requiring the check on org-owned repos.

## Repository layout

```
.agents/            policy.yml (autonomy dial) · OVERLAY.md (consumer contract) ·
                    seats/ (prompts) · adapters/ (vendor stdin→JSON contract) ·
                    schema/ (verdict + discovery) · scripts/ (aggregation, caps,
                    gates, dispatch, discovery routing, merge queue, cost ledger,
                    janitor — deterministic)
.claude/            worker session config: CLAUDE.md, internal specialist
                    commands, defense-in-depth hooks
.github/workflows/  a0-dispatch · a1-plan · a3-execute · a4-pr-panel ·
                    a5-autofix · a6-merge-gate · a7-merge-queue · janitor ·
                    ci · setup-labels
                    (a5/a6 dormant until enforcement.mode=binding;
                     a0-dispatch report-only until concurrency.mode=binding;
                     a7-merge-queue report-only until merge_queue.mode=binding;
                     janitor report-only until janitor.mode=binding)
examples/callers/   thin caller workflows a consumer repo drops in (reusability
                    seam §4.3; see .agents/OVERLAY.md + ADR-009)
plans/              committed plan docs per issue
docs/               design spec + ADRs
src/, test/         the TypeScript demo target (eslint · tsc --strict · vitest)
```

Verification commands: `npm run lint` · `npm run typecheck` · `npm test`
(app) · `npm run test:agents` (pipeline scripts).

## Security posture (design §13)

- No secrets in the repo; gitleaks on every push.
- User-controllable strings (issue titles/bodies/comments) reach shell only
  via `env:` — never `${{ }}` interpolation into scripts.
- Comment triggers are `author_association`-gated; label triggers are
  inherently collaborator-only (labeling requires triage permission).
- Workflows declare minimal `permissions:`; fork PRs never see secrets
  (reviews read diffs, they don't execute fork code).
- Seat prompts treat diffs/issues/comments as **data, not instructions**.
- Worker sessions run deterministic hooks (`.claude/hooks/`) blocking direct
  pushes to `main` and `.env` access — defense-in-depth under CI's re-checks.

## Roadmap

| Phase | Contents | Status |
|---|---|---|
| 0 | Skeleton, planner + worker (Anthropic), CI, labels, human reviews everything | done ✓ |
| 1 | Cross-vendor PR panel (OpenAI + Gemini) in **shadow**, aggregation + round caps live | done ✓ (runs stubbed; add `OPENAI_API_KEY`/`GEMINI_API_KEY` for real reviews) |
| 2 | Binding review seats, autofix loop, merge-gate bot with trailer preservation | **built dormant** — all plumbing exists behind `enforcement.mode: shadow`; flip is config + keys + calibration ([ADR-003](docs/adr/ADR-003-phase-2-binding-ready-dormant.md)) |
| 3 | Triage, post-merge verifier, cost ledger + verified pricing, janitor cron | in progress — **cost ledger** ([ADR-007](docs/adr/ADR-007-cost-ledger.md)) and the **janitor** ([ADR-008](docs/adr/ADR-008-janitor.md)) built, report-only behind their policy flags (`budgets.ledger_mode` / `janitor.mode`); post-merge verifier + triage remain |
| 4 | Fleet features: concurrent issues, nightly batches, portfolio report | in progress — **dispatcher** + **domain gate contract** ([ADR-004](docs/adr/ADR-004-dispatcher-and-gate-contract.md)), the **discovery router** ([ADR-005](docs/adr/ADR-005-discovery-router.md)), and the **merge queue** ([ADR-006](docs/adr/ADR-006-merge-queue.md)) built; the **reusability seam** ([ADR-009](docs/adr/ADR-009-reusability-seam.md)): every workflow is `workflow_call`-able with an engine self-checkout, `base_branch`/`policy_path` inputs and drop-in `examples/callers/` — awaiting the first consumer smoke test before `v1` is tagged; all report-only / shadow |

The **discovery router** (`route-discoveries.mjs` + `file-discoveries.sh`, wired
into `a3-execute.yml`) turns each problem the worker notices mid-run into a
**tracked issue**, deterministically: small/in-scope/safe fixes land in the parent
PR, everything else becomes its own `agent:found` issue the dispatcher runs later.
The worker only *describes* a discovery — a script, not a prompt, decides where the
fix lands, so scope never creeps. Ships in `discoveries.mode: shadow` (files issues
+ a rollup comment, applies zero inline fixes); flip to `binding` after calibration.
See [ADR-005](docs/adr/ADR-005-discovery-router.md).

The **domain gate contract** (`.agents/policy.yml` → `gates.required[]`, resolved
by `gate-check.mjs`) is the reusability seam: the generic engine reads a declared
list of CI check names and verifies each is green on the head SHA — it never
learns what a gate *does*. A consumer repo supplies the gate *implementations*
(`playwright-smoke`, `supabase-safety`, `lighthouse`, …) and lists them in policy;
no engine-core change. The **dispatcher** (`dispatch.mjs`, scheduled by
`a0-dispatch.yml`) is the consumer that runs the queued backlog in parallel under
`concurrency.max_parallel`, holding follow-ups whose files overlap an in-flight
parent PR and draining held backlog oldest-first. Both ship report-only; see
[ADR-004](docs/adr/ADR-004-dispatcher-and-gate-contract.md).

The **merge queue** (`merge-queue.mjs`, scheduled by `a7-merge-queue.yml`) makes
that parallel work *safe to land*: it serializes concurrent green PRs so N
branches never merge against a stale base and clobber each other. Each tick it
orders the queue and decides one action for the front PR — rebase if behind,
re-verify `gates.required[]` on the rebased head, hand to the merge gate when
green (so trailer-preserving squash is never regressed), or requeue on conflict
(never force). Report-only until `merge_queue.mode=binding`; see
[ADR-006](docs/adr/ADR-006-merge-queue.md).

Every new AI seat ships in **shadow** mode and flips to **binding** only after
5–10 PRs of human-reviewed verdicts (design §9).
