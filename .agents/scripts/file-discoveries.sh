#!/usr/bin/env bash
# Discovery filer (engine spec §5, §5a) — the ONLY GitHub writer in the router.
#
# Runs AFTER the merge-safe CI gates, so a failing run never litters child issues.
# Turns route-discoveries.mjs's verdict (discovery-plan.json) into tracked GitHub
# issues — EVERY discovery becomes an issue; routing decided only WHERE the fix
# lands. Joins routing (discovery-plan.json, keyed by id) with content
# (discoveries.ndjson) and:
#
#   escalate -> issue with agent:blocked + owner mention (human decides).
#   inline   -> binding: issue (agent:found, resolved:inline) + `Closes #<issue>`
#               appended to the parent PR body (the parent PR fixes it).
#               shadow : issue (agent:found) as backlog — nothing was applied, so
#               it is NOT closed by this PR; the rollup says so.
#   followup -> issue (agent:found); auto-queued (agent:queued) only if
#               followup.auto_queue AND under the cascade governor (§5a):
#               child discovery-depth < cascade_depth AND fewer than
#               max_auto_queued_per_run already queued this run; else filed HELD.
#
# Dedup (spec §5): dedup_key = sha1(basename(file)|sorted top-5 title tokens),
# computed by the router. Before creating, search OPEN agent:found issues for
# `discovery-key: <key>`; a match is linked (a comment) instead of re-filed.
#
# Body markers ARE the state store (spec §5): Parent, Fixed-in-PR, discovery-depth,
# Files, discovery-key. The dispatcher and janitor read them; no separate DB.
#
# Hardening (design §13): issue title/body come from the worker's ndjson and are
# treated as DATA — passed as gh argv / --body-file, never eval'd into a shell
# string. Repo-relative paths only (spec §11).
#
#   file-discoveries.sh --plan-json f --discoveries f --issue N --pr M
# Exit: 0 = filed (or nothing to file); 1 = usage/setup error.
set -euo pipefail

PLAN_JSON="" DISCOVERIES="" ISSUE="" PR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plan-json)   PLAN_JSON="$2"; shift 2 ;;
    --discoveries) DISCOVERIES="$2"; shift 2 ;;
    --issue)       ISSUE="$2"; shift 2 ;;
    --pr)          PR="$2"; shift 2 ;;
    *) echo "file-discoveries.sh: unknown arg $1" >&2; exit 1 ;;
  esac
done
[ -n "$PLAN_JSON" ] && [ -n "$ISSUE" ] || {
  echo "usage: file-discoveries.sh --plan-json f --discoveries f --issue N --pr M" >&2; exit 1; }

# Nothing routed (or the router never ran) => nothing to file. Not an error.
if [ ! -s "$PLAN_JSON" ]; then
  echo "file-discoveries: no discovery-plan.json — nothing to file."
  exit 0
fi
TOTAL="$(jq '(.inline|length) + (.followup|length) + (.escalate|length)' "$PLAN_JSON" 2>/dev/null || echo 0)"
if [ "$TOTAL" = "0" ]; then
  echo "file-discoveries: zero discoveries — nothing to file."
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
: "${GH_REPO:=$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
: "${REPO_OWNER:=${GH_REPO%%/*}}"
PARENT_DEPTH="${PARENT_DEPTH:-0}"
pget() { node "$SCRIPT_DIR/policy-get.mjs" "$1" 2>/dev/null; }

MODE="$(pget discoveries.mode || true)"; [ -n "$MODE" ] || MODE="shadow"
AUTO_QUEUE="$(pget discoveries.followup.auto_queue || echo false)"
MAX_QUEUE="$(pget discoveries.followup.max_auto_queued_per_run || echo 0)"
CASCADE_DEPTH="$(pget discoveries.followup.cascade_depth || echo 0)"
DEDUP="$(pget discoveries.followup.dedup || echo true)"
CHILD_DEPTH="$((PARENT_DEPTH + 1))"

# Full discovery record (content) for an id, from the ndjson. Empty object if absent.
record_for() { # $1 = id
  [ -s "$DISCOVERIES" ] || { echo '{}'; return; }
  jq -c --arg id "$1" 'select(.id == $id)' "$DISCOVERIES" 2>/dev/null | head -n1 | grep . || echo '{}'
}

# size:* label from the estimated fix size (labels that already exist in the repo).
size_label() { # $1 = estimated_lines
  local n="${1:-0}"
  if   [ "$n" -le 1 ]  2>/dev/null; then echo "size:XS"
  elif [ "$n" -le 15 ] 2>/dev/null; then echo "size:S"
  elif [ "$n" -le 100 ] 2>/dev/null; then echo "size:M"
  else echo "size:L"; fi
}

