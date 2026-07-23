# Dispatcher — Build-Ready Spec (`agentic-development-workflow`)

**What it is:** the concurrency-managed *consumer* of the label state machine. The discovery
router (and humans) produce `agent:queued` issues; the dispatcher decides — deterministically —
which ones start *now*, how many run in parallel, and which follow-ups must wait for a parent.
It is the piece that turns "one issue at a time" into "a team of N working in parallel."

**Design fit (engine principles honored):**
- **GitHub is the state store** — no DB. Ready/held/in-flight are labels; parent links + files
  are issue-body markers. Nothing new to persist.
- **Deterministic core, thin orchestrator** — all decisions live in `dispatch.mjs` (pure, unit
  tested). `dispatch.sh` only gathers state and applies the plan. Same split as `merge-gate.mjs`/`.sh`.
- **One policy dial** — every cap/toggle reads from `policy.yml` via `policy-get.mjs`.
- **Event- and cron-driven** — wakes on label changes, PR close, and a cron heartbeat; no
  session, no terminal.
- **Never silent** — over-capacity, parent-waits, and drains are all reported to the run summary.

**Files this adds/edits:**
```
.agents/scripts/dispatch.mjs        (new, pure core + CLI)
.agents/scripts/dispatch.test.mjs   (new, node --test)
.agents/scripts/dispatch.sh         (new, gh orchestrator)
.github/workflows/a0-dispatch.yml   (new, scheduler)
.agents/policy.yml                  (edit: concurrency + drain keys)
.github/labels.json                 (edit: none required if agent:found/queued exist; see §6)
.github/workflows/a1-plan.yml       (edit: trigger → workflow_dispatch)
.github/workflows/a3-execute.yml    (edit: trigger → workflow_dispatch)
```

---

## 1. The model change (read this first)

Today `agent:queued` triggers `a1-plan` directly and `plan:approved` triggers `a3-execute`
directly — **no concurrency control**. The dispatcher becomes the single, capacity-aware entry
point in front of both:

| Before | After |
|---|---|
| label `agent:queued` → a1-plan fires | label `agent:queued` → **a0-dispatch** fires; it starts a1-plan **if capacity** |
| label `plan:approved` → a3-execute fires | label `plan:approved` → **a0-dispatch** fires; it starts a3-execute **if capacity** |

So `a1-plan` and `a3-execute` change from label-triggered to **`workflow_dispatch`-only**
(the dispatcher calls them). This is the only breaking wiring change, and it's small (§5).

**Claim safety:** the dispatcher removes `agent:queued` and adds the claim label
(`agent:planning`/`agent:executing`) *before* dispatching the child workflow, so the next tick
never re-picks it. Races between dispatch runs are prevented by the workflow's `concurrency:`
group (one dispatch executes at a time) plus a defensive re-read before each dispatch.

---

## 2. `.agents/scripts/dispatch.mjs` (pure core + CLI)

