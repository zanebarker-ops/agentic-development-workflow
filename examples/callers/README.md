# Example thin callers

Drop these into a **consumer repo's** `.github/workflows/` to drive the engine
without forking it. See [`.agents/OVERLAY.md`](../../.agents/OVERLAY.md) for the
full contract. Two rules:

1. **Keep the filenames** (`a0-dispatch.yml`, `a1-plan.yml`, …). The engine
   chains stages with `gh workflow run <filename>.yml`, which in your repo
   dispatches your own same-named caller — so the chain resolves with no wiring.
2. Each caller keeps the real trigger and `uses:` the engine at a pinned tag,
   forwarding `policy_path`/`base_branch` and `secrets: inherit`.

There are exactly two shapes:

- **Event/cron-triggered** (a0, a1, a3, a7, janitor) — the trigger fires the
  caller, which calls the engine. `github.event` propagates, so no event data
  needs forwarding. See `janitor.yml`, `a0-dispatch.yml`, `a1-plan.yml`.
- **Dispatch-input** (a4, a5, a6) — the stage is started by
  `gh workflow run … -f pr=N`; the caller forwards those inputs via `with:`.
  See `a4-pr-panel.yml`.

**Status:** the engine's report-only fleet workflows (`a0-dispatch`,
`a7-merge-queue`, `janitor`) expose `workflow_call` today, so their callers work
now. The core pipeline (`a1/a3/a4/a5/a6`) exposes its own triggers today and its
`workflow_call` conversion is the consumer-validated rollout in OVERLAY.md §2;
the callers here show the target shape those will use.

Pin `@v1` (never a branch) so an engine change never silently alters your pipeline.