# Return the number of an existing open agent:found issue carrying this
# discovery-key, or empty. Dedup across ALL lanes (spec §5).
find_duplicate() { # $1 = dedup_key
  [ "$DEDUP" = "true" ] || { echo ""; return; }
  gh issue list --repo "$GH_REPO" --state open --label "agent:found" \
    --search "\"discovery-key: $1\" in:body" --json number --jq '.[0].number // empty' 2>/dev/null || echo ""
}

QUEUED_COUNT=0
declare -a R_INLINE=() R_QUEUED=() R_HELD=() R_ESCALATED=() R_DUP=()

# ---- escalate --------------------------------------------------------------
while IFS= read -r row; do
  [ -n "$row" ] || continue
  ID="$(jq -r '.id' <<<"$row")"; KEY="$(jq -r '.dedup_key' <<<"$row")"; REASON="$(jq -r '.reason' <<<"$row")"
  REC="$(record_for "$ID")"
  TITLE="$(jq -r '.title // "Discovery"' <<<"$REC")"
  DUP="$(find_duplicate "$KEY")"
  if [ -n "$DUP" ]; then
    gh issue comment "$DUP" --repo "$GH_REPO" \
      --body "Re-observed during work on #${ISSUE} (escalation): ${REASON}." >/dev/null || true
    R_DUP+=("#${DUP}"); continue
  fi
  {
    jq -r '"**Discovery (escalated).** " + (.description // "")' <<<"$REC"
    echo; echo "Parent: #${ISSUE}"
    echo "discovery-key: ${KEY}"
    printf 'File: %s\n' "$(jq -r '.file // "?"' <<<"$REC")"
    echo; echo "Routing: ${REASON}"
    echo; printf '@%s 🚨 A force-routed discovery needs a human decision before it is worked.\n' "$REPO_OWNER"
  } > /tmp/disc-body.md
  N="$(gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" \
        --body-file /tmp/disc-body.md --label "agent:blocked" --label "agent:found" --json number --jq .number 2>/dev/null \
      || gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" --body-file /tmp/disc-body.md --label "agent:blocked" --label "agent:found")"
  R_ESCALATED+=("#${N}")
done < <(jq -c '.escalate[]?' "$PLAN_JSON")

# ---- inline ----------------------------------------------------------------
while IFS= read -r row; do
  [ -n "$row" ] || continue
  ID="$(jq -r '.id' <<<"$row")"; KEY="$(jq -r '.dedup_key' <<<"$row")"
  REC="$(record_for "$ID")"
  TITLE="$(jq -r '.title // "Discovery"' <<<"$REC")"
  EST="$(jq -r '.estimated_lines // 0' <<<"$REC")"
  DUP="$(find_duplicate "$KEY")"
  if [ -n "$DUP" ]; then
    gh issue comment "$DUP" --repo "$GH_REPO" --body "Re-observed during work on #${ISSUE}." >/dev/null || true
    R_DUP+=("#${DUP}"); continue
  fi
  LABELS=(--label "agent:found" --label "$(size_label "$EST")")
  if [ "$MODE" = "binding" ]; then LABELS+=(--label "resolved:inline"); fi
  {
    jq -r '"**Discovery (fixed inline).** " + (.description // "")' <<<"$REC"
    echo; echo "Parent: #${ISSUE}"
    [ "$MODE" = "binding" ] && echo "Fixed-in-PR: #${PR}"
    echo "discovery-key: ${KEY}"
    printf 'File: %s\n' "$(jq -r '.file // "?"' <<<"$REC")"
    if [ "$MODE" != "binding" ]; then
      echo; echo "_Shadow mode: routing classified this as an inline fix, but no code was applied. Filed as backlog; the dispatcher can pick it up._"
    fi
  } > /tmp/disc-body.md
  N="$(gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" \
        --body-file /tmp/disc-body.md "${LABELS[@]}" --json number --jq .number 2>/dev/null \
      || gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" --body-file /tmp/disc-body.md "${LABELS[@]}")"
  # In binding, the parent PR actually closes it; append Closes so merge cleans up.
  if [ "$MODE" = "binding" ] && [ -n "$PR" ]; then
    BODY="$(gh pr view "$PR" --repo "$GH_REPO" --json body --jq .body 2>/dev/null || echo "")"
    printf '%s\n\nCloses #%s\n' "$BODY" "$N" > /tmp/pr-body.md
    gh pr edit "$PR" --repo "$GH_REPO" --body-file /tmp/pr-body.md >/dev/null || true
    R_INLINE+=("#${N} → Closes #${N}")
  else
    R_INLINE+=("#${N} (shadow: backlog)")
  fi