```js
// .agents/scripts/dispatch.mjs
// Pure, deterministic dispatch planner. No network, no side effects.
// Input: a snapshot of GitHub state + policy. Output: the actions to take this tick.
// The gh orchestrator (dispatch.sh) gathers the snapshot and applies the plan.

/**
 * @typedef {Object} Issue
 * @property {number}   number
 * @property {string[]} labels
 * @property {string}   priority    // 'P0'|'P1'|'P2'|'P3'  (default 'P2')
 * @property {string}   size        // 'S'|'M'|'L'          (default 'M')
 * @property {string}   createdAt   // ISO 8601
 * @property {number|null} parent   // parent issue number, or null
 * @property {number}   depth       // discovery-depth (0 = root)
 * @property {string[]} files       // target files (repo-relative); may be []
 *
 * @typedef {Object} ParentState
 * @property {number}   number
 * @property {'merged'|'open'|'closed'|'planning'|'unknown'} status
 * @property {string[]|null} diffFiles  // parent PR changed files, or null if unknown
 */

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
const SIZE_RANK = { S: 0, M: 1, L: 2 };

export function computeDispatchPlan(input = {}) {
  const {
    queued = [],       // Issue[] labelled agent:queued, not yet claimed
    heldPool = [],     // Issue[] labelled agent:found (held), not queued
    inFlightCount = 0, // issues currently executing
    parents = {},      // { [number]: ParentState }
    policy = {},
  } = input;

  const maxParallel  = num(policy?.concurrency?.max_parallel, 2);
  const drainEnabled = policy?.drain?.enabled !== false;
  const maxPromote   = num(policy?.drain?.max_promote_per_tick, maxParallel);
  const cascadeDepth = num(policy?.discoveries?.followup?.cascade_depth, 2);

  let capacity = Math.max(0, maxParallel - inFlightCount);

  const start = [];        // begin now (dispatch a1/a3)
  const promote = [];      // held -> queued (subset of `start`)
  const waitParent = [];   // deferred: parent overlap
  const overCapacity = []; // startable but no slot this tick
  const reasons = [];

  // 1. deterministic ordering
  const ordered = [...queued].sort(compareIssues);

  // 2. select startable within capacity
  for (const issue of ordered) {
    const gate = canStart(issue, parents);
    if (!gate.ok) { waitParent.push({ number: issue.number, reason: gate.reason }); continue; }
    if (capacity <= 0) { overCapacity.push({ number: issue.number, reason: 'at-capacity' }); continue; }
    start.push({ number: issue.number, action: actionFor(issue), wasHeld: false });
    capacity -= 1;
  }

  // 3. drain held pool into remaining capacity
  if (drainEnabled && capacity > 0) {
    const promotable = heldPool
      .filter((h) => h.depth < cascadeDepth)
      .filter((h) => canStart(h, parents).ok)
      .sort(compareIssues);
    let promoted = 0;
    for (const h of promotable) {
      if (capacity <= 0 || promoted >= maxPromote) break;
      const entry = { number: h.number, action: actionFor(h), wasHeld: true };
      promote.push({ number: h.number });
      start.push(entry);
      capacity -= 1; promoted += 1;
    }
  }

  if (start.length === 0) {
    reasons.push(inFlightCount >= maxParallel ? 'at-capacity' : 'nothing-startable');
  }

  return { start, promote, waitParent, overCapacity, capacity_after: capacity, reasons };
}

// Start an approved issue via execute; otherwise via plan.
export function actionFor(issue) {
  return issue.labels.includes('plan:approved') && !issue.labels.includes('agent:executing')
    ? 'execute' : 'plan';
}

// Overlap-aware start gate. A follow-up is safe to run in parallel with its parent ONLY if we
// can prove their file sets don't intersect; unknown parent files → conservative hold.
export function canStart(issue, parents = {}) {
  if (issue.parent == null) return { ok: true, reason: 'no-parent' };
  const p = parents[issue.parent];
  if (!p) return { ok: true, reason: 'parent-unknown-assume-clear' };
  if (p.status === 'merged' || p.status === 'closed') return { ok: true, reason: 'parent-done' };
  if (p.diffFiles == null) return { ok: false, reason: `parent-#${p.number}-inflight-files-unknown` };
  const overlap = issue.files.some((f) => p.diffFiles.includes(f));
  return overlap
    ? { ok: false, reason: `overlaps-parent-#${p.number}` }
    : { ok: true, reason: 'no-overlap' };
}

function compareIssues(a, b) {
  const pa = PRIORITY_RANK[a.priority] ?? 2, pb = PRIORITY_RANK[b.priority] ?? 2;
  if (pa !== pb) return pa - pb;                 // higher priority first
  const sa = SIZE_RANK[a.size] ?? 1, sb = SIZE_RANK[b.size] ?? 1;
  if (sa !== sb) return sa - sb;                 // smaller first (finish fast)
  return String(a.createdAt).localeCompare(String(b.createdAt)); // oldest first
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

// CLI: printf '<snapshot json>' | node dispatch.mjs   ->   plan json on stdout
if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const input = JSON.parse(chunks.join('') || '{}');
    process.stdout.write(JSON.stringify(computeDispatchPlan(input), null, 2));
  });
}
```

---

## 3. `.agents/scripts/dispatch.test.mjs`

```js
// node --test  (wired via `npm run test:agents`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeDispatchPlan, canStart, actionFor } from './dispatch.mjs';

