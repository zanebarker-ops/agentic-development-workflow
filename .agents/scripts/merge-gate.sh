#!/usr/bin/env bash
# Merge gate (design §7) — orchestrator around the deterministic core in
# merge-gate.mjs. Gathers the PR's commits, check-runs, required trailers and
# required checks via `gh`, then asks merge-gate.mjs whether the PR may merge and
# what squash body preserves every Reviewed-By trailer.
#
#   merge-gate.sh --pr N [--execute]
#
# SAFETY MODEL (build-now / flip-later, Phase 2):
#   * Default is REPORT-ONLY: it prints/derives what it WOULD do and never
#     merges. This is what runs while the panel is in shadow.
#   * --execute performs the real squash merge, but ONLY when policy enforcement
#     is "binding" (enforcement.mode in policy.yml). While enforcement is shadow
#     or unset, --execute degrades to report-only and says so loudly — an
#     unverified flip must never silently merge (cf. budget-gate.sh).
#   * The actual merge is meant to run under the dedicated merge-bot identity
#     (the only identity with merge rights, §13.5) — provisioned at the flip.
#
# Exit: 0 = would-merge / merged / report ok; 30 = gate blocks; 1 = usage/setup.
set -euo pipefail

PR="" EXECUTE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --pr)      PR="$2"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    *) echo "merge-gate.sh: unknown arg $1" >&2; exit 1 ;;
  esac
