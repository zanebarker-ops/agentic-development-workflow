# ADR-007: Cost ledger, built report-only

**Status:** Accepted
**Date:** 2026-07-23
**Context:** [docs/agentic-workflow-design.md](../agentic-workflow-design.md) §9 (budgets, cost visibility); integration plan §1.4 and the engine build handoff §5. Builds on the vacuous `budget-gate.sh` (design §9) and follows the build-now/flip-later pattern of ADR-004/006.

## Decision

Close the gap the budget gate has carried since Phase 0: it always had the
**enforcement seam** (sum the ledger, deny past the cap) but nothing computed a
cost and there was no verified pricing, so it passed vacuously — *"an unverified
rate makes the cap meaningless, so we do not pretend to debit."* Build the
**deterministic cost ledger** — price a run, record it, sum it, enforce it — as a
unit-tested `.mjs` core, shipped **report-only** behind a policy flag. The pricing
table ships **empty** (an owner fills verified rates); until then the gate stays
honestly vacuous and says so.

## What was built

### Deterministic core

- **`.agents/scripts/cost-ledger.mjs`** (+ `.test.mjs`, 14 cases). Pure functions:
  - `resolvePricing(policy)` — the declared per-model rate table (`budgets.pricing`,
    USD per 1M tokens `{input, output}`); undeclared → `{}`.
  - `costOf({ model, inputTokens, outputTokens }, pricing)` — prices one run. A
    model with **no rate** is `{ usd: 0, priced: false }` — recorded *unpriced*,
    **never** silently $0-and-forgotten (design §9: never under-debit).
  - `summarize({ records, issue, month })` — per-issue (lifetime, as the original
    gate) and per-month sums, counting unpriced records separately.
  - `evaluate({ records, issue, month, caps })` — deny on a real cap breach
    (`>=`, matching the prior gate); unpriced spend is a **loud reason**, not a
    silent pass. `issue: "unknown"` (P2-3 sentinel) enforces the monthly cap only.
  - CLI `cost-of` (price a run), `record` (append a priced JSONL debit), and
    `check` (sum + enforce; `--report` = shadow, exit 0; else exit 3 on DENY).

### Wiring

- **`budget-gate.sh`** replaces its inline `jq` summation with `cost-ledger.mjs
  check`. The math is now the unit-tested core, not shell the gate could get
  wrong. The loud "no ledger yet → vacuous" early-return is unchanged.
- **`.agents/policy.yml`** gains `budgets.ledger_mode` (the flip dial) and
  `budgets.pricing` (**empty** — verified rates are an owner input).

## Build-now / flip-later (one flag)

| `budgets.ledger_mode` | Shadow (default) | Binding |
|---|---|---|
| `budget-gate.sh` / `cost-ledger check` | computes spend and prints **WOULD DENY** on a cap breach, but **never blocks** (exit 0) — calibrate real spend over 5–10 issues | **DENY** (exit 3) on a cap breach; the seat run is refused and escalates |

Two independent conditions keep the gate from a false sense of control while
dormant: an **empty `pricing`** table (every run records `priced: false`, and
`check` warns the spend is under-counted) and **`ledger_mode: shadow`** (no deny).
Both must be resolved to enforce.

## Deliberately deferred (the remaining Phase-3 wiring)

- **The ledger WRITE.** Nothing calls `cost-ledger.mjs record` yet — that needs
  each seat step (a1/a3/a5) to capture its **token usage** from
  `anthropics/claude-code-action` and pass it to `record` with the run's model and
  issue. The action's usage-output interface must be confirmed first; wiring it on
  a guess would write wrong debits. The core + CLI are ready for it.
- **Verified pricing.** `budgets.pricing` must be filled with rates confirmed
  against each vendor's current price sheet before `ledger_mode: binding` is
  meaningful (design §9).
- `budgets.frontier_tier_requires_approval` remains declarative until the ledger
  writes exist (the escalation mechanics read the recorded spend).

## Consequences

- The budget gate's math is now deterministic and unit-tested, with an explicit
  pricing contract and an unpriced-spend warning — at **zero cost and zero keys**,
  enforcing nothing until the pricing table is filled and `ledger_mode` flips.
- `npm run test:agents` grows by 14 cases; `lint`, `typecheck`, `test` all green.
- Flipping to real enforcement is: fill verified `budgets.pricing`, wire the seat
  steps to `record` token usage, calibrate in shadow, then `ledger_mode: binding`.

## Required secrets

None. The cost ledger reads local policy + a local ledger; no vendor billing API
is called (rates are declared, not fetched — the design requires *verified* rates,
which is a human input, not a runtime lookup).
