# ADR-003: Phase 2 — binding-ready autofix + merge gate, built dormant

**Status:** Accepted
**Date:** 2026-07-10
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §3, §5, §7, §12. Builds on [ADR-002](ADR-002-pr-review-panel-shadow.md) (Phase 1 shadow panel). Records the Phase 2 implementation and its deviations.

## Decision

Build the **whole** Phase 2 mechanism — the round-capped autofix loop, the
trailer-preserving merge gate, and the chain-of-custody trailers — but keep it
**inert behind a single `enforcement.mode` flag** (`shadow` by default). In
shadow nothing auto-fixes and nothing auto-merges; the cross-vendor panel stays
advisory exactly as in Phase 1. Flipping to `binding` is a one-line policy edit
plus owner-side prerequisites (real vendor keys, branch-protection, a merge-bot
identity, and 5–10 shadow PRs of calibration — see the flip checklist below).

This is a deliberate **build-now / flip-later** split. Design §12 lists Phase 2
as "flip binding + autofix loop", but a *stub* binding verdict is meaningless
(there is no real reviewer without a vendor key), and design §9 requires
calibrating 5–10 shadow PRs before any flip. So we ship the plumbing, verified
and dormant, and defer the flip to a config change the owner makes when ready.

## Phase 2 deviations and notable choices

1. **One flip point: `enforcement.mode` in `policy.yml`** (`shadow | binding`).
   Read — never hardcoded — by `merge-gate.sh`, `a5-autofix.yml`,
   `a6-merge-gate.yml`, the `a4 → a5` (REDO) and `a4 → a6` (APPROVE) dispatches,
   and `worker.md`. No review seat
   is flipped to binding here; the shadow→binding rollout stays a policy edit
   (design §9 kill switches), not a workflow rewrite.

