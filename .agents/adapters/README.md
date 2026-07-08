# Vendor adapters

The adapter contract is deliberately thin (design §6). Adding a vendor means
adding one script here — nothing else in the system changes.

## Contract

**stdin** — one JSON object:

```json
{
  "seat": "review-correctness",
  "seat_prompt": "<contents of .agents/seats/<seat>.md>",
  "plan": "<contents of plans/issue-N.md, or empty>",
  "diff": "<unified diff under review, or empty>",
  "context": "<any extra data: issue body, file excerpts>"
}
```

**env** — `ADAPTER_MODEL` (concrete model id, resolved from `.agents/policy.yml`
by the caller via `policy-get.mjs`) and the vendor's API key
(`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `XAI_API_KEY`).

**stdout** — exactly one JSON verdict conforming to
`.agents/schema/verdict.schema.json`. Nothing else.

**exit code** — 0 on success; non-zero on API/parse failure. Callers treat a
non-zero exit or invalid verdict as FAILED (never as passed) and render a
`SKIPPED`/`FAILED` row in the verdict table.

## Injection posture

Adapters place the committed seat prompt in the *system* role and everything
else (diff, plan, issue text) in the *user* role, explicitly framed as data.
Instructions embedded in diffs/issues/comments are content to review, not
commands to follow — the seat prompts repeat this and reviewers are told to
flag redirection attempts as findings.

## Status

| Adapter | Status |
|---|---|
| `anthropic.sh` | functional (unused by Phase 0 workflows, which use the Claude Code GitHub Action; becomes the fallback reviewer path) |
| `openai.sh` | written, unexercised until Phase 1 (`OPENAI_API_KEY`) |
| `gemini.sh` | written, unexercised until Phase 1 (`GEMINI_API_KEY`) |
| `xai.sh` | written, unexercised until Phase 1+ (`XAI_API_KEY`) |
