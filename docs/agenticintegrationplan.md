# Agentic Workflow — Remaining Work & Repo Change List

**Goal:** a fully autonomous loop where AI seats plan → discover → implement → smoke-test →
review (multi-vendor) → merge → verify, unattended except a few configured human checkpoints,
running the same way a 100-developer team uses GitHub. Reusable across all 11 repos; SafeGamer
is the first and most demanding consumer.

**Companion doc:** `discovery-router-spec.md` (the discover-and-file step — already specced).
This document covers *everything else* + the concrete changes to land in
`agentic-development-workflow`.

---

## 0. Where we are

| Layer | Status |
|---|---|
| Planner + worker seats, label state machine, CI, labels | ✅ built (Phase 0) |
| Cross-vendor review panel + consensus + round caps | ✅ built, **shadow** (Phase 1) |
| Binding review, autofix loop, merge-gate w/ trailer preservation | ✅ built **dormant** (Phase 2) |
| **Discovery router** (find bugs mid-run → tracked issues) | 📝 specced, not built |
| **Dispatcher** (run many issues in parallel) | ❌ not built (this doc) |
| **Merge queue** (serialize concurrent green PRs) | ❌ not built (this doc) |
| **Domain gate contract** (Playwright / Supabase / RLS as CI gates) | ❌ not built (this doc) |
| Phase 3: cost ledger, post-merge verifier, janitor | ❌ not built |
| SafeGamer overlay (worktrees + beads + domain gates) | ❌ not built |

