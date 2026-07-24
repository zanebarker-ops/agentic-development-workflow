# The overlay contract — driving the engine from another repo

**Audience:** a repo (SafeGamer is the first) that wants the agentic pipeline
without forking it. The engine (`agentic-development-workflow`) stays generic;
everything app-specific attaches here, at the seams this document defines. If a
feature needs editing `.agents/scripts/**` for one repo, that is the smell —
it belongs in the overlay.

Companion: [docs/agenticintegrationplan.md](../docs/agenticintegrationplan.md)
§4.3 (the reusability seam) and the ADRs. This file is the *contract*; the ADRs
record *why*.

---

## 1. How consumption works (the same-filename caller model)

The engine workflows are **reusable** (`on: workflow_call`). A consumer repo
does **not** fork them; it adds **thin caller** workflows that keep the real
triggers (`issues`, `schedule`, `workflow_dispatch`) and `uses:` the engine:

```yaml
# <consumer>/.github/workflows/a1-plan.yml   (a THIN caller)
name: a1-plan
on:
  issues: { types: [labeled] }
  issue_comment: { types: [created] }
permissions: { contents: write, issues: write }
jobs:
  plan:
    uses: zanebarker-ops/agentic-development-workflow/.github/workflows/a1-plan.yml@v1
    with:
      base_branch: dev                 # this repo merges into dev, not main
      policy_path: .agents/policy.yml  # default; override if you keep policy elsewhere
    secrets: inherit                   # pass ANTHROPIC_API_KEY etc. through
```

**Caller filenames MUST match the engine's** (`a0-dispatch.yml`, `a1-plan.yml`,
`a3-execute.yml`, `a4-pr-panel.yml`, `a5-autofix.yml`, `a6-merge-gate.yml`,
`a7-merge-queue.yml`, `janitor.yml`, `ci.yml`). This is load-bearing: the engine
chains stages with `gh workflow run <filename>.yml --ref <base_branch>`, which
in a consumer repo dispatches **that repo's own same-named caller** at its base
branch. Same filenames → the chain resolves with no per-dispatch wiring.
`examples/callers/` holds a drop-in set.

`ci.yml` is the one exception to "thin caller": it is **not** a caller at all.
a3 dispatches it on the agent branch, and it must run *your* repo's gates — so
you own its contents entirely. Keep only the filename, publish check-runs whose
names match your `policy.gates.required[]`, and keep both triggers the engine
relies on: `workflow_dispatch` (a3 and the merge queue dispatch it explicitly,
because GITHUB_TOKEN pushes fire no events) and `push: branches: ["agent/**"]`.

The caller job's `permissions:` block is a **ceiling** on the reusable workflow's
own `permissions:` — grant at least what the stage declares (`examples/callers/`
carries the correct set per stage) or the engine's `gh` calls fail mid-run.

Context that already flows correctly through `workflow_call` (do **not** pass as
inputs): `github.repository` is the *caller's* repo; `github.event` is the
caller's triggering event (so `github.event.issue.*` is populated when the
caller was triggered by `issues`). Secrets flow via `secrets: inherit`.

### The two checkouts (why `$ENGINE` exists)

Because the `github` context belongs to the caller, `actions/checkout` lands
**your** repo in the workspace — the engine's own scripts, seat prompts, adapters
and schema are not on disk. So every stage checks the engine out beside it:

| | Where | Holds |
|---|---|---|
| workspace (`.`) | your repo, your triggering ref | `policy.yml`, `gates/`, `hooks/`, seat overlays, `.agents/out/**`, the code being changed |
| `$ENGINE` | the engine, pinned to `github.job_workflow_sha` — the exact commit of the workflow being run | `.agents/scripts/**`, `.agents/seats/*.md`, `.agents/adapters/**`, `.agents/schema/**`, `.github/labels.json` |

In the engine's own runs `$ENGINE` is `.` and nothing changes. In a consumer run
it is `.engine/`, which the engine adds to `.git/info/exclude` so it can never
appear in your commits or diffs. `npm ci` runs **inside `$ENGINE`**: the engine
installs only its own dependencies, never yours — see the `worker-pre.sh` hook
(§3) if the worker needs your toolchain installed first.

The engine repo is **public**, so your `GITHUB_TOKEN` clones it and **no secret
is needed**. (It is public precisely so any owner can consume it: GitHub lets a
*private* repo's reusable workflows be used only by repos owned by the same user
or org — no token can lift that, since it blocks `uses:` resolution itself, not
the checkout.) `ENGINE_TOKEN` remains an optional override if you point a caller
at a private fork or mirror; the checkout uses `persist-credentials: false`
either way, so no credential is ever written to `.git/config` where the worker
seat could read it.

---

## 2. The engine's `workflow_call` inputs

Every engine workflow accepts the same optional inputs, each with an
engine-repo-preserving default:

| Input | Default | Meaning |
|---|---|---|
| `base_branch` | `main` | the protected branch PRs merge into; used for git ops (the plan branch is cut from it, the freshness merge and diff baselines use it), `gh pr create --base`, the branch-protection required-checks lookup, and the `--ref` of cross-stage dispatches |
| `policy_path` | `.agents/policy.yml` | where the consumer's policy lives (read via `policy-get.mjs`; the engine never hardcodes a model or a gate) |

Two stage-shape exceptions:

- **Dispatch-input stages** (`a4-pr-panel`, `a5-autofix`, `a6-merge-gate`) also
  take the inputs their `workflow_dispatch` trigger takes — `pr` (required),
  plus `p1_count` and `reason` on a5 — because the previous stage starts them
  with `gh workflow run … -f pr=N`. A caller forwards them verbatim; the engine
  reads `inputs.*`, which resolves identically on both triggers.
