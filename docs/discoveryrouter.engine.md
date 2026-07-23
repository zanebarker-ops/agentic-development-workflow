# Discovery Router — Engine Spec (`agentic-development-workflow`)

**Scope:** engine core. Generic, repo-agnostic. No knowledge of any consuming app (no
database, no framework, no worktrees). Repo-specific behavior attaches only through the
**overlay contract** in §11 — never by editing engine code.

**Placement:**
```
.agents/scripts/route-discoveries.mjs   (+ .test.mjs)   — deterministic decision core
.agents/scripts/file-discoveries.sh                     — gh orchestrator (only GitHub writer)
.agents/schema/discovery.schema.json                    — discoveries.ndjson record shape
.agents/seats/worker.md                                 — + "Discovery Protocol" section
.agents/policy.yml                                      — + discoveries.* keys
.github/workflows/a3-execute.yml                        — + router→filer sequence
```

---

## 1. Purpose

While the worker implements one approved plan it will notice other problems — a bug in an
adjacent file, a missing test, a security smell. The router turns each noticed problem into a
**deterministic routing decision** so scope never creeps and nothing is lost:

- **Small, in-scope, safe** → fixed inline in the current PR.
- **Big / out-of-scope / unsafe** → filed as a **new** deduplicated child issue, worked later.
- **Force-routed categories** → escalated to a human.

**Every discovery becomes a tracked GitHub issue.** Size/scope decides only *where the fix
lands*, never *whether it is tracked*.

**Trust invariant (why this is a script, not a prompt):**
> The worker may *notice* and *describe* a problem. It may **not** decide whether that problem
> modifies the current PR's scope. That decision is deterministic code, from the plan's declared
> scope + policy caps. The model doesn't get to argue past the boundary.

---

## 2. Lanes

| Lane | Trigger | GH issue | Fix lands in | Isolation |
|---|---|---|---|---|
| **Implementation** | Blocker inside the plan's own files, required to complete it | No — it's the parent issue's work | Parent branch | — |
| **Inline** | Separable defect, in a plan-scoped file, small, safe category | **Yes**, `Closes`d by the parent PR | **Parent PR** | resolved-in-parent (overlay decides bookkeeping) |
| **Follow-up** | Big, out-of-scope, unsafe category, or over budget | **Yes** | **Own PR** | own branch (overlay may add worktree/memory) |
| **Escalate** | `force_route` match (repo-declared) | **Yes**, `agent:blocked` + owner | Human decides | — |

---

## 3. Data contract — `.agents/out/discoveries.ndjson`

Worker appends one JSON object per noticed problem. **Data, not a decision.** Schema in
`.agents/schema/discovery.schema.json`:

```json
{
  "id": "worker-generated-slug",
  "title": "short imperative title",
  "description": "one paragraph incl. reproduction",
  "file": "src/foo.ts",             // repo-relative ONLY (never an absolute/sibling path)
  "line": 42,
  "category": "bug",                // bug | test-gap | docs | security | schema | refactor | data-loss
  "severity": "P2",                 // P1 | P2 | P3
  "estimated_lines": 6,
  "proposed_disposition": "fix_inline",  // fix_inline | file_followup  (advisory; router may override)
  "evidence": "why in/out of scope",
  "suggested_labels": ["bug"]
}
```

---

## 4. Routing algorithm — `.agents/scripts/route-discoveries.mjs`

**Inputs:** `discoveries.ndjson`, the plan (`plans/issue-N.md` → `Scope` + `Affected files` +
`Blast radius`), the real changed-file set (`git diff --name-only`), `policy.yml`.

**Per-discovery decision (first match wins):**

```
1. category/severity ∈ policy.discoveries.force_route   → ESCALATE
2. file ∉ (plan.affected_files ∪ changed_files)         → FOLLOWUP   (out of scope)
3. category ∉ inline.allowed_categories                 → FOLLOWUP
4. estimated_lines > inline.max_fix_lines               → FOLLOWUP   (too big)
5. inline_count ≥ inline.max_inline_fixes
   OR inline_lines + est > plan.blast_radius_lines      → FOLLOWUP + flag plan_underscoped
6. else                                                 → INLINE
```