const iss = (n, o = {}) => ({
  number: n, labels: o.labels ?? ['agent:queued'],
  priority: o.priority ?? 'P2', size: o.size ?? 'M',
  createdAt: o.createdAt ?? '2026-01-01T00:00:00Z',
  parent: o.parent ?? null, depth: o.depth ?? 0, files: o.files ?? [],
});

test('starts up to capacity, rest over-capacity', () => {
  const p = computeDispatchPlan({ queued: [iss(1), iss(2), iss(3)], inFlightCount: 0,
    policy: { concurrency: { max_parallel: 2 } } });
  assert.equal(p.start.length, 2);
  assert.equal(p.overCapacity.length, 1);
});

test('respects in-flight count', () => {
  const p = computeDispatchPlan({ queued: [iss(1)], inFlightCount: 2,
    policy: { concurrency: { max_parallel: 2 } } });
  assert.equal(p.start.length, 0);
  assert.ok(p.reasons.includes('at-capacity'));
});

test('priority: P0 before P2', () => {
  const p = computeDispatchPlan({ queued: [iss(1,{priority:'P2'}), iss(2,{priority:'P0'})],
    inFlightCount: 0, policy: { concurrency: { max_parallel: 1 } } });
  assert.equal(p.start[0].number, 2);
});

test('execute action when plan approved', () => {
  assert.equal(actionFor(iss(1,{labels:['agent:queued','plan:approved']})), 'execute');
  assert.equal(actionFor(iss(1)), 'plan');
});

test('follow-up waits when it overlaps an in-flight parent', () => {
  const p = computeDispatchPlan({ queued: [iss(5,{parent:1, files:['src/a.ts']})], inFlightCount: 0,
    parents: { 1: { number:1, status:'open', diffFiles:['src/a.ts'] } },
    policy: { concurrency: { max_parallel: 2 } } });
  assert.equal(p.start.length, 0);
  assert.equal(p.waitParent[0].number, 5);
});

test('follow-up runs in parallel when no overlap', () => {
  const p = computeDispatchPlan({ queued: [iss(5,{parent:1, files:['src/b.ts']})], inFlightCount: 0,
    parents: { 1: { number:1, status:'open', diffFiles:['src/a.ts'] } },
    policy: { concurrency: { max_parallel: 2 } } });
  assert.equal(p.start.length, 1);
});

test('conservative hold when parent files unknown', () => {
  const g = canStart(iss(5,{parent:1, files:['src/b.ts']}),
    { 1: { number:1, status:'planning', diffFiles:null } });
  assert.equal(g.ok, false);
});

test('parent merged unblocks the child', () => {
  const g = canStart(iss(5,{parent:1, files:['src/a.ts']}),
    { 1: { number:1, status:'merged', diffFiles:['src/a.ts'] } });
  assert.equal(g.ok, true);
});

test('drains held pool into spare capacity', () => {
  const p = computeDispatchPlan({ queued: [], inFlightCount: 0,
    heldPool: [iss(9,{labels:['agent:found'], depth:1})],
    policy: { concurrency:{max_parallel:2}, drain:{enabled:true},
              discoveries:{followup:{cascade_depth:2}} } });
  assert.equal(p.promote.length, 1);
  assert.equal(p.start.find(s=>s.number===9)?.wasHeld, true);
});

test('does not drain past cascade depth', () => {
  const p = computeDispatchPlan({ queued: [], inFlightCount: 0,
    heldPool: [iss(9,{labels:['agent:found'], depth:2})],
    policy: { concurrency:{max_parallel:2}, drain:{enabled:true},
              discoveries:{followup:{cascade_depth:2}} } });
  assert.equal(p.promote.length, 0);
});

test('drain respects remaining capacity only', () => {
  const p = computeDispatchPlan({ queued: [iss(1)], inFlightCount: 0,
    heldPool: [iss(9,{labels:['agent:found']}), iss(10,{labels:['agent:found']})],
    policy: { concurrency:{max_parallel:2}, drain:{enabled:true},
              discoveries:{followup:{cascade_depth:2}} } });
  assert.equal(p.start.length, 2);      // 1 queued + 1 drained
  assert.equal(p.promote.length, 1);
});
```

---

## 4. `.agents/scripts/dispatch.sh` (gh orchestrator)

```bash
#!/usr/bin/env bash
# .agents/scripts/dispatch.sh — concurrency-managed scheduler.
# Gathers GitHub state, calls dispatch.mjs for the deterministic plan, applies it.
# MUST run under a0-dispatch.yml's `concurrency:` group so only one instance runs at a time.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
policy() { node "${HERE}/policy-get.mjs" "$1" 2>/dev/null || true; }

