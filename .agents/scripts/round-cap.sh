#!/usr/bin/env bash
# Dynamic review round cap (design §5). Deterministic — prompts never decide
# when a loop stops.
#
#   round-cap.sh --changed-lines N --new-files N --round R --rounds-since-p1 K
#
# Prints exactly one of:
#   CONTINUE  — run another review/fix round
#   SHIP      — no P1 findings for ship_after_clean_rounds rounds; stop looping
#   ESCALATE  — cap exhausted; workflow must apply agent:blocked + mention owner
#
# Caps come from .agents/policy.yml (round_caps). Exit code is always 0 unless
# usage/policy is broken; callers branch on the printed word.
set -euo pipefail

CHANGED_LINES="" NEW_FILES="" ROUND="" SINCE_P1=""
while [ $# -gt 0 ]; do
  case "$1" in
    --changed-lines)   CHANGED_LINES="$2"; shift 2 ;;
    --new-files)       NEW_FILES="$2"; shift 2 ;;
    --round)           ROUND="$2"; shift 2 ;;
    --rounds-since-p1) SINCE_P1="$2"; shift 2 ;;
    *) echo "round-cap.sh: unknown arg $1" >&2; exit 1 ;;
  esac
done
for v in "$CHANGED_LINES" "$NEW_FILES" "$ROUND" "$SINCE_P1"; do
  case "$v" in (*[!0-9]*|"") echo "round-cap.sh: all args required and numeric" >&2; exit 1 ;; esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
pget() { node "$SCRIPT_DIR/policy-get.mjs" "$1"; }

SMALL=$(pget round_caps.small_diff)
MEDIUM=$(pget round_caps.medium_diff)
LARGE=$(pget round_caps.large_diff)
HARD=$(pget round_caps.hard_cap)
CLEAN=$(pget round_caps.ship_after_clean_rounds)

if [ "$NEW_FILES" -gt 0 ] || [ "$CHANGED_LINES" -gt 100 ]; then
  BUCKET_CAP="$LARGE"
elif [ "$CHANGED_LINES" -gt 10 ]; then
  BUCKET_CAP="$MEDIUM"
else
  BUCKET_CAP="$SMALL"
fi

if [ "$ROUND" -ge "$HARD" ]; then
  echo ESCALATE
elif [ "$SINCE_P1" -ge "$CLEAN" ]; then
  echo SHIP
elif [ "$ROUND" -ge "$BUCKET_CAP" ]; then
  echo ESCALATE
else
  echo CONTINUE
fi
