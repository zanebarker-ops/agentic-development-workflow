# Example thin callers

Drop these into a **consumer repo's** `.github/workflows/` to drive the engine
without forking it. See [`.agents/OVERLAY.md`](../../.agents/OVERLAY.md) for the
full contract. Three rules:

1. **Keep the filenames** (`a0-dispatch.yml`, `a1-plan.yml`, …). The engine
   chains stages with `gh workflow run <filename>.yml`, which in your repo
   dispatches your own same-named caller — so the chain resolves with no wiring.
2. Each caller keeps the real trigger and `uses:` the engine at a pinned tag,
   forwarding `policy_path`/`base_branch` and `secrets: inherit`.
3. Nothing else to provision: the engine checks *itself* out beside your repo at
   runtime — a reusable workflow only ever gets the caller's checkout — and the
   engine is a public repo, so your `GITHUB_TOKEN` clones it (OVERLAY.md §1).
   `ENGINE_TOKEN` is only for pointing a caller at a private fork or mirror.

There are exactly two shapes:

- **Event/cron-triggered** (a0, a1, a3, a7, janitor) — the trigger fires the
  caller, which calls the engine. `github.event` propagates, so no event data
  needs forwarding. See `janitor.yml`, `a0-dispatch.yml`, `a1-plan.yml`.
- **Dispatch-input** (a4, a5, a6) — the stage is started by
  `gh workflow run … --ref <base> -f pr=N`; the caller keeps that
  `workflow_dispatch` trigger and forwards the inputs via `with:`. See
  `a4-pr-panel.yml`, `a5-autofix.yml`, `a6-merge-gate.yml`.

`permissions:` on the caller job is a **ceiling** — the engine's own
`permissions:` block cannot exceed what you grant here, so keep the blocks in
these examples as-is unless you know the stage no longer needs a scope.

**One file has no caller: `ci.yml`.** It is yours, not the engine's — a3
dispatches `ci.yml` on the agent branch, and it must run *your* repo's gates. Keep
the filename, publish check-runs whose names match your
`policy.gates.required[]`, and keep the `workflow_dispatch` +
`push: branches: ["agent/**"]` triggers the engine dispatches it through.

**Status:** every engine workflow (`a0/a1/a3/a4/a5/a6/a7`, `janitor`,
`setup-labels`) exposes `workflow_call`, so all the callers here are complete.
Untested in a live consumer repo until the first onboarding — that smoke test is
what earns the `v1` tag, so pin a commit SHA if you onboard before it exists.

Pin `@v1` (never a branch) so an engine change never silently alters your pipeline.