# --- parse one gh issue object -> normalized snapshot issue -----------------
issue_json() {
  local raw="$1" body labels number createdAt parent depth files priority size
  number=$(jq -r '.number' <<<"$raw")
  createdAt=$(jq -r '.createdAt' <<<"$raw")
  labels=$(jq -c '[.labels[].name]' <<<"$raw")
  body=$(jq -r '.body // ""' <<<"$raw")
  parent=$(grep -oiE 'Parent:[[:space:]]*#[0-9]+' <<<"$body" | grep -oE '[0-9]+' | head -1)
  depth=$(grep -oiE 'discovery-depth:[[:space:]]*[0-9]+' <<<"$body" | grep -oE '[0-9]+' | head -1)
  files=$(grep -oiE '^Files:.*' <<<"$body" | head -1 | sed -E 's/^[Ff]iles:[[:space:]]*//' \
          | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' \
          | jq -R . | jq -s . 2>/dev/null || echo '[]')
  priority=$(jq -r '[.[]|select(test("^P[0-9]$"))][0] // "P2"' <<<"$labels")
  size=$(jq -r '[.[]|select(startswith("size:"))][0] // "size:M" | ltrimstr("size:")' <<<"$labels")
  jq -n --argjson number "$number" --argjson labels "$labels" --arg createdAt "$createdAt" \
        --arg priority "$priority" --arg size "$size" --argjson depth "${depth:-0}" \
        --argjson files "${files:-[]}" --argjson parent "${parent:-null}" \
        '{number:$number,labels:$labels,createdAt:$createdAt,priority:$priority,size:$size,depth:$depth,files:$files,parent:$parent}'
}

collect() {  # $1 = gh issue list json array -> snapshot issue array
  jq -c '.[]' <<<"$1" | while read -r raw; do issue_json "$raw"; done | jq -s .
}

# --- resolve a parent issue's PR status + changed files (branch convention) -
parent_state() {
  local pn="$1"
  gh pr list --head "agent/issue-${pn}" --state all --limit 1 \
     --json state,files --jq \
     '(.[0] // {state:"UNKNOWN"}) | {number:'"$pn"',
        status:(.state|ascii_downcase),
        diffFiles: (if .files then [.files[].path] else null end)}' 2>/dev/null \
   || echo "{\"number\":${pn},\"status\":\"unknown\",\"diffFiles\":null}"
}

# --- gather -----------------------------------------------------------------
IN_FLIGHT=$(gh issue list --label 'agent:executing' --state open --json number --jq 'length')
QUEUED_RAW=$(gh issue list --label 'agent:queued'  --state open --json number,labels,createdAt,body)
HELD_RAW=$(gh issue list  --label 'agent:found'    --state open --json number,labels,createdAt,body \
           --jq '[.[] | select(([.labels[].name]|index("agent:queued"))|not)]')

QUEUED=$(collect "$QUEUED_RAW")
HELD=$(collect "$HELD_RAW")

# build parents map for every distinct parent referenced
PARENTS=$(jq -s 'add | map(.parent) | map(select(. != null)) | unique' <<<"[$QUEUED,$HELD]")
PARENTS_MAP='{}'
for pn in $(jq -r '.[]' <<<"$PARENTS"); do
  ps=$(parent_state "$pn")
  PARENTS_MAP=$(jq --argjson ps "$ps" '. + {("\($ps.number)"): $ps}' <<<"$PARENTS_MAP")
done

POLICY_JSON=$(node "${HERE}/policy-get.mjs" --json 2>/dev/null || echo '{}')  # policy-get emits full doc as JSON with --json