After the loop: if `plan_underscoped` and cumulative would-be inline work crosses
`round_caps.hard_cap` → emit `.agents/out/scope-change.md` → `agent:blocked` (re-plan).

**Output:** `.agents/out/discovery-plan.json` (fully explained verdict):
```json
{ "inline":[{ "id","file","reason" }],
  "followup":[{ "id","reason","dedup_key" }],
  "escalate":[{ "id","reason" }],
  "budget":{ "inline_count","inline_lines","blast_radius_lines" } }
```

The router touches no code and no GitHub — it only decides. Three independent inline ceilings
(category filter, per-fix size, count/blast-radius) mean no single loosened knob reopens the
mega-PR door.

---

## 5. Filer — `.agents/scripts/file-discoveries.sh` (only GitHub writer)

Runs **after** merge-safe CI gates, so a failing run never litters child issues.

**Every** entry (inline, followup, escalate) gets an issue. Dedup for all:
`dedup_key = sha1(basename(file) + "|" + sort(top-5 title keyword tokens))`; search open issues
labelled `agent:found` for `discovery-key: <key>` → match links/comments instead of re-filing.

- **Inline:** create issue (`agent:found`, `resolved:inline`, size/category labels, body markers
  `Parent: #N`, `Fixed-in-PR: #M`, `discovery-key`). Parent PR body gets `Closes #<issue>`.
- **Follow-up:** create issue (`agent:found`; add `agent:queued` iff `followup.auto_queue`), body
  markers `Parent: #N`, `discovery-depth: <parent+1>`, `Files: a,b`, `discovery-key`.
- **Escalate:** create issue `agent:blocked` + owner mention.

Then post the **rollup comment** on the origin PR (verbose history — every item is an issue):
```
### 🔎 Discoveries from this run  (every item is a tracked issue)
Fixed inline — closed by this PR:  ✅ #125 … → Closes #125
Filed as follow-ups — own PR:      📋 #124 (queued) · ⏸️ #126 (held: per-run cap)
Duplicates:                        🔁 #98 (linked)
Escalated:                         🚨 #127 (agent:blocked)
_Queued 1, held 1 (cap 5), escalated 1._
```

**Body markers are the state store** — `Parent`, `discovery-depth`, `Files`, `discovery-key`.
The dispatcher and janitor read them; no separate DB.

---

## 5a. Cascade governor (required when `auto_queue: true`)

- `max_auto_queued_per_run` — at most N children auto-queued per run; overflow filed **held**.
- `cascade_depth` — child inherits `discovery-depth = parent+1`; at `depth ≥ cascade_depth`,
  discoveries are filed **held**, never auto-queued. Stops discovery→discovery chains from
  running forever. Both are reported in the rollup, never silent.

---

## 6. Sequencing in `a3-execute.yml`

```
1. Worker implements the APPROVED PLAN ONLY; emits discoveries.ndjson (no discovered fixes yet).
2. route-discoveries.mjs → discovery-plan.json          (deterministic; no side effects)
3. escalate[] non-empty → agent:blocked + owner, stop.
4. Bounded inline pass: worker applies ONLY discovery-plan.inline[].
   Re-measure real diff; overflow vs estimate → revert that hunk, reroute to followup. (backstop)
5. Required CI gates (policy.gates.required) all pass.
6. Commit + push + open draft PR.
7. file-discoveries.sh → issues + rollup comment.
8. [overlay hook, §11] → repo-specific post-file bookkeeping.
9. Dispatch panel + CI as today.
```

The deterministic router sits *between* noticing (step 1) and fixing (step 4): the worker is
never asked to apply an out-of-scope change.

---

## 7. `policy.yml` keys

