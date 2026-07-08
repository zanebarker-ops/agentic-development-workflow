#!/usr/bin/env bash
# Merge gate (design §7): verify required Reviewed-By trailers and binding
# checks, then build a squash body that PRESERVES all trailers (squash merges
# otherwise strip them — field lesson).
#
# PHASE 0 STATUS: interface-complete stub, deliberately disabled. Merging is
# fully manual until Phase 2, when this script gains:
#   * trailer verification (fixed-string whole-line match)
#   * binding check-run verification against the PR head SHA
#   * squash-body construction that re-appends every Reviewed-By trailer
#   * execution under the dedicated merge-bot identity (the only identity
#     with merge rights)
#
# Exiting non-zero here is intentional: nothing may call this in Phase 0 and
# accidentally merge.
set -euo pipefail
echo "merge-gate: not enabled until Phase 2 — merging is manual in Phase 0/1." >&2
exit 2
