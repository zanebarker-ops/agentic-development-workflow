# ADR-002: Cross-vendor PR review panel in shadow (Phase 1)

**Status:** Accepted
**Date:** 2026-07-09
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §3, §12. Builds on [ADR-001](ADR-001-agentic-workflow.md) (Phase 0). Records the Phase 1 implementation and its deviations.

## Decision

Ship `a4-pr-panel.yml`: after a draft PR opens, reviewer seats from vendors
**other than the worker** post an **advisory (non-blocking)** verdict table on
the PR. The seats run in **shadow** — the existing `aggregate-verdicts.mjs`
computes what it *would* decide if they were binding, but nothing is enforced
and no labels move. This calibrates the panel against the noise floor over
5–10 PRs before Phase 2 flips seats to binding.

## Phase 1 deviations and notable choices

1. **Shadow = "run as if binding, show the decision, don't enforce."** The
   aggregator requires ≥1 binding seat and returns APPROVE/REDO/BLOCKED. Rather
   than fork it, the panel passes the binding-candidate seats
   (`review-correctness`, `review-security`) as `--binding` and the workflow
   **ignores the exit code for gating** — it only posts the table, clearly
   labelled SHADOW. The aggregator is reused unmodified; its invariants (worker
   vendor never binds its own work; FAILED never counts as passed; SKIPPED rows
   always visible) are untouched.
2. **Stub adapter for keyless operation.** `.agents/adapters/stub.sh` emits a
   deterministic, schema-valid verdict with no API key. `run-panel.mjs` uses it
   (when `PANEL_STUB=1`) for any seat whose vendors all lack a key, so the whole
   path — driver → adapter contract → aggregator → comment — runs end-to-end
   before any paid key exists. With neither a key nor the stub, the seat is
   **SKIPPED** (no file) and the aggregator renders it as such. Adding a real
   `OPENAI_API_KEY`/`GEMINI_API_KEY` replaces a stub seat with a genuine review
   at **zero code change**. The stub always claims a non-`anthropic` vendor so
   the aggregator never ignores it as worker-vendor self-review.
3. **Deterministic seat→vendor→adapter routing lives in code, not prompts.**
   `run-panel.mjs` exposes a pure `selectAdapter(vendors, availableKeys, stub)`
   (unit-tested) that picks the first vendor in a seat's preference list whose
   key is present, else the stub, else SKIP. `anthropic` is deliberately absent
   from the adapter map — the worker vendor is never on the panel.
4. **Trigger: a3 dispatches a4.** `GITHUB_TOKEN` cannot chain events (ADR-001
   §1), so `a3-execute` dispatches `a4-pr-panel` by PR number via
   `workflow_dispatch` — the same documented exception it already uses for
   `ci.yml`. A dispatch failure never fails execution (the panel is advisory).
   `workflow_dispatch` is also the manual/demo entry point.
5. **Binding-candidate seats are correctness + security; quality is advisory**
   (design §3, seats A/B binding, C advisory). `review-quality` never enters
   `--binding`. Seats flipped `off → shadow` in `policy.yml`; the worker vendor
   fed to the aggregator is resolved from policy (`seats.worker.vendors.0`),
   never hardcoded.
6. **Hardening (§13.2/§13.4).** PR title/body/diff reach the shell only as data
   files (`gh … --json`/`jq`/`gh pr diff` to files), never `${{ }}`
   interpolation; seat prompts and adapter wrappers frame them as data, not
   instructions; `a4` runs with minimal `permissions` (`contents: read`,
   `pull-requests: write`); no vendor key is ever printed.
7. **Round caps are available, the loop that spends them is Phase 2.**
   `round-cap.sh` (tested) is the deterministic stop rule for the REDO→fix→
   re-review loop; that loop (`a5-autofix.yml`) arrives with binding seats in
   Phase 2.

## Consequences

- Every agent PR gets an advisory cross-vendor verdict table with **zero
  human setup** — and **zero cost/keys** until you choose to add a vendor key.
- The moment `OPENAI_API_KEY`/`GEMINI_API_KEY` is set (and `PANEL_STUB` set to
  `"0"`), the same workflow produces real reviews — no code change.
- The shadow→binding flip in Phase 2 is a `policy.yml` mode edit plus making the
  binding check required in branch protection — not a rewrite.

## Required secrets (unchanged from README)

`OPENAI_API_KEY`, `GEMINI_API_KEY` — **optional in Phase 1**: absent, the stub
keeps the panel running in shadow; present, seats produce genuine reviews.