- **`a7-merge-queue`** takes `base_branch` as an override: given, it wins;
  omitted, the queue falls back to `merge_queue.base_branch` in policy (the
  engine's own source of truth for its schedule runs).

Secrets are declared `required: false` and consumed from `secrets: inherit`:
`ANTHROPIC_API_KEY` (planner/worker), `OPENAI_API_KEY` / `GEMINI_API_KEY` /
`XAI_API_KEY` (panel, optional), `MERGE_BOT_TOKEN` (merge identity, flip only),
and **`ENGINE_TOKEN`** — optional, and unnecessary against the public engine
(§1); supply it only when a caller points at a private fork or mirror.

Everything else that varies per repo is **policy**, not an input — one dial,
read from `policy_path`:

- `gates.required[]` — the domain gate contract (§1.3). The consumer lists its
  CI check-run names (`playwright-smoke`, `supabase-safety`, `lighthouse`, …);
  the engine verifies each is green on the head SHA, never learning what a gate
  *does*.
- `enforcement.mode`, `concurrency.*`, `discoveries.*`, `merge_queue.*`,
  `janitor.*`, `budgets.*`, `checkpoints.*` — the autonomy dial.

---

## 3. What the consumer supplies

| Path (in the consumer repo) | Purpose | Contract |
|---|---|---|
| `.github/workflows/*.yml` | thin callers (§1) | same filenames as the engine; `uses: …@v1` |
| `.agents/policy.yml` | the dial | shape per this repo's `.agents/policy.yml`; supply `gates.required[]`, budgets, modes, `force_route` |
| `.agents/gates/*.sh` (+ a CI job publishing each check) | domain gate *implementations* | each publishes a check-run named in `gates.required[]` |
| `.agents/seats/*.overlay.md` | seat-prompt additions | appended **after** the engine seat, under a labelled heading; app conventions (RLS, migration location, …). NEVER contradicts the engine seat's non-negotiables. Panel seats: applied by `run-panel.mjs`. Planner/worker: the stage prompt tells the seat to read `<seat>.overlay.md` if present |
| `.agents/hooks/worker-pre.sh` | before the worker seat runs (a3, a5) | optional; called if present, with the issue number. Where a worktree + bead are created, and where you install **your** toolchain (the engine installs only its own deps). **Hard-fails the run** — a half-prepared environment must not run |
| `.agents/hooks/worker-post.sh` | after the worker's PR is open (a3, a5) | optional; called if present, with issue number + PR URL. Bead close, memory write-back. A failure here is a warning, never a failed run |
| `.agents/hooks/discovery-post-file.sh` | after each discovery is filed | optional; called if present (engine discovery-router §11) |
| `.claude/commands/*.md` | the worker's internal specialist reviews | copy them from the engine at onboarding — they are prompts, and claude-code-action resolves them from **your** workspace, not from `$ENGINE` |
| `ci.yml` | your gates | not a caller (§1); publishes the check-runs named in `gates.required[]` |

**Must-not-change contracts** (consumers build against these; extend, never
rename/reshape): the `discoveries.ndjson` record, `discovery-plan.json`, the
issue-body markers (`Parent: #N`, `discovery-depth: D`, `Files: …`,
`discovery-key: …`), the label set (`agent:queued/planning/executing/found/held/
blocked`, `plan:review/approved`, `pr:*`, `resolved:inline`, `merge:blocked`,
`verified`), and `policy.gates.required[]` as the verification contract.

---

## 4. Permanent human checkpoints (even at full autonomy)

Set in the consumer's `policy.yml.checkpoints`; the engine honors them:
`schema_destructive: gate` (a destructive migration always routes to the
escalation inbox — the apply step stays human), `merge_production: gate`,
`budget_escalation: gate`. Everything else can relax to `notify`/`off` per repo
as trust grows.

---

## 5. Onboarding a repo (the afternoon checklist)

1. Add the thin callers from `examples/callers/` (rename nothing).
2. Add `.agents/policy.yml` with your `gates.required[]`, budgets, and modes
   (start every mode at `shadow`).
3. Add each gate implementation + its CI job (the check names must match
   `gates.required[]`).
4. Add secrets: `ANTHROPIC_API_KEY`; vendor keys + `MERGE_BOT_TOKEN` at the
   flip. Nothing is needed for the engine itself — it is public. (Only a private
   fork/mirror of the engine needs `ENGINE_TOKEN`: a read-only, contents-only
   fine-grained PAT on that repo.)
5. Branch protection on your base branch: require the `gates.required[]` checks
   by job name; disallow direct pushes. "Allow Actions to create PRs."
6. Copy the engine's `.claude/commands/*.md` (internal specialist reviews) and
   add any `.agents/seats/*.overlay.md` your repo needs.
7. Run `setup-labels` (its caller syncs the engine's label set into your repo).
8. Calibrate 5–10 shadow PRs per component, then flip its mode to `binding`.

---

## 6. Versioning

**`v1` is not cut yet** — the first consumer onboarding is its smoke test, and a
tag that nothing has run is a promise, not a contract (ADR-009). Until then, pin
a commit SHA if you must onboard early.

The engine is tagged (`v1`, `v1.2`, …); consumers pin `uses: …@v1`. `v1` moves
only for backward-compatible changes to the contracts in §2–§3; a breaking
change to a must-not-change contract is a new major tag. Pin to a tag, never a
branch, so an engine change never silently alters a consumer's pipeline.

---

*The engine holds the loop's logic (deterministic cores, one policy dial, no
repo coupling); the overlay holds everything a specific app needs. Keep that line
and one engine drives all 11 repos, each at its own trust level. 2026-07-23.*
