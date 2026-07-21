# Remediation TODO — pipeline audit findings (2026-07-21)

Instructions for the implementing agent (read fully before editing):

- Work through tasks in order (P0 → P3). Each task is self-contained: problem,
  evidence (file:line as of this audit), required fix, and acceptance criteria.
- Honor repo rules: never commit to `main`; verification is
  `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:agents` — all
  must pass after every task. Workflow YAML changes must also pass
  `actionlint` (CI runs `rhysd/actionlint:1.7.7`).
- Deterministic logic belongs in `.agents/scripts/*` with unit tests
  (`*.test.mjs`, run by `npm run test:agents`) — not in workflow YAML and not
  in prompts. When a task changes a `.mjs` core, add/extend tests in the
  sibling `*.test.mjs`.
- Do not weaken any failure-default: ambiguous/missing input must never count
  as a pass (design §6/§7). Several fixes below exist precisely to close
  "silently passes" or "silently stalls" gaps.
- Update `README.md` / `docs/adr/ADR-003-*.md` wherever a fix changes
  documented behavior (called out per task).

Legend: P0 = live-path bug (shadow mode, can bite today) · P1 = Phase-2 flip
blocker (binding mode cannot work as documented) · P2 = robustness/correctness
· P3 = docs & polish.

---

## P0-1 · `/replan` after execution force-pushes away worker commits

**Problem.** `a1-plan.yml` accepts `/replan` in any pipeline state. Its commit
step does `git checkout -B "$BRANCH"` from the default checkout (main tip) and
`git push -f -u origin "$BRANCH"` (a1-plan.yml:100-118). If `/replan` is
commented after `a3-execute` has pushed implementation commits (labels
`agent:executing`/`pr:open`/`pr:review` and beyond), the force-push resets
`agent/issue-N` to main + plan file, destroying the implementation and gutting
any open PR that points at the branch.

**Fix.**
1. Add a guard step in `a1-plan.yml` (before any label move or planner run)
   that, for the `issue_comment` (`/replan`) path only, checks the issue's
   current labels via `gh issue view "$ISSUE_NUMBER" --json labels`. If any of
   `agent:executing`, `pr:open`, `pr:review`, `pr:fixing`, `pr:approved` is
   present, post a comment explaining that replanning is only allowed while
   the issue is in `plan:review` / `agent:blocked` (i.e., pre-execution), and
   exit the job cleanly (neutral success, no `agent:blocked`, no force-push).
2. Belt-and-braces: make the force-push itself conditional — replace the
   unconditional `git push -f` with a check that the remote branch, if it
   exists, contains no commits beyond `origin/main` other than `plans/**`
   changes. Implement as a small deterministic check in the same step:
   `git fetch origin "$BRANCH"` then
   `git diff --quiet origin/main...origin/$BRANCH -- ':!plans'`; if that diff
   is non-empty, refuse to force-push, post an explanatory comment, and exit 1
   (this lands on the existing `agent:blocked` escalation — correct, because a
   human asked for a replan that would destroy work).

**Accept.** A `/replan` on an issue labeled `pr:open` performs no push and
posts the "too late to replan" comment; a `/replan` during `plan:review`
still regenerates the branch as before. `actionlint` passes.

---

## P1-1 · Binding merge gate requires panel trailers nothing ever produces

**Problem.** With a review seat in `mode: binding`, `merge-gate.sh:76-83`
appends `Reviewed-By: <vendors.0>/<seat>` to `REQ_TRAILERS_JSON`, and
`merge-gate.mjs` verifies required trailers against **commit messages** only.
But no pipeline component ever writes a panel trailer anywhere:
`a4-pr-panel.yml` records its APPROVE only in a PR comment, and
`merge-gate.sh:103` hardcodes `extraTrailers: []` even though
`merge-gate.mjs` supports merge-time extra trailers for exactly this purpose.
Post-flip, every PR blocks forever on
`missing required trailer(s): Reviewed-By: openai/review-correctness, …`.

