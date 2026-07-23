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
MONTH_SPENT=$(cat "$LEDGER_DIR"/*.jsonl 2>/dev/null | jq -s --arg m "$MONTH" \
  '[.[] | select(.month == $m) | .usd] | add // 0')

# Per-issue cap is skipped entirely for the "unknown" sentinel (P2-3): with no
# issue to attribute to, only the monthly cap is meaningful.
if [ "$ISSUE" != "unknown" ]; then
  ISSUE_SPENT=$(cat "$LEDGER_DIR"/*.jsonl 2>/dev/null | jq -s --argjson n "$ISSUE" \
    '[.[] | select(.issue == $n) | .usd] | add // 0')
  echo "budget-gate: spent issue=\$${ISSUE_SPENT} month=\$${MONTH_SPENT}"
  if [ "$(jq -n --argjson a "$ISSUE_SPENT" --argjson b "$PER_ISSUE" '$a >= $b')" = "true" ]; then
    echo "budget-gate: DENY — per-issue cap reached for #${ISSUE}" >&2
    exit 3
  fi
else
  echo "budget-gate: spent month=\$${MONTH_SPENT} (no per-issue attribution)"
fi
if [ "$(jq -n --argjson a "$MONTH_SPENT" --argjson b "$MONTHLY" '$a >= $b')" = "true" ]; then
  echo "budget-gate: DENY — monthly cap reached (${MONTH})" >&2
  exit 3
fi
echo "budget-gate: PASS"