done < <(jq -c '.inline[]?' "$PLAN_JSON")

# ---- followup (with cascade governor §5a) ----------------------------------
while IFS= read -r row; do
  [ -n "$row" ] || continue
  ID="$(jq -r '.id' <<<"$row")"; KEY="$(jq -r '.dedup_key' <<<"$row")"; REASON="$(jq -r '.reason' <<<"$row")"
  REC="$(record_for "$ID")"
  TITLE="$(jq -r '.title // "Discovery"' <<<"$REC")"
  EST="$(jq -r '.estimated_lines // 0' <<<"$REC")"
  FILE="$(jq -r '.file // "?"' <<<"$REC")"
  DUP="$(find_duplicate "$KEY")"
  if [ -n "$DUP" ]; then
    gh issue comment "$DUP" --repo "$GH_REPO" --body "Re-observed as a follow-up during work on #${ISSUE}: ${REASON}." >/dev/null || true
    R_DUP+=("#${DUP}"); continue
  fi

  # Cascade governor: queue only if allowed AND depth-safe AND under the per-run cap.
  QUEUE_THIS=0; HELD_REASON=""
  if [ "$AUTO_QUEUE" = "true" ]; then
    if [ "$CHILD_DEPTH" -ge "$CASCADE_DEPTH" ] 2>/dev/null; then
      HELD_REASON="depth ${CHILD_DEPTH} ≥ cascade_depth ${CASCADE_DEPTH}"
    elif [ "$QUEUED_COUNT" -ge "$MAX_QUEUE" ] 2>/dev/null; then
      HELD_REASON="per-run cap ${MAX_QUEUE} reached"
    else
      QUEUE_THIS=1
    fi
  else
    HELD_REASON="auto_queue off"
  fi

  LABELS=(--label "agent:found" --label "$(size_label "$EST")")
  [ "$QUEUE_THIS" = "1" ] && LABELS+=(--label "agent:queued")
  {
    jq -r '"**Discovery (follow-up).** " + (.description // "")' <<<"$REC"
    echo; echo "Parent: #${ISSUE}"
    echo "discovery-depth: ${CHILD_DEPTH}"
    printf 'Files: %s\n' "$FILE"
    echo "discovery-key: ${KEY}"
    echo; echo "Routing: ${REASON}"
    [ -n "$HELD_REASON" ] && printf '_Held (not auto-queued): %s. The dispatcher drains held backlog oldest-first._\n' "$HELD_REASON"
  } > /tmp/disc-body.md
  N="$(gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" \
        --body-file /tmp/disc-body.md "${LABELS[@]}" --json number --jq .number 2>/dev/null \
      || gh issue create --repo "$GH_REPO" --title "[discovery] ${TITLE}" --body-file /tmp/disc-body.md "${LABELS[@]}")"
  if [ "$QUEUE_THIS" = "1" ]; then QUEUED_COUNT=$((QUEUED_COUNT + 1)); R_QUEUED+=("#${N}"); else R_HELD+=("#${N} (${HELD_REASON})"); fi
done < <(jq -c '.followup[]?' "$PLAN_JSON")

# ---- rollup comment on the origin PR (spec §5) -----------------------------
join_or_dash() { # join args with " · ", or "—" when none
  if [ "$#" -eq 0 ]; then printf '—'; return; fi
  local out="$1"; shift
  for a in "$@"; do out="${out} · ${a}"; done
  printf '%s' "$out"
}
{
  echo "### 🔎 Discoveries from this run  (every item is a tracked issue)"
  echo
  echo "Fixed inline — closed by this PR:  $(join_or_dash "${R_INLINE[@]}")"
  echo "Filed as follow-ups — own PR:      queued $(join_or_dash "${R_QUEUED[@]}") · held $(join_or_dash "${R_HELD[@]}")"
  echo "Duplicates (linked, not re-filed): $(join_or_dash "${R_DUP[@]}")"
  echo "Escalated (agent:blocked):         $(join_or_dash "${R_ESCALATED[@]}")"
  echo
  echo "_Queued ${#R_QUEUED[@]}, held ${#R_HELD[@]} (auto-queue cap ${MAX_QUEUE}, cascade_depth ${CASCADE_DEPTH}, child depth ${CHILD_DEPTH}), escalated ${#R_ESCALATED[@]}. Mode: ${MODE}._"
} > /tmp/disc-rollup.md
cat /tmp/disc-rollup.md
if [ -n "$PR" ]; then
  gh pr comment "$PR" --repo "$GH_REPO" --body-file /tmp/disc-rollup.md >/dev/null || true
fi