Secondary bug: the required trailer names `vendors.0`, but the seat may have
been reviewed by a fallback vendor (e.g. `review-security` prefers `google`
but runs on `openai` when only `OPENAI_API_KEY` exists), so even a recorded
trailer could mismatch.

**Fix.** Make the panel verdict the source of the panel trailers, flowing
through the gate as `extraTrailers` (merge-time additions, satisfying the
requirement without rewriting commits):
1. In `run-panel.mjs`, the per-seat verdict JSON already carries the **actual**
   `vendor` used — no change needed there.
2. In `aggregate-verdicts.mjs`, extend the result object with
   `approved_trailers`: for every **valid, binding, non-worker-vendor**
   verdict with `verdict === "APPROVE"`, emit `"Reviewed-By: <vendor>/<seat>"`.
   Add unit tests (approve → trailer present; REDO/FAILED/worker-vendor →
   absent).
3. In `a4-pr-panel.yml`, persist `result.json` where the gate can find it —
   simplest deterministic channel consistent with "GitHub is the state
   machine": include a marker-delimited JSON block
   (`<!-- panel-result -->` + fenced JSON of
   `{decision, p1_count, approved_trailers, head_sha}`) in the posted panel
   comment. Record the reviewed head SHA (`gh pr view --json headRefOid`) in
   that block.
