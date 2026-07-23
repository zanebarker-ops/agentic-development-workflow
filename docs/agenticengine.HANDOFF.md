# Engine Build Handoff — `agentic-development-workflow`

**Give this to a Claude Code session rooted in `agentic-development-workflow`.** It's the
engine-side work: build the pieces that make the loop run in parallel and stay generic across many
consuming repos (SafeGamer is the first). SafeGamer-specific work happens in a *separate* SafeGamer
session and does **not** belong here.

**Companion specs (in this handoff, place all in the engine's `docs/`):**
- `discovery-router.engine.md` — the router (find bugs mid-run → tracked issues).
- `dispatcher-spec.md` — build-ready code for the concurrency-managed consumer.
- `agentic-integration-plan.md` — remaining components + the file-by-file change list.

---

## What you're building (and the order)

1. **The reusability seam FIRST** — before adding features, generalize the engine so many repos
   can consume it:
   - Replace the hardcoded verification (`npm test`) with a declared `policy.gates.required[]`
     that the merge-gate honors (it already reads "required checks green on head SHA").
   - Convert `a1/a3/a4/a5/a6` (and the new `a0`) to `on: workflow_call` with inputs
     (`target_repo`, `base_branch`, `worktree_root`, `gates`, `policy_path`).
   - Tag a release (`v1`) so consumers pin `uses: …@v1`.
   - Write `.agents/OVERLAY.md` documenting how a repo supplies `policy.yml`, `gates/`,
     seat-prompt overlays, and optional pre/post worker hooks.
   Details: `agentic-integration-plan.md` §4.3.

2. **Discovery router** — `discovery-router.engine.md`. Deterministic core
   (`route-discoveries.mjs` + tests), filer (`file-discoveries.sh`), schema, `policy.discoveries.*`,
   worker seat "Discovery Protocol". Ship in `discoveries.mode: shadow`. The overlay contract in
   §11 is the ONLY place repo-specifics attach — do not add SafeGamer knowledge to the core.

3. **Dispatcher** — `dispatcher-spec.md`. This is build-ready: `dispatch.mjs` (pure core, copy
   verbatim), `dispatch.test.mjs`, `dispatch.sh`, `a0-dispatch.yml`. Note the one breaking wiring
   change (§1/§7): `a1`/`a3` become `workflow_dispatch`-only so the dispatcher is the single
   capacity-aware entry point. Also add the `policy-get.mjs --json` mode noted in its §4.

4. **Merge queue** — NOT yet written as drop-in code; **spec + build it here.** Requirements
   (`agentic-integration-plan.md` §1.2): serialize PRs → rebase onto latest base → re-run
   `gates.required[]` on the rebased head → merge or **re-queue on conflict** (never force) →
   post-merge integration smoke on the base for semantic conflicts. Preserve `Reviewed-By` trailers
   across squash (the engine already learned this lesson — don't regress it). Consider GitHub's
   native merge queue as the substrate and layer the gate-rerun + trailer preservation on top.

5. **Phase 3** — cost ledger (real debit; `budget-gate.sh` is vacuous today), post-merge verifier
   seat, and the **janitor cron** (which also does the dispatcher's stuck-claim reset — a claim
   label with no live workflow run for >15 min → back to `agent:queued`).

---

## Contracts you must NOT change (consumers depend on them)

These are the seams SafeGamer (and future repos) build against. Changing their shape breaks
consumers:

| Contract | Where defined |
|---|---|
| `discoveries.ndjson` record | `discovery-router.engine.md` §3 |
| `discovery-plan.json` shape | engine §4 |
| Issue body markers: `Parent: #N`, `discovery-depth: D`, `Files: …`, `discovery-key: …` | engine §5 |
| Labels: `agent:queued/planning/executing/found/blocked`, `plan:review/approved`, `resolved:inline`, `verified` | engine §5 / label state machine |
| `policy.gates.required[]` as the verification contract | integration-plan §1.3 |
| Overlay hook: `.agents/hooks/discovery-post-file.sh` (called if present) | engine §11 |

Extend freely; don't rename/reshape.

---

## Principles to hold (from the repo's own design)

- **Deterministic enforcement over prompts** — consensus, caps, routing, merge decisions are
  `*.mjs` with `*.test.mjs`, never prompt instructions.
- **GitHub is the state store** — labels + body markers + comments. No DB.
- **No repo coupling in the core** — anything app-specific goes behind the overlay contract. If a
  feature needs editing `.agents/scripts/` for one repo, that's the smell.
- **Ship shadow → binding** — every new seat/gate runs advisory for 5–10 PRs, then flips.
- **Never silent** — failures/ambiguity/exhausted caps → `agent:blocked` + owner.

---

## Acceptance (engine-side)

- [ ] `npm run test:agents` green, including `route-discoveries.test.mjs` and `dispatch.test.mjs`.
- [ ] Workflows are `workflow_call`-able; a toy consumer repo drives the full loop via thin callers.
- [ ] `max_parallel: 2` with 3 queued issues runs 2, queues 1; overlap-aware follow-up ordering works.
- [ ] Merge queue rebases + re-runs gates + re-queues on conflict + preserves trailers.
- [ ] Discovery router files tracked issues in shadow; inline/followup/escalate routing correct.
- [ ] Tagged `v1`; `OVERLAY.md` written.

---

## Hand back

Report: what landed, the `v1` tag, the `OVERLAY.md` contract, the merge-queue approach chosen
(native vs custom), and any contract changes forced (ideally none). SafeGamer then connects via its
own `safegamer-connect-to-engine.NEXT-STEPS.md`.

---

*Engine build handoff. The three companion specs are the source of truth for each component.
Preserve the contracts; keep the core repo-agnostic. 2026-07-23.*