2. **Deterministic core first, unit-tested, wired to nothing** (PR #9).
   `merge-gate.mjs` — required `Reviewed-By` trailer verification (whole-line
   fixed-string match, §7); binding-check verification where an
   ambiguous/neutral/missing conclusion **never** counts as passed (FAILED never
   passes, §6/§7); and a squash-body builder that **preserves every trailer**
   through the squash merge (field lesson: squash strips them, so the next gate
   run rejects already-reviewed work). `autofix-state.mjs` — round-state as a
   single marker-JSON PR comment (GitHub is the state machine, §2), feeding the
   existing `round-cap.sh`. `panel-result.mjs` — its sibling carrier: the a4
   panel records its decision, P1 count, reviewed head SHA, and the exact
   `Reviewed-By: <vendor>/<seat>` trailers its binding seats approved in one
   `<!-- panel-result -->` block, so the merge gate can read a panel approval
   without a parallel store (panel approvals are merge-time additions, not commit
   trailers). `merge-gate.sh` replaces the Phase 0 stub with a real `gh`
   orchestrator that is **report-only by default**; it reads that block as the
   gate's `extraTrailers`, honoring it **only when its head SHA equals the PR's
   current head** (a stale review must not carry approvals onto new code), and
   `merge-gate.mjs`'s `verifyTrailers` now counts `extraTrailers` as a satisfying
   source (so a merge-time panel trailer can actually satisfy a requirement).

3. **`a5-autofix` is dormant via a guard job** (PR #10). A `guard` job reads
   `enforcement.mode`; the `autofix` job is `if: needs.guard.outputs.mode ==
   'binding'`, so in shadow it is **skipped entirely** and no rounds are spent.
   When armed: diff-size → bucket cap, round-state advanced with the panel's P1
   count (passed by `a4` as an input, so accounting is deterministic — no comment
   parsing), `round-cap.sh` → CONTINUE/SHIP/ESCALATE, worker fix seat, commit +
   push, re-dispatch the panel; ESCALATE → `agent:blocked` + owner mention.
   `concurrency: cancel-in-progress` per PR.

4. **`a6-merge-gate` runs in both modes but only REPORTS in shadow.** It posts a
   `WOULD MERGE / WOULD BLOCK` comment every run — a useful dormant artifact:
   every PR shows exactly what the gate will require once flipped. a4 dispatches
   it automatically on a panel **APPROVE** — in **both** modes, since it is
   report-only in shadow and harmless (P3-1); once binding, that same dispatch is
   the convergence path that was previously missing (the loop used to stall on
   APPROVE), with a5's SHIP as a secondary entry. a4's REDO→a5 dispatch stays
   binding-gated (it spends rounds). The real squash merge happens only when `binding`,
   under the **merge-bot identity** (`MERGE_BOT_TOKEN` — the only identity with
   merge rights, §13.5), falling back to `GITHUB_TOKEN` which cannot merge
   protected `main`, so a mis-flip fails loudly rather than merging unreviewed.
   Because a3 opens PRs as **drafts** and the gate refuses drafts, the gate owns
   the undraft decision (single choke point): on a pass in binding mode it
   `gh pr ready`s the PR before merging; in shadow the report notes that binding
   mode would do so, so `WOULD MERGE` is never misleading.

5. **Chain-of-custody trailers, backward-compatible.** `a3-execute` and `a5`
   read `.agents/out/reviewed-by.txt` and append a `Reviewed-By: <seat>` trailer
   per line — **zero cost when the file is absent**, so the live execute path is
   unchanged in shadow. `worker.md` documents the specialist → `reviewed-by.txt`
   contract, **gated on `enforcement.mode`**: in shadow the worker does not run
   the internal specialists (no extra Anthropic cost); at the flip the gate opens
   and the trailers begin to be produced.

6. **Hardening (§13) unchanged.** PR facts reach the shell only as data via
   `gh … --json`/`jq`; review findings reach the worker only as a data file;
   workflows declare minimal `permissions`; no vendor key or token is printed.
   `a6` gained `checks: read` to read the head SHA's check-runs. The
   branch-protection *required-checks* list needs admin scope, which
   `GITHUB_TOKEN` lacks — so `a6` sets a `REQUIRED_CHECKS` env fallback
   (`checks,workflow-lint,secret-scan`, the ci.yml job names) and `merge-gate.sh`
   uses it when the API read fails. The report prints a `Required checks source:`
   line (`branch-protection` | `REQUIRED_CHECKS fallback` | `UNKNOWN (blocking)`).
   If **both** the API read fails **and** `REQUIRED_CHECKS` is unset, a real
   (binding) run **BLOCKs** rather than verifying vacuously — "couldn't verify CI"
   must never merge (§7); report-only runs keep the loud NOTICE. The merge-bot
   PAT reads the real required set at the flip.

7. **Robustness is a gate property, not a nicety (demo field lesson).** The first
   `a6` demo run *crashed*: a 403 gathering the Checks API handed `merge-gate.mjs`
   a `null` where it expected an array. A gate that crashes on a failed gather is
   a gate that could be gamed by ambiguous input — the same failure mode §7 warns
   about. Fixed so it **degrades, never crashes**: `merge-gate.mjs` coerces every
   array input; `merge-gate.sh` suppresses the gather error and guarantees
   valid-array JSON before `--argjson`; `a6` got `checks: read`. Regression-tested.

## Demo evidence (driven on PR #8, the Phase 1 evidence PR)

- **`a5` dormant** — run `29093970392`: `guard` = success, `autofix` = **skipped**.
  No worker session, no rounds spent, exactly as intended in shadow.
- **`a6` report-only** — posts a `WOULD BLOCK` comment on PR #8: the three
  required specialist trailers are absent (they are produced only once the
  `worker.md` gate opens at the flip). Validated after the robustness fix above.

## The flip to binding — checklist (owner action; each is config/secrets, not code)

1. Add real vendor key(s): `OPENAI_API_KEY` and/or `GEMINI_API_KEY`
   (`gh secret set …`).
2. Set `PANEL_STUB: "0"` in `a4-pr-panel.yml` so seats with a key produce real
   reviews.
3. **Calibrate 5–10 shadow PRs**; tune the seat prompts against the noise floor
   (design §9) before flipping anything.
4. Flip the binding seats: `review-correctness` / `review-security` →
   `mode: binding` in `policy.yml`.
5. Flip the master switch: `enforcement.mode: binding` in `policy.yml`.
6. Make the binding checks **required** in branch protection (Settings →
   Branches), so a REDO actually blocks merge.
7. Provision the **merge-bot identity**: set `MERGE_BOT_TOKEN` (a PAT or App with
   merge rights — the only identity permitted to merge, §13.5).
8. The `worker.md` specialist self-review gate opens automatically at
   `binding`, so `Reviewed-By` trailers begin to be produced and the merge gate
   can verify them.

Automatic at the flip (no owner action — noted so the flow is legible): the a4
panel writes a `<!-- panel-result -->` block on every PR carrying the binding
seats' `Reviewed-By: <vendor>/<seat>` approvals and the reviewed head SHA; a
binding **APPROVE** dispatches `a6`, which honors that block only when its head
SHA matches the PR's current head, requires the panel trailer for each binding
seat (naming the vendor that actually reviewed — a fallback vendor still
satisfies its seat), verifies CI via the `REQUIRED_CHECKS` fallback when branch
protection is unreadable, and `gh pr ready`s the draft before squash-merging.

## Consequences

- Every agent PR now also receives a merge-gate report, and the autofix loop and
  merge gate exist and are unit-/actionlint-verified — at **zero cost and zero
  keys**, with nothing enforcing.
- The flip is a policy edit plus owner-side prerequisites, not a code change (the
  one genuinely new artifact to provision is `MERGE_BOT_TOKEN`).
- The **binding** autofix and real-merge paths can only be fully exercised at the
  flip (they need real vendor keys and the merge-bot identity); their
  deterministic cores are unit-tested now, and the dormancy/report paths are
  demonstrated above.

## Required secrets

Unchanged for shadow: only `ANTHROPIC_API_KEY`. At the flip, add
`OPENAI_API_KEY`/`GEMINI_API_KEY` (real reviews) and `MERGE_BOT_TOKEN` (merge
identity). None is ever committed; gitleaks scans every push.
