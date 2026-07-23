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

Context that already flows correctly through `workflow_call` (do **not** pass as
inputs): `github.repository` is the *caller's* repo; `github.event` is the
caller's triggering event (so `github.event.issue.*` is populated when the
caller was triggered by `issues`). Secrets flow via `secrets: inherit`.

---

## 2. The engine's `workflow_call` inputs

Every engine workflow accepts the same optional inputs, each with an
engine-repo-preserving default:

| Input | Default | Meaning |
|---|---|---|
| `base_branch` | `main` | the protected branch PRs merge into; used for git ops, `gh pr create --base`, and the `--ref` of cross-stage dispatches |
| `policy_path` | `.agents/policy.yml` | where the consumer's policy lives (read via `policy-get.mjs`; the engine never hardcodes a model or a gate) |

Secrets are declared `required: false` and consumed from `secrets: inherit`:
`ANTHROPIC_API_KEY` (planner/worker), `OPENAI_API_KEY` / `GEMINI_API_KEY` /
`XAI_API_KEY` (panel, optional), `MERGE_BOT_TOKEN` (merge identity, flip only).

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
| `.agents/seats/*.overlay.md` | seat-prompt additions | appended to the engine seat prompt; app conventions (RLS, migration location, …). NEVER contradicts the engine seat's non-negotiables |
| `.agents/hooks/worker-pre.sh` / `worker-post.sh` | pre/post worker lifecycle | optional; called if present (e.g. worktree + bead create/close). Repo-relative paths only |
| `.agents/hooks/discovery-post-file.sh` | after each discovery is filed | optional; called if present (engine discovery-router §11) |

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
4. Add secrets (`ANTHROPIC_API_KEY`; vendor keys + `MERGE_BOT_TOKEN` at the flip).
5. Branch protection on your base branch: require the `gates.required[]` checks
   by job name; disallow direct pushes. "Allow Actions to create PRs."
6. Run `setup-labels` to sync labels.
7. Calibrate 5–10 shadow PRs per component, then flip its mode to `binding`.

---

## 6. Versioning

The engine is tagged (`v1`, `v1.2`, …); consumers pin `uses: …@v1`. `v1` moves
only for backward-compatible changes to the contracts in §2–§3; a breaking
change to a must-not-change contract is a new major tag. Pin to a tag, never a
branch, so an engine change never silently alters a consumer's pipeline.

---

*The engine holds the loop's logic (deterministic cores, one policy dial, no
repo coupling); the overlay holds everything a specific app needs. Keep that line
and one engine drives all 11 repos, each at its own trust level. 2026-07-23.*