done
[ -n "$PR" ] || { echo "usage: merge-gate.sh --pr N [--execute]" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
: "${GH_REPO:=$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

pget() { node "$SCRIPT_DIR/policy-get.mjs" "$1" 2>/dev/null; }

# Enforcement mode: "binding" arms real merges; anything else (incl. missing) is
# report-only. The Phase 2 flip is an edit to this one policy field.
ENFORCE="$(pget enforcement.mode || true)"
[ -n "$ENFORCE" ] || ENFORCE="shadow"

# ---- Gather PR facts as data (never interpolated into a shell string) --------
gh pr view "$PR" \
  --json number,title,body,headRefName,headRefOid,state,isDraft,commits \
  > "$WORK/pr.json"
SHA="$(jq -r '.headRefOid' "$WORK/pr.json")"

# ---- Panel result: the carrier of binding-seat approvals (design §7) --------
# The a4 panel records its verdict and the exact `Reviewed-By: <vendor>/<seat>`
# trailers its binding seats approved in a <!-- panel-result --> block on the PR
# (panel approvals cannot live on commits — they are merge-time additions). We
# honor it ONLY if it reviewed the PR's CURRENT head; a stale review must never
# carry approvals onto new code (failure default, §7). Same gh/jq pattern a5
# uses for <!-- autofix-state -->.
gh api "repos/$GH_REPO/issues/$PR/comments" \
  --jq '[.[] | select(.body | contains("<!-- panel-result -->"))] | last | .body // ""' \
  > "$WORK/panel-body.txt" 2>/dev/null || : > "$WORK/panel-body.txt"
PANEL_JSON="$(node "$SCRIPT_DIR/panel-result.mjs" parse --file "$WORK/panel-body.txt" 2>/dev/null || echo null)"
EXTRA_TRAILERS_JSON='[]'
PANEL_HEAD="$(jq -r 'if type=="object" then (.head_sha // "") else "" end' <<<"$PANEL_JSON" 2>/dev/null || echo "")"
if [ "$PANEL_HEAD" = "$SHA" ] && [ -n "$PANEL_HEAD" ]; then
  EXTRA_TRAILERS_JSON="$(jq -c '.approved_trailers // []' <<<"$PANEL_JSON")"
elif [ -n "$PANEL_HEAD" ]; then
  echo "merge-gate: NOTICE — panel result reviewed $PANEL_HEAD but PR head is $SHA (stale); ignoring its approvals." >&2
  PANEL_JSON='null'
else
  PANEL_JSON='null'
fi

# Check-runs for the head SHA (needs `checks: read`). Ambiguous/missing handled
# by merge-gate.mjs. A failed gather (perms/403) must yield a valid empty array,
# never leak an error into the report or emit non-array JSON.
gh api "repos/$GH_REPO/commits/$SHA/check-runs" --paginate \
  --jq '.check_runs[] | {name: .name, conclusion: .conclusion}' 2>/dev/null \
  | jq -s '.' > "$WORK/checks.json" 2>/dev/null || true
jq -e 'type == "array"' "$WORK/checks.json" >/dev/null 2>&1 || echo '[]' > "$WORK/checks.json"

# Required checks — the domain gate contract (integration plan §1.3, §4.2) layered
# on the P1-4 "couldn't verify => BLOCK in binding" rule. The DECLARED list in
# policy.gates.required is the source of truth: gate-check.mjs resolves it and the
# engine verifies each name is green on the head SHA; it never learns what a gate
# does. Fallbacks preserve prior behavior when the list is undeclared: branch
# protection, then $REQUIRED_CHECKS, then UNKNOWN — never silently treat
# "couldn't check" as "all green". CHECKS_SOURCE drives the binding BLOCK below.
CHECKS_SOURCE="policy.gates.required"
REQ_CHECKS_JSON="$(node "$SCRIPT_DIR/gate-check.mjs" list 2>/dev/null || echo '[]')"
if ! jq -e 'type == "array" and length > 0' <<<"$REQ_CHECKS_JSON" >/dev/null 2>&1; then
  CHECKS_SOURCE="branch-protection"
  # BASE_BRANCH is the protected branch PRs merge into — supplied by a6 from its
  # base_branch input (reusability seam §4.3); "main" preserves prior behavior.
  REQ_CHECKS_JSON="$(gh api "repos/$GH_REPO/branches/${BASE_BRANCH:-main}/protection/required_status_checks" \
    --jq '([.contexts[]?] + [.checks[]?.context]) | unique' 2>/dev/null || true)"
  if [ -z "$REQ_CHECKS_JSON" ] || [ "$REQ_CHECKS_JSON" = "null" ]; then
    if [ -n "${REQUIRED_CHECKS:-}" ]; then
      REQ_CHECKS_JSON="$(jq -R 'split(",")' <<<"$REQUIRED_CHECKS")"
      CHECKS_SOURCE="REQUIRED_CHECKS fallback"
    else
      # P1-4: no declared gates, no branch protection, no REQUIRED_CHECKS. In a
      # real (binding) run this is a BLOCK, decided below — "couldn't verify"
      # must not merge. Report-only runs keep the loud NOTICE and proceed vacuously.
      echo "merge-gate: NOTICE — policy.gates.required undeclared, branch protection required-checks unreadable, and REQUIRED_CHECKS unset; check verification is vacuous this run." >&2
      CHECKS_SOURCE="UNKNOWN (blocking)"
      REQ_CHECKS_JSON='[]'
    fi
  fi
fi

# Required trailers (design §7): the worker's internal specialists whose approvals
# become required Reviewed-By trailers from Phase 2, plus one panel trailer per
# review seat currently in "binding" mode (none while in shadow). test-writer is
# advisory, not required.
REQ_TRAILERS_JSON='["Reviewed-By: security-auditor","Reviewed-By: bug-finder","Reviewed-By: code-reviewer"]'
for seat in review-correctness review-security; do
  mode="$(pget "seats.${seat}.mode" || true)"
  if [ "$mode" = "binding" ]; then
    # Prefer the trailer the FRESH panel actually recorded for this seat: its
    # vendor half may be a fallback vendor (e.g. review-security prefers google
    # but ran on openai). Absent a fresh approval for the seat, require the
    # vendors.0 naming — which no source satisfies, so the gate BLOCKS. A binding
    # seat with no fresh APPROVE must never merge (failure default, §7).
    seat_trailer="$(jq -r --arg s "$seat" '.[] | select(endswith("/" + $s))' <<<"$EXTRA_TRAILERS_JSON" 2>/dev/null | head -1 || true)"
    if [ -z "$seat_trailer" ]; then
      vendor="$(pget "seats.${seat}.vendors.0" || echo '?')"
      seat_trailer="Reviewed-By: ${vendor}/${seat}"
    fi
    REQ_TRAILERS_JSON="$(jq --arg t "$seat_trailer" '. + [$t]' <<<"$REQ_TRAILERS_JSON")"
  fi
done

# Final guard: --argjson demands valid JSON. If any derivation produced a
# non-array (empty string, "null", an error), fall back to an empty array so the
# gate reports rather than crashes.
jq -e 'type == "array"' <<<"$REQ_CHECKS_JSON"     >/dev/null 2>&1 || REQ_CHECKS_JSON='[]'
jq -e 'type == "array"' <<<"$REQ_TRAILERS_JSON"   >/dev/null 2>&1 || REQ_TRAILERS_JSON='[]'
jq -e 'type == "array"' <<<"$EXTRA_TRAILERS_JSON" >/dev/null 2>&1 || EXTRA_TRAILERS_JSON='[]'

# ---- Assemble the gathered.json the pure core reads -------------------------
jq -n \
  --slurpfile pr "$WORK/pr.json" \
  --slurpfile checks "$WORK/checks.json" \
  --argjson reqChecks "$REQ_CHECKS_JSON" \
  --argjson reqTrailers "$REQ_TRAILERS_JSON" \
  --argjson extraTrailers "$EXTRA_TRAILERS_JSON" \
  '{
     summary: ($pr[0].body // ""),
     commits: [ $pr[0].commits[] | (.messageHeadline + "\n\n" + (.messageBody // "")) ],
     checkRuns: $checks[0],
     requiredTrailers: $reqTrailers,
     requiredChecks: $reqChecks,
     extraTrailers: $extraTrailers
   }' > "$WORK/gathered.json"

# ---- Decide whether we may actually merge -----------------------------------
DRY=1
if [ "$EXECUTE" = "1" ] && [ "$ENFORCE" = "binding" ]; then
  DRY=0
elif [ "$EXECUTE" = "1" ]; then
  echo "merge-gate: --execute requested but enforcement.mode=${ENFORCE} (not binding) — staying report-only. Flip policy to arm real merges." >&2
fi

# P1-4: surface where the required-checks list came from on every run, so shadow
# calibration sees it. In a real (binding) run an UNKNOWN source is a hard BLOCK —
# "couldn't verify CI" must never merge (design §7). Printed to stdout so it lands
# in the posted report.
echo "Required checks source: ${CHECKS_SOURCE}"
if [ "$DRY" = "0" ] && [ "$CHECKS_SOURCE" = "UNKNOWN (blocking)" ]; then
  echo "merge-gate: BLOCK — required checks unknown (branch protection unreadable and REQUIRED_CHECKS unset)."
  exit 30
fi

REPORT_FLAG=()
[ "$DRY" = "1" ] && REPORT_FLAG=(--report)

set +e
node "$SCRIPT_DIR/merge-gate.mjs" \
  --input "$WORK/gathered.json" \
  --out "$WORK/result.json" \
  --squash-body-out "$WORK/squash-body.txt" \
  "${REPORT_FLAG[@]}"
GATE_RC=$?
set -e

# Surface the machine-readable result for a caller (the a6 workflow posts it).
if [ -n "${MERGE_GATE_OUT:-}" ]; then cp "$WORK/result.json" "$MERGE_GATE_OUT"; fi
if [ -n "${MERGE_GATE_BODY_OUT:-}" ]; then cp "$WORK/squash-body.txt" "$MERGE_GATE_BODY_OUT"; fi

if [ "$DRY" = "1" ]; then
  # P1-3: a3 opens PRs as drafts and the gate refuses drafts, so a shadow
  # "WOULD MERGE" must not imply the PR is mergeable as-is. Say so explicitly.
  if [ "$(jq -r '.isDraft' "$WORK/pr.json")" = "true" ]; then
    echo "NOTE: PR is a draft; binding mode would mark it ready (gh pr ready) before merging."
  fi
  exit 0
fi

# Real merge path (enforcement=binding, --execute). Refuse anything unsafe.
if [ "$GATE_RC" != "0" ]; then
  echo "merge-gate: gate blocked (rc=$GATE_RC) — not merging." >&2
  exit "$GATE_RC"
fi
# P1-3: the gate is the single choke point, so it owns the undraft decision. a3
# opens draft PRs and nothing else marks them ready; a passing gate does it here
# (then re-reads pr.json) rather than scattering the decision across workflows.
if [ "$(jq -r '.isDraft' "$WORK/pr.json")" = "true" ]; then
  echo "merge-gate: PR #$PR is a draft and the gate passed — marking it ready before merging."
  gh pr ready "$PR"
  gh pr view "$PR" \
    --json number,title,body,headRefName,headRefOid,state,isDraft,commits \
    > "$WORK/pr.json"
fi
STATE="$(jq -r '.state' "$WORK/pr.json")"
DRAFT="$(jq -r '.isDraft' "$WORK/pr.json")"
if [ "$STATE" != "OPEN" ] || [ "$DRAFT" = "true" ]; then
  echo "merge-gate: PR #$PR is not an open non-draft PR (state=$STATE draft=$DRAFT) — not merging." >&2
  exit 1
fi
TITLE="$(jq -r '.title' "$WORK/pr.json")"
gh pr merge "$PR" --squash --subject "${TITLE} (#${PR})" --body-file "$WORK/squash-body.txt"
echo "merge-gate: merged PR #$PR (squash, trailers preserved)."
