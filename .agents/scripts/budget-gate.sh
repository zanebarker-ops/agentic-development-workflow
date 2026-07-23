#!/usr/bin/env bash
# Pre-spend budget gate (design §9). Called by every model-invoking workflow
# BEFORE any vendor API call. Past cap -> exit 3; the caller must apply
# agent:blocked and mention the owner — never proceed.
#
#   budget-gate.sh --issue N --seat planner
#
# PHASE 0 STATUS: the ledger does not exist yet (it arrives in Phase 3 with
# verified vendor pricing — an unverified rate makes the cap meaningless, so
# we do not pretend to debit). This gate therefore:
#   * verifies policy.yml is present and caps are readable (fails loudly if not)
#   * if a ledger exists at .agents/ledger/, enforces per-issue and monthly caps
#   * if no ledger exists, prints a LOUD notice that the gate is vacuous
# It never silently under-debits and never silently passes a real overage.
#
# --issue unknown (P2-3): callers that cannot attribute a run to an issue (e.g.
# a5 on a PR whose body lost its `Closes #N`) pass the sentinel "unknown". The
# gate then skips per-issue attribution, prints a NOTICE, and enforces the
# monthly cap only — never a false DENY from a missing back-reference.
set -euo pipefail

ISSUE="" SEAT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --issue) ISSUE="$2"; shift 2 ;;
    --seat)  SEAT="$2"; shift 2 ;;
    *) echo "budget-gate.sh: unknown arg $1" >&2; exit 1 ;;
  esac
done
[ -n "$ISSUE" ] && [ -n "$SEAT" ] || { echo "usage: budget-gate.sh --issue N|unknown --seat NAME" >&2; exit 1; }

if [ "$ISSUE" = "unknown" ]; then
  echo "budget-gate: NOTICE — no per-issue attribution for this run (no Closes #N back-reference); enforcing the monthly cap only." >&2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LEDGER_DIR="$SCRIPT_DIR/../ledger"

PER_ISSUE=$(node "$SCRIPT_DIR/policy-get.mjs" budgets.per_issue_usd)
MONTHLY=$(node "$SCRIPT_DIR/policy-get.mjs" budgets.monthly_usd)

echo "budget-gate: caps per_issue=\$${PER_ISSUE} monthly=\$${MONTHLY} (issue #${ISSUE}, seat ${SEAT})"

if [ ! -d "$LEDGER_DIR" ]; then
  echo "budget-gate: NOTICE — no ledger yet (Phase 3). Gate passes vacuously;" \
       "caps are NOT being debited. Do not treat spend as controlled." >&2
  exit 0
fi

# Ledger format (Phase 3): one JSON object per line per run:
#   {"issue": 12, "seat": "planner", "vendor": "anthropic", "usd": 0.42, "month": "2026-07"}
MONTH=$(date -u +%Y-%m)

# Deterministic summation + cap enforcement live in cost-ledger.mjs (Phase 3,
# §1.4) — the math is unit-tested there, never inline jq the gate could get
# wrong. cost-ledger handles the "unknown" sentinel (monthly cap only) and
# surfaces unpriced spend loudly (never silently under-debits).
#
# ledger_mode gates enforcement (build-now / flip-later, like every other flag):
#   shadow  (default): compute + report WOULD-DENY so real spend can be
#            calibrated over 5-10 issues; NEVER blocks (--report, exit 0).
#   binding: DENY (exit 3) on a real cap breach.
LEDGER_MODE="$(node "$SCRIPT_DIR/policy-get.mjs" budgets.ledger_mode 2>/dev/null || echo shadow)"
REPORT=()
[ "$LEDGER_MODE" = "binding" ] || REPORT=(--report)
set +e
node "$SCRIPT_DIR/cost-ledger.mjs" check --ledger "$LEDGER_DIR" --issue "$ISSUE" --month "$MONTH" "${REPORT[@]}"
RC=$?
set -e
if [ "$RC" != "0" ]; then
  echo "budget-gate: DENY (cost-ledger exit ${RC}) — ledger_mode=binding, cap reached." >&2
  exit "$RC"
fi
echo "budget-gate: PASS (ledger_mode=${LEDGER_MODE})"