SNAPSHOT=$(jq -n --argjson queued "$QUEUED" --argjson heldPool "$HELD" \
  --argjson inFlightCount "$IN_FLIGHT" --argjson parents "$PARENTS_MAP" \
  --argjson policy "$POLICY_JSON" \
  '{queued:$queued,heldPool:$heldPool,inFlightCount:$inFlightCount,parents:$parents,policy:$policy}')

# --- compute ----------------------------------------------------------------
PLAN=$(printf '%s' "$SNAPSHOT" | node "${HERE}/dispatch.mjs")

# --- apply ------------------------------------------------------------------
jq -c '.promote[]' <<<"$PLAN" | while read -r it; do
  n=$(jq -r '.number' <<<"$it")
  gh issue edit "$n" --remove-label 'agent:found' --add-label 'agent:queued'
done

jq -c '.start[]' <<<"$PLAN" | while read -r it; do
  n=$(jq -r '.number' <<<"$it"); action=$(jq -r '.action' <<<"$it")
  cur=$(gh issue view "$n" --json labels --jq '[.labels[].name]')
  grep -q 'agent:executing' <<<"$cur" && continue   # defensive: already claimed
  if [ "$action" = "execute" ]; then
    gh issue edit "$n" --remove-label 'agent:queued' --add-label 'agent:executing'
    gh workflow run a3-execute.yml -f issue="$n"
  else
    gh issue edit "$n" --remove-label 'agent:queued' --add-label 'agent:planning'
    gh workflow run a1-plan.yml -f issue="$n"
  fi
done

# --- report (fleet view) ----------------------------------------------------
{
  echo "## 🚦 Dispatch tick"
  echo "In-flight: **${IN_FLIGHT}** · Max: **$(policy concurrency.max_parallel)**"
  echo "Started: $(jq -c '[.start[]|{n:.number,a:.action,held:.wasHeld}]' <<<"$PLAN")"
  echo "Promoted from held: $(jq -c '[.promote[].number]' <<<"$PLAN")"
  echo "Waiting on parent: $(jq -c '.waitParent' <<<"$PLAN")"
  echo "Over capacity (still queued): $(jq -c '[.overCapacity[].number]' <<<"$PLAN")"
} >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
```

> Note for the builder: `policy-get.mjs` currently reads a dotted key. Add a `--json` mode that
> emits the whole `policy.yml` as JSON (one-liner with the existing YAML parser) so `dispatch.sh`
> can pass the full policy object to the pure core. Everything else uses the existing dotted reader.

---

## 5. `.github/workflows/a0-dispatch.yml`

```yaml
name: a0-dispatch
on:
  schedule:
    - cron: "*/10 * * * *"        # heartbeat: catch anything events missed
  issues:
    types: [labeled]              # wake on agent:queued / plan:approved / agent:found
  pull_request:
    types: [closed]              # a slot just freed -> start/drain more
  workflow_dispatch:

concurrency:
  group: agentic-dispatch         # serialize dispatch runs -> claims can't race
  cancel-in-progress: false

permissions:
  issues: write                   # relabel + claim
  pull-requests: read             # parent diff files
  actions: write                  # gh workflow run a1/a3
  contents: read

jobs:
  dispatch:
    # Skip label events that aren't ours (cheap early-out; cron/PR-close always run)
    if: >
      github.event_name != 'issues' ||
      contains(fromJSON('["agent:queued","plan:approved","agent:found"]'), github.event.label.name)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "20" }
      - name: Run dispatcher
        env: { GH_TOKEN: ${{ github.token }} }
        run: bash .agents/scripts/dispatch.sh
```

---

## 6. `.agents/policy.yml` additions

```yaml
concurrency:
  max_parallel: 2            # max issues EXECUTING at once (start low; raise as you trust it)
  # max_planning: 6          # (future) separate cap for the cheap planning lane

drain:
  enabled: true              # promote held (agent:found) issues into spare capacity
  max_promote_per_tick: 2    # don't flood on a single tick

# (already added by the discovery router; the dispatcher reads it)
discoveries:
  followup:
    cascade_depth: 2         # do not auto-promote discoveries at/beyond this depth