```yaml
discoveries:
  mode: shadow              # shadow = file + comment only, no inline apply; binding = full router
  always_file_issue: true   # EVERY discovery gets a tracked issue
  inline:
    allowed_categories: [bug, test-gap, docs]   # repos tune; NEVER unsafe categories
    max_inline_fixes: 3
    max_fix_lines: 15
    default_blast_radius_lines: 40   # fallback; the plan's own value wins
  followup:
    default_label: agent:found
    auto_queue: true
    max_auto_queued_per_run: 5
    cascade_depth: 2
    dedup: true
  force_route: []           # REPO-SUPPLIED (overlay). e.g. [{category: security, severity: P1}]
```

`discoveries.mode: shadow` files follow-ups and comments but applies **zero** inline fixes — run
it 5–10 PRs, calibrate, then flip to `binding`.

---

## 8. Worker seat — `.agents/seats/worker.md` addition

> While implementing the approved plan, append a record to `.agents/out/discoveries.ndjson` for
> each separable problem you notice (schema in the spec). **You do not decide where a discovery
> goes** — the router does. Never edit files outside the plan's Affected-files list to "quickly
> fix" something; describe it. When unsure, set `proposed_disposition: file_followup`. A blocker
> you must change to make the plan work is *implementation*, not a discovery — just do it. Use
> repo-relative paths only.

---

## 9. Tests — `.agents/scripts/route-discoveries.test.mjs`

`in-scope+bug+small→inline` · `out-of-scope→followup` (even if proposed inline) ·
`in-scope+security→followup` (category filter) · `security+P1→escalate` (force_route) ·
`estimated>max_fix_lines→followup` · `4th fix over count cap→followup+plan_underscoped` ·
`over blast radius→followup` · `crosses hard_cap→scope-change.md` · `same dedup_key→link, no new
issue` · `post-apply overflow→reroute+revert`.

---

## 11. The overlay contract (how a repo attaches its specifics)

The engine stays generic. A consuming repo injects behavior only through these seams — **the
router core is never edited:**

| Seam | Mechanism | Repo supplies |
|---|---|---|
| **What is force-escalated** | `policy.discoveries.force_route[]` | e.g. `{category: security, severity: P1}`, `{category: schema, destructive: true}` |
| **Which categories may go inline** | `policy.discoveries.inline.allowed_categories` | tune per repo |
| **Category → size/risk label map** | `policy.discoveries.label_map` (optional) | repo's label taxonomy |
| **What counts as an "unsafe/destructive" find** | optional CI gate the worker's category tagging feeds; or a repo classifier in `.agents/gates/` | repo's destructive-op detector |
| **Post-file bookkeeping** (step 8) | optional hook `.agents/hooks/discovery-post-file.sh` — engine calls it if present, passing `discovery-plan.json` | repo's memory/worktree/ticketing side-effects |
| **Isolation for follow-ups** | the repo's own worker overlay creates whatever isolation it wants (branch is enough for the engine) | e.g. worktrees, sandboxes |

**Rule:** if implementing a repo's discovery behavior requires editing anything under
`.agents/scripts/`, that's a coupling smell — it belongs behind one of these seams. A repo with
no special needs (a static site) supplies an empty `force_route` and no hook, and the router
works unchanged.

**Path safety:** discovery records and issue bodies use **repo-relative paths only**. This keeps
the filer's `gh issue create` from tripping any host repo's cross-worktree/​path guards, and is
correct hygiene regardless.

---

## 12. Rollout

1. Land router + tests in `discoveries.mode: shadow` (files issues, no inline apply). Watch classification.
2. Tune `allowed_categories`, caps, label map against the noise floor.
3. Flip `discoveries.mode: binding` — the bounded inline pass activates.
4. Consuming repos supply `force_route` + optional `discovery-post-file.sh`; the core is untouched.

---

*Engine-core spec. SafeGamer (and every other consumer) attaches via §11 — see the separate
`discovery-router.overlay.safegamer.md`. Honors: GitHub as state store, deterministic
enforcement over prompts, verdict artifacts, one policy dial, no repo coupling in core. 2026-07-23.*