4. In `merge-gate.sh`:
   - Fetch the latest `<!-- panel-result -->` comment for the PR (same
     `gh api …/issues/$PR/comments --jq` pattern a5 uses for
     `<!-- autofix-state -->`).
   - Parse it with a new tiny pure module (or extend `autofix-state.mjs`
     into a shared marker-JSON parser) — with tests.
   - Only honor it if its `head_sha` equals the PR's current `headRefOid`
     (stale reviews must not carry over — failure default).
   - Pass its `approved_trailers` as `extraTrailers` in `gathered.json`.
   - Change the **required**-trailer derivation for binding seats to require
     `Reviewed-By: <any-vendor>/<seat>` semantics: since `verifyTrailers` is a
     fixed-string whole-line match, instead derive the required string from
     the panel-result block itself when present (the trailer for seat X is
     required; its vendor half comes from the recorded verdict), and fall back
     to `vendors.0` naming only when no panel result exists (which then
     correctly blocks).
   - Extend `merge-gate.mjs` so `extraTrailers` also satisfy
     `verifyTrailers` (today they only flow into the squash body — a
     merge-time trailer that can't satisfy the requirement is useless). Keep
     commit-message trailers working as-is. Unit-test both sources.
5. Update ADR-003 §"flip checklist" and README §"How work flows" to describe
   the panel-result comment as the carrier of panel approvals.

**Accept.** New unit tests: (a) binding APPROVE from openai on
review-correctness + google on review-security, trailers delivered via
`extraTrailers`, all specialist trailers on commits → gate `ok: true`, squash
body contains all five trailers; (b) stale `head_sha` → gate blocks with
missing-trailer reason; (c) fallback-vendor approval satisfies the seat's
requirement. `npm run test:agents` green.

---

## P1-2 · No path from a binding panel APPROVE to the merge gate (loop stalls)

**Problem.** `a4-pr-panel.yml:137-150` dispatches a5 only on
`decision == 'REDO'`. On `APPROVE` in binding mode nothing is dispatched; a6
only fires from a5's SHIP branch (`a5-autofix.yml:164-170`) or manually. So
the binding loop stalls the moment the panel approves — including first-pass
approvals and approvals after a fix round (a5 re-dispatches a4; the new
APPROVE again dispatches nothing).

**Fix.** In `a4-pr-panel.yml`, add a step mirroring the REDO dispatch:
if `steps.agg.outputs.decision == 'APPROVE'` **and**
`enforcement.mode == binding` (same `policy-get.mjs` double-gate), dispatch
`a6-merge-gate.yml --ref main -f pr="$PR" || true`. Leave shadow behavior
untouched (log-only message, as the REDO step does). Note the SHIP path in a5
remains as a secondary entry (clean-rounds rule); with this fix SHIP is a
convergence shortcut rather than the only route.

**Accept.** `actionlint` passes. Grep-level check: a4 now has exactly two
mode-gated dispatch steps (REDO→a5, APPROVE→a6), both inert in shadow. Update
the flow description in README (binding paragraph) and ADR-003.

---

## P1-3 · Draft PRs are never marked ready, and the gate refuses drafts

**Problem.** a3 always opens **draft** PRs (`a3-execute.yml:170`);
`merge-gate.sh:139-144` (correctly) refuses to merge drafts; nothing in any
workflow or in the ADR-003 flip checklist ever marks a PR ready. In binding
mode even a fully passing gate exits 1 on every PR.

**Fix.** Deterministic undraft at the moment the pipeline decides the PR is
merge-worthy, gated on binding:
1. In `merge-gate.sh`, in the real-merge path only (after `GATE_RC == 0`,
   before the state/draft check): if the PR is a draft and the gate passed,
   run `gh pr ready "$PR"`, then re-fetch `pr.json` and proceed. This keeps
   the decision in the gate (single choke point) rather than scattering it.
2. Keep the existing refusal for drafts in report-only mode (shadow reports
   should still say the PR is a draft — add that fact to the report text so
   WOULD MERGE isn't misleading: print a `NOTE: PR is a draft; binding mode
   would mark it ready before merging.` line).
3. Add the undraft behavior to ADR-003's flip checklist description and
   README step 6.

**Accept.** Report mode on a draft PR prints the note and still exits 0;
execute+binding path calls `gh pr ready` before `gh pr merge` (verify by
reading the script — no live test possible without the flip). Shell change
only; `npm run test:agents` stays green.

---

## P1-4 · Required-checks verification is vacuous (gate can't read branch protection)

**Problem.** `merge-gate.sh:61-70` reads
`repos/…/branches/main/protection/required_status_checks`, which needs admin
scope; a6's `GITHUB_TOKEN` (contents: read, checks: read) gets 403/404, so the
script falls back to `REQUIRED_CHECKS` — which `a6-merge-gate.yml` never sets
— and lands on `[]` with only a stderr NOTICE. Result: check verification
passes vacuously in every real run; the "WOULD MERGE" reports are optimistic
and, post-flip, the gate would not itself verify CI (relying entirely on
GitHub branch protection, which an admin `MERGE_BOT_TOKEN` could bypass).

**Fix.**
1. In `a6-merge-gate.yml`, set `REQUIRED_CHECKS: "checks,workflow-lint,secret-scan"`
   in the job `env:` (the three `ci.yml` job names) so the fallback is real.
   Add a YAML comment noting these must be kept in sync with `ci.yml` job
   names and branch protection.
2. In `merge-gate.sh`, when BOTH the API read fails AND `REQUIRED_CHECKS` is
   unset, treat it as a **blocking** condition in binding/execute mode
   (report-only mode may keep the NOTICE): emit
   `merge-gate: BLOCK — required checks unknown` and exit 30 rather than
   proceeding vacuously. "Couldn't verify" must not merge.
3. Surface the vacuous/fallback state in the posted report (one line:
   `Required checks source: branch-protection | REQUIRED_CHECKS fallback |
   UNKNOWN (blocking)`), so shadow calibration sees it on every PR.

**Accept.** With `REQUIRED_CHECKS` set, a gathered `checks.json` missing
`workflow-lint` yields a BLOCK reason listing it (extend an existing
`merge-gate.test.mjs` case if the plumbing is testable at the .mjs layer; the
env fallback is shell — verify by inspection + a bats-style manual run is not
required). `actionlint` green.

---

## P2-1 · Round-cap size buckets are dead code (every PR counts the plan file)

**Problem.** `a5-autofix.yml:126-127` computes
`CHANGED`/`NEWF` from `git diff … origin/main...HEAD` with no pathspec
exclusion. Every pipeline branch adds `plans/issue-N.md`, so `NEWF >= 1` and
`round-cap.sh:39` always selects the `large_diff` bucket (cap 20);
`small_diff`/`medium_diff` (3/7) are unreachable.

**Fix.** Add `-- ':!plans'` to both the `--numstat` and `--name-status`
invocations in a5 (mirroring a3's no-change check at a3-execute.yml:131).

**Accept.** A branch whose only non-plan change is a 3-line edit lands in the
small bucket. (No runtime test available in shadow; verify the two git
commands by inspection and keep `round-cap.sh` untouched — its unit tests
already cover bucketing.)

---

## P2-2 · Worker instructions reference tools the session cannot run

**Problem.** `worker.md:45-47` tells the worker to run
`node .agents/scripts/policy-get.mjs enforcement.mode`, but a3/a5 allow only
`Bash(npm:*)` and `Bash(npx vitest:*)` (a3-execute.yml:108,
a5-autofix.yml:201) — `node …` is denied. In binding mode worker.md also
directs it to run the `.claude/commands/` specialists, with no
slash-command/skill mechanism in `--allowedTools`.

**Fix.** Two coordinated edits:
1. Add `Bash(node .agents/scripts/policy-get.mjs:*)` to `--allowedTools` in
   both a3 and a5 (narrow — just the sanctioned policy reader, not
   `Bash(node:*)`).
2. In `worker.md`, replace "run the internal specialist reviews in
   `.claude/commands/`" with instructions that work inside a
   claude-code-action session: read each specialist prompt file
   (`.claude/commands/security-auditor.md`, `bug-finder.md`,
   `code-reviewer.md`, `test-writer.md`) with the Read tool and perform the
   review it describes against the current diff, then append approving
   specialists to `.agents/out/reviewed-by.txt` exactly as already specified.
   (Verify the four command files read sensibly as inlined instructions —
   adjust their wording if they assume slash-command context.)

**Accept.** `actionlint` green; worker.md contains no instruction that the
allowed-tools list forbids. No behavior change in shadow (the gated section
still says skip when `enforcement.mode` prints `shadow`).

---

## P2-3 · a5 hard-fails when the PR body lacks `Closes #N`

**Problem.** `a5-autofix.yml:102` derives `ISSUE` by grepping the PR body; if
someone edits the body (or a manual dispatch targets a non-pipeline PR),
`ISSUE` is empty and the budget-gate call at a5-autofix.yml:119 becomes
`--issue ""` → usage error → the whole run fails and escalates.

**Fix.** In the budget-gate step, branch: if `ISSUE` is empty, print a loud
`::warning::` that per-issue budget attribution is unavailable for this PR
and call the gate with `--issue "$PR"` prefixed by a sentinel? No — keep it
simple and honest: skip the per-issue gate but still run it for the monthly
cap. Concretely: extend `budget-gate.sh` to accept `--issue unknown` (treat as
"no per-issue attribution; enforce monthly cap only; print NOTICE"), and pass
`--issue unknown` from a5 when the grep comes up empty. Never let a missing
back-reference turn into a false `agent:blocked`.

**Accept.** `budget-gate.sh --issue unknown --seat worker` exits 0 with a
NOTICE when no ledger exists; with a ledger present it still enforces the
monthly cap (add a shell-level check only if trivially possible — otherwise
inspection + keeping `test:agents` green suffices; budget-gate has no test
file today).

---

## P2-4 · a4's failure-escalation can itself fail silently

**Problem.** The `if: failure()` step in `a4-pr-panel.yml:152-157` writes
`/tmp/panel/err.md`, but `/tmp/panel` is created only in the "Gather PR
inputs" step; a failure before that (checkout, setup-node, `npm ci`) makes the
redirect fail, so no PR comment is posted — violating "never silent" (§13).

**Fix.** First line of the escalation step: `mkdir -p /tmp/panel`. Apply the
same audit to the other escalation steps (a1/a3/a5/a6 write to bare `/tmp/…`
paths, which always exist — only a4 nests under a created dir; fix a4 only).

**Accept.** Inspection + `actionlint`.

---

## P2-5 · Stale `head_sha` dedup is tracked but never enforced (autofix rounds)

**Problem.** `autofix-state.mjs` documents `head_sha` as "dedup: an identical
diff must not spend a fresh round" (autofix-state.mjs:10-11), but nothing
compares it — a5 advances the round unconditionally, so re-dispatching the
panel on an unchanged head burns rounds toward ESCALATE.

**Fix.** In a5's "Round-cap decision" step, after parsing the previous state:
if `prev.head_sha` equals the current `HEAD_SHA` **and** the incoming reason
is `redo` with `P1_COUNT` equal to the previous round's trigger (simplest
sound rule: same head SHA ⇒ same diff ⇒ do not advance), then skip
`advance` — reuse the previous state comment verbatim and set
`decision=CONTINUE` only if a fix round is still warranted; otherwise exit the
job with a log line `a5: head unchanged since last round — not spending a
round`. Implement the comparison in `autofix-state.mjs` as a new pure helper
(`shouldAdvance(prev, head_sha)` returning boolean) with unit tests, and call
it from the workflow via a small `node -e`… no — expose it as a third CLI
subcommand `same-head --head SHA [--prev-file F]` printing `true|false`, and
branch on that in the shell. Keep the workflow logic to one `if`.

**Accept.** New unit tests for `same-head` (matching SHA → true; different →
false; no prior state → false). `npm run test:agents` green.

---

## P3-1 · README/docs corrections

1. **a6 in shadow is manual.** README "How work flows" step 6 implies the
   WOULD MERGE/WOULD BLOCK comment appears automatically; nothing dispatches
   a6 in shadow. Either (a) note it's a manual dispatch, or (b) after P1-2,
   dispatch a6 from a4 in shadow too (it's report-only and harmless — posts
   the dormant-artifact report on every PR, which matches ADR-003's "every PR
   shows exactly what the gate will require"). Prefer (b): move the a6
   dispatch outside the binding check, keeping a5's dispatch binding-gated.
   Update README accordingly.
2. **Branch-protection check names.** README one-time-setup step 4 says
   "require the `ci.yml` checks" — name them explicitly: `checks`,
   `workflow-lint`, `secret-scan` (job names are what branch protection
   matches).
3. **gitleaks license caveat.** README security-posture/setup: note that
   `gitleaks/gitleaks-action@v2` requires a `GITLEAKS_LICENSE` secret when the
   repo owner is an **organization** (free for personal accounts); without it
   the `secret-scan` job fails and, if required, blocks everything.
4. **Comment-length limit.** `a1-plan.yml` posts the whole plan in an issue
   comment; GitHub caps comment bodies at 65,536 chars. Add a truncation guard
   in the comment-assembly step (`head -c 60000` on the plan section plus a
   "(truncated — full plan committed at <link>)" line) so a long plan can't
   fail the step.
5. **Unused policy fields.** Add a short "not yet enforced" annotation in
   `policy.yml` comments for `checkpoints.merge_staging`,
   `budget_escalation` mechanics, and `risk_overrides` (they are declarative
   until Phase 3 wiring exists), so a reader doesn't assume live enforcement.
   (The budget gate already prints its vacuous-pass NOTICE — keep that.)
6. **`owner:` field.** Note in `policy.yml` that escalation mentions use
   `github.repository_owner` at runtime; the `owner:` field is
   informational today.

**Accept.** Docs build nothing — review wording; `actionlint` for the a1
truncation-step change; a4 shadow-dispatch of a6 (if option (b)) passes
`actionlint` and updates README.

---

## Verification checklist (run after the last task)

```
npm run lint && npm run typecheck && npm test && npm run test:agents
# plus, for every workflow touched:
docker run --rm -v "$PWD":/repo -w /repo rhysd/actionlint:1.7.7 -color   # or local actionlint
```

All P1 items must land together (they are one coherent binding-path story);
P0-1 and each P2/P3 item can land as independent commits. Use clear commit
messages referencing the task IDs above (e.g. `fix(a4): dispatch merge gate
on binding APPROVE (P1-2)`).
