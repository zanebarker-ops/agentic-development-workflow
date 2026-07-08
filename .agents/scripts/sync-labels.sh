#!/usr/bin/env bash
# Idempotently sync the label set from .github/labels.json to the repository.
# Run via the setup-labels.yml workflow (workflow_dispatch) or locally with a
# gh-authenticated shell. Deterministic: labels are code, not clicks.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LABELS_JSON="$SCRIPT_DIR/../../.github/labels.json"

[ -f "$LABELS_JSON" ] || { echo "sync-labels: $LABELS_JSON not found" >&2; exit 1; }
command -v gh >/dev/null || { echo "sync-labels: gh CLI required" >&2; exit 1; }

COUNT=$(jq length "$LABELS_JSON")
echo "sync-labels: syncing $COUNT labels"
for i in $(seq 0 $((COUNT - 1))); do
  NAME=$(jq -r ".[$i].name" "$LABELS_JSON")
  COLOR=$(jq -r ".[$i].color" "$LABELS_JSON")
  DESC=$(jq -r ".[$i].description" "$LABELS_JSON")
  gh label create "$NAME" --color "$COLOR" --description "$DESC" --force
  echo "  ok: $NAME"
done
echo "sync-labels: done"