The engine is ~75% of the architecture. What's left is **the consumer side of the loop**
(something that runs all the queued work in parallel and merges it safely) and **pointing it at
a real app** (SafeGamer's stack as pluggable CI gates).

---

## 1. What's left to make it seamless

Seven components. Each is additive; none rewrites the engine core.

### 1.1 Dispatcher — the missing consumer
Today one issue = one chain, human-labelled. The router *produces* `agent:queued` issues
(parents + follow-ups) but nothing runs them in parallel.

- **Scheduler workflow** (`a0-dispatch.yml`, cron + `workflow_dispatch`): finds `agent:queued`
  issues, starts their chains up to a **concurrency cap** from `policy.yml`.
- **Concurrency guard:** a `claim` step (assign + `agent:executing`) so two dispatch runs never
  grab the same issue; GitHub Actions `concurrency:` groups as the backstop.
- **Drain rule for held issues** (`auto_queue` overflow / cascade-depth holds): promote the
  oldest `agent:found` issue to `agent:queued` as a slot frees.
- **Overlap-aware ordering** (the safety rule): a follow-up whose target files intersect the
  parent PR's diff → **hold until the parent merges**; no overlap → run in parallel now. The
  file sets are already known (`discovery-plan.json` + `git diff --name-only`), so this is a
  deterministic check, not a guess.

### 1.2 Merge queue — makes parallel safe
The engine has a merge *gate* (per-PR) but no *queue* across concurrent green PRs. Without one,
N branches merge blindly and silently clobber each other (SafeGamer's ADR-#62 pain, exactly).

- Use **GitHub's native merge queue** if available on the plan; else a serializing
  `a7-merge-queue.yml`.
- Rule per PR at the front of the queue: rebase onto latest base → re-run required gates on the
  rebased head → merge only if still green → **re-queue (never force) on conflict**.
- **Post-merge integration smoke** on the base branch catches *semantic* conflicts (two PRs
  each green that break together).

### 1.3 Domain gate contract — the reusability seam
Generalize the engine's hardcoded `npm test` into a **declared, per-repo gate list** the
merge-gate already knows how to honor ("required binding checks green on head SHA").

```yaml
# policy.yml (per repo)
gates:
  required: [lint, typecheck, unit, playwright-smoke, supabase-safety]
```

Each gate is a CI job publishing a check of that name. **Engine reads the list; it never learns
what a database is.** SafeGamer supplies the gate *implementations*; repo #7 supplies its own
(e.g. `lighthouse`, `link-check`). This one seam is what makes the engine a platform, not a
SafeGamer tool. See §2.

### 1.4 Phase-3 infrastructure
- **Cost ledger** — real per-issue/monthly debit (today `budget-gate.sh` is vacuous). Required
  before unattended spend is trustworthy.
- **Post-merge verifier seat** — deploy-health check against the staging URL after merge, plus
  closeout (SafeGamer: dev.safegamer.ai + Rule-#11 after-screenshots via dev-browser).
- **Janitor cron** — reconcile stuck labels, drain stranded held issues, prune orphaned
  worktrees/beads, audit automations. The backstop that keeps an unattended fleet from drifting.

### 1.5 Independent reviewer in CI (retire the CLI dependency)
SafeGamer's Codex reviewer **dies in web/cloud sessions** (no CLI) — its single biggest field
failure. The engine already solved this: review seats call **vendor APIs inside CI**, never a
worker-shell CLI. Adopting the engine's panel *replaces* the Codex-CLI path with an
API-based cross-vendor panel that runs anywhere. **Migration note:** when SafeGamer moves onto
the engine, retire `codex-review-prompt.sh`/`vote-for-pr`'s CLI path in favor of the panel.

### 1.6 Escalation inbox
`agent:blocked` + `@owner` is already the mechanism; formalize it:
- **One saved view** (label filter / project column) = the human queue.
- **Defined trigger set:** destructive DDL, security-P1, 3-round review failure, ambiguous
  requirements, budget cap hit, cascade-depth hold needing sign-off. All land in the inbox;
  nothing fails silently.

### 1.7 Observability / fleet view
A scheduled **digest workflow** (or small dashboard) posting: issues in flight / blocked,
per-repo throughput, cost burned vs budget. SafeGamer can surface it at `/admin/workflows`.
Optional, but you'll want it once >3 issues run at once.

---

## 2. SafeGamer domain gates (the reference gate-contract implementation)

These live **in SafeGamer's repo/overlay**, not the engine. They're the first instance of the
§1.3 contract.

| Gate (check name) | What it does | Built from |
|---|---|---|
| `lint` | `oxlint` changed-files (or `--all`) | existing `scripts/lint-worktree.sh` |
| `typecheck` | `tsc` full project | existing |
| `unit` | app unit tests | existing |
| `playwright-smoke` | Deploy → wait for Vercel preview → run E2E against the **preview URL**, assert pass/fail (not just screenshots) | existing E2E harness + `scripts/check-vercel-deploy.sh` + dev-browser |
| `supabase-safety` | Block destructive DDL (`DROP`/`TRUNCATE`/column-drop) without human gate; assert RLS-on-new-tables; GRANT present | port of `block-supabase-write-sql.sh` + hookify RLS/GRANT rules |
| `security-domain` | RLS/auth/COPPA checks (was `/security-auditor`) as a CI job or a binding review seat | existing security-auditor logic |

**Enforcement porting (GH-4134):** the advisory-only hookify rules (RLS-missing,
service-role-client, security-definer-guard, console.log, …) become **deterministic CI checks**
inside `supabase-safety`/`security-domain`. This makes them *live* (unattended-safe) **and**
portable — killing two birds. Local shell hooks stay as the interactive-lane tripwire.

**Migrations stay human — permanently.** `checkpoints.schema_destructive: gate`. Even fully
autonomous, a destructive migration routes to the escalation inbox; the apply step remains
"human reviews & executes in Supabase Cloud" (CLAUDE.md). This is the one non-negotiable gate.

---

## 3. Worktrees + beads overlay (SafeGamer)

The engine is branch-based; SafeGamer is worktree+bead-based. They map 1:1 — a worktree is just
that branch checked out. Keep both as a **per-repo overlay** on the worker workflow:

| Engine label state | SafeGamer overlay action |
|---|---|
| `agent:executing` (a3 start) | `git worktree add <root>/GH-N-desc -b agent/issue-N dev` + `bd create … -p P` → `bd update --status in_progress` |
| worker inline fix | `bd update <parent-bead> --note "Inline fix #<issue> …"` |
| follow-up scheduled by dispatcher | new worktree + new bead created **at scheduling** (preserve one-bead=one-worktree for isolated work) |
| `verified` (post-merge) | `bd close <bead> --reason "Merged in PR #M"` → `bd sync` → `git worktree remove` |

**Cross-worktree hooks stay as-is** — the design never writes across worktrees (inline fixes in
parent tree, follow-ups in their own). Only rule: repo-relative paths in issue bodies. (Full
analysis in `discovery-router-spec.md` §10a.)

---

## 4. Changes to make IN the `agentic-development-workflow` repo

Concrete, file-by-file. Engine-core items stay generic; anything SafeGamer-specific is an
overlay input, never a core edit.

### 4.1 New engine-core files
| Path | Purpose |
|---|---|
| `.agents/scripts/route-discoveries.mjs` (+ `.test.mjs`) | Deterministic discovery routing (spec §4) |
| `.agents/scripts/file-discoveries.sh` | Files tracked issues for every discovery (spec §5) |
| `.agents/schema/discovery.schema.json` | `discoveries.ndjson` record shape |
| `.agents/scripts/dispatch.mjs` (+ `.test.mjs`) | Pick ready issues, concurrency cap, drain + overlap rules (§1.1) |
| `.agents/scripts/merge-queue.sh` | Serialize/rebase/re-verify/re-queue (§1.2) — or config for GitHub native |
| `.agents/scripts/gate-check.mjs` | Resolve `policy.gates.required` → verify each check green on head SHA |
| `.github/workflows/a0-dispatch.yml` | Scheduler (cron + dispatch) → starts chains |
| `.github/workflows/a7-merge-queue.yml` | Merge-queue driver (if not using native) |
| `.github/workflows/a8-post-merge-verify.yml` | Post-merge health + closeout (Phase 3) |
| `.github/workflows/janitor.yml` | Cron reconcile/drain/audit (Phase 3) |

### 4.2 Edits to existing engine files
| Path | Change |
|---|---|
| `.agents/policy.yml` | Add `discoveries:*` (spec §7), `gates.required[]`, `concurrency.max_parallel`, `drain.*`, `checkpoints.schema_destructive` |
| `.agents/seats/worker.md` | Add the **Discovery Protocol** section (spec §8) |
| `.agents/seats/post-merge-verifier.md` | Flesh out from stub → deploy-health + closeout |
| `.agents/seats/triage.md` | Add: promote/label held discoveries (feeds the dispatcher) |
| `.github/workflows/a3-execute.yml` | Insert router → gate-check → filer sequence (spec §6); make target repo/paths **inputs** |
| `.github/workflows/a6-merge-gate.yml` | Read `policy.gates.required` instead of hardcoded checks |
| `.github/workflows/ci.yml` | Generalize to run the declared gate list |
| `.github/labels.json` | Add `agent:found`, `resolved:inline`, `queued`/`held` distinction; keep `discovery-depth` as an issue-**body** field, not a label |
| `.agents/scripts/budget-gate.sh` | Wire the real cost ledger (Phase 3) |

### 4.3 The reusability seam — make workflows consumable by 11 repos
| Change | Why |
|---|---|
| Convert `a1/a3/a4/a5/a6/a0/a7` to `on: workflow_call` with inputs (`target_repo`, `base_branch`, `worktree_root`, `gates`, `policy_path`) | So each repo has a thin caller workflow instead of a fork |
| Version the engine (`git tag v1`, referenced as `uses: …@v1`) | Per-repo upgrade control; no template drift |
| Document the **overlay contract** in `.agents/adapters/README.md` sibling → `.agents/OVERLAY.md` | How a repo supplies: `policy.yml`, `gates/`, seat-prompt overlays, pre/post worker hooks (worktree+bead) |
| Keep `src/`,`test/` toy target OR move to `examples/` | It becomes the reference consumer, not the point |

### 4.4 SafeGamer overlay (lives in SafeGamer's repo, consumes the engine)
| Path (in safegamer-ai) | Purpose |
|---|---|
| `.agents/policy.yml` | SafeGamer dial: gates list, budgets, `force_route` (RLS/COPPA/Supabase-destructive), binding modes |
| `.agents/gates/playwright-smoke.sh`, `supabase-safety.sh`, `security-domain.sh` | The domain gate impls (§2) |
| `.agents/hooks/worker-pre.sh` / `worker-post.sh` | worktree + bead lifecycle (§3) |
| `.agents/seats/*.overlay.md` | SafeGamer-specific seat prompt additions (RLS conventions, migration location, dev-browser) |
| `.github/workflows/agentic-*.yml` | Thin callers: `uses: zanebarker-ops/agentic-development-workflow/.github/workflows/aN.yml@v1` |

---

## 5. Prerequisites & one-time setup

| Item | Where | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | engine + each repo (Actions secret) | planner/worker |
| `OPENAI_API_KEY` / `GEMINI_API_KEY` | Actions secret | real cross-vendor panel (else stub in shadow) |
| `MERGE_BOT_TOKEN` | Actions secret | only identity allowed to merge; unset until binding |
| Branch protection | each repo | require `gates.required[]` checks; disallow direct pushes to `dev`/`main` |
| "Allow Actions to create PRs" | repo settings | a3 opens draft PR with workflow token |
| Vercel deploy hook / token | SafeGamer | preview URL for `playwright-smoke` |
| `setup-labels` run | each repo | sync labels incl. new discovery labels |

---

## 6. Build order (each ships shadow → binding after 5–10 PRs)

1. **Discovery router** (spec) — in `discoveries.mode: shadow` (files issues, no auto-fix). Watch classification.
2. **Domain gate contract** + SafeGamer gates (`playwright-smoke`, `supabase-safety`) — as CI checks, report-only.
3. **Dispatcher** — concurrency-capped, drain + overlap rules; start with `max_parallel: 2`.
4. **Merge queue** — native or `a7`; rebase-reverify-requeue.
5. **Enforcement porting** — advisory hookify rules → live CI checks.
6. **Phase 3** — cost ledger, post-merge verifier, janitor.
7. **Reusability seam** — convert to `workflow_call`, tag `v1`, write `OVERLAY.md`.
8. **Flip** — real keys, `PANEL_STUB=0`, calibrate, binding seats, `enforcement.mode: binding`,
   required checks, `MERGE_BOT_TOKEN`. Migrations stay human.
9. **Onboard repos 2–11** — each adds `policy.yml` + callers + minimal gates. Afternoon each.

---

## 7. The permanent human checkpoints (even at full autonomy)

Set in `policy.yml.checkpoints`. Everything else can be `notify`/`off`:

| Checkpoint | Default | Why |
|---|---|---|
| `schema_destructive` | **gate** | Never let an agent drop/truncate/rewrite schema unattended |
| `merge_production` | **gate** | Prod (`main`) merges reviewed by a human |
| `plan_approval` | gate → relax to `notify` once trusted | Loosen per repo as confidence grows |
| `budget_escalation` | gate | Spend past cap needs sign-off |

---

## 8. Definition of "seamless" (acceptance)

The loop is seamless when, from a single labelled issue, with **zero terminal open**:
- the plan is written, (auto- or human-) approved, implemented in an isolated worktree with a bead;
- bugs found along the way become **tracked issues** — small ones fixed in the parent PR, big/out-of-scope ones spawned as their own worktree+PR and worked in parallel (capped);
- every PR passes lint/type/unit/**Playwright smoke against a real preview** + cross-vendor review + security/Supabase gates;
- green PRs merge through a **queue** that rebases and re-verifies, never clobbering siblings;
- post-merge health is verified and the issue closed;
- the dispatcher drains held/child work as capacity frees;
- anything ambiguous, destructive, or over-budget lands in the **escalation inbox** with `@owner` — never silent;
- and the same engine drives all 11 repos, each at its own trust level, from one `policy.yml`.

---

*Companion to `discovery-router-spec.md`. Honors the engine's principles: GitHub as state
store, deterministic enforcement over prompts, verdict artifacts, one policy dial, no
vendor/repo coupling in the core. 2026-07-23.*
