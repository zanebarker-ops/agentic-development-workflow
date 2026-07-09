#!/usr/bin/env bash
# Stub review adapter — a deterministic, canned verdict that needs NO API key.
# It lets the whole panel path (driver -> adapter contract -> aggregator ->
# advisory comment) run end-to-end in shadow before any paid vendor key exists.
# The driver only reaches for it when a seat's vendors all lack a key AND
# PANEL_STUB is set; a real key swaps it out with zero code change.
#
# stdin: {seat, seat_prompt, plan, diff, context}  (same contract as real adapters)
# env:   STUB_VENDOR (required: openai|google|xai — never anthropic, the worker
#        vendor the aggregator would ignore), ADAPTER_MODEL (optional),
#        STUB_VERDICT (optional: APPROVE|REDO, default APPROVE)
# stdout: one verdict JSON matching .agents/schema/verdict.schema.json
set -euo pipefail
: "${STUB_VENDOR:?missing}"

INPUT=$(cat)
SEAT=$(jq -r .seat <<<"$INPUT")
MODEL="${ADAPTER_MODEL:-stub-1}"
VERDICT="${STUB_VERDICT:-APPROVE}"

# Trivial deterministic signal so the canned verdict demonstrably read its
# input: count added/removed lines in the diff it was handed.
LINES=$(jq -r '.diff' <<<"$INPUT" | grep -Ec '^[+-]' || true)

jq -n --arg seat "$SEAT" --arg vendor "$STUB_VENDOR" --arg model "$MODEL" \
      --arg verdict "$VERDICT" --arg lines "$LINES" '{
  seat: $seat,
  vendor: $vendor,
  model: $model,
  verdict: $verdict,
  severity: "none",
  findings: [],
  summary: ("STUB verdict — no \($vendor) API key is configured. Read a diff of ~\($lines) changed line(s). This is a deterministic placeholder that proves the panel runs end-to-end in shadow; add a real \($vendor) key and this seat produces a genuine review with no code change.")
}'