```

Labels: the dispatcher uses `agent:queued`, `agent:planning`, `agent:executing`, `agent:found`
— all already in `labels.json` except confirm `agent:found` exists (added by the router). No new
labels required. `priority` (`P0..P3`) and `size:*` are read if present; both default sanely.

---

## 7. Wiring changes to `a1-plan.yml` / `a3-execute.yml`

Change their triggers so the dispatcher is the sole capacity-aware entry:

```yaml
# a1-plan.yml
on:
  workflow_dispatch:
    inputs: { issue: { required: true } }
  issue_comment:                     # keep the /replan path (collaborator-gated)
    types: [created]

# a3-execute.yml
on:
  workflow_dispatch:
    inputs: { issue: { required: true } }
```

Inside each, read `${{ github.event.inputs.issue }}` (fallback to the comment's issue for /replan).
Both should treat their claim label (`agent:planning` / `agent:executing`) as **already set**
by the dispatcher (idempotent add is fine). Everything downstream (plan doc, draft PR, panel
dispatch) is unchanged.

**Remove** the old `issues: [labeled]` triggers on a1/a3 — otherwise an issue starts twice
(once by label, once by dispatch), defeating the cap.

---

## 8. Failure modes & escalation

| Situation | Behavior |
|---|---|
| Two dispatch runs overlap | Prevented by `concurrency: agentic-dispatch`; plus defensive label re-read before each dispatch |
| Child workflow dispatch fails | Issue is already claimed (`agent:planning`/`executing`) but no run started → the cron tick + `janitor` (Phase 3) detects a claim with no live run for >T and resets it to `agent:queued` |
| Parent PR files unknown (still planning) | Follow-up is **held** (conservative) until parent reaches a PR or merges |
| Nothing startable | No-op tick; reported to summary; no noise |
| Malformed body markers | `issue_json` defaults (`parent:null`, `depth:0`, `files:[]`) → treated as an independent root issue (safe) |
| Capacity is 0 | Dispatcher starts nothing, waits for a `pull_request: closed` event or next cron |

**Stuck-claim reset** is the one piece that belongs to the Phase-3 `janitor` cron (a claim label
with no matching in-progress workflow run for >15 min → back to `agent:queued`). Until the janitor
exists, the 10-min dispatch cron plus a manual re-label is the fallback; note it in the runbook.

---

## 9. Reusability (all 11 repos)

Nothing here is SafeGamer-specific. When `a0-dispatch.yml` is converted to `workflow_call`
alongside the others, each consuming repo supplies only its `policy.yml` (`concurrency`, `drain`)
and its branch convention. SafeGamer's overlay adds the worktree+bead lifecycle to the *child*
workflows (`a3-execute`), not to the dispatcher — the dispatcher only ever touches labels and
`workflow run`, so it's identical across every repo.

---

## 10. Acceptance checklist

- [ ] `npm run test:agents` green (all `dispatch.test.mjs` cases).
- [ ] With `max_parallel: 2` and 3 `agent:queued` issues: exactly 2 start, 1 stays queued; summary shows over-capacity.
- [ ] Closing one agent PR triggers a dispatch that starts the 3rd.
- [ ] A follow-up whose `Files:` overlaps its in-flight parent's PR diff stays held; a non-overlapping sibling starts.
- [ ] A held `agent:found` issue at depth 1 drains into a free slot; one at depth 2 does not.
- [ ] Two concurrent manual `workflow_dispatch` runs never double-start an issue (concurrency group).
- [ ] `a1`/`a3` no longer fire on label events (only via dispatch / `/replan`).

---

## 11. Rollout

1. Land `dispatch.mjs` + tests; verify `test:agents` green (no GitHub needed — pure core).
2. Add `a0-dispatch.yml` + `dispatch.sh`; keep `max_parallel: 1` → behaves like today but
   capacity-managed. Watch a few issues flow.
3. Flip a1/a3 triggers to `workflow_dispatch`; remove label triggers.
4. Raise `max_parallel` to 2, then 3, watching the merge queue (built separately) keep up.
5. Add the `janitor` stuck-claim reset when Phase 3 lands.

---

*Build-ready. Pairs with `discovery-router-spec.md` (produces the queued/held work this consumes)
and `agentic-integration-plan.md` (the merge queue that safely lands what this starts). 2026-07-23.*
