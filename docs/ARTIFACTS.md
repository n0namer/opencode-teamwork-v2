# Teamwork artifacts

Single source of truth for the files every Teamwork run reads and writes, and
for the topologies the coordinator may pick. Agents reference this file instead
of redefining formats.

## Layout

Every run writes under one root:

```
.opencode/teamwork/<session-id>/
├── prompt_draft.md          # spec (from the crafter, or inlined by the sentinel)
├── plan.dag.json            # task DAG
├── state.json               # resumable coordinator state
├── costs.json               # coordinator-maintained budget tracker
├── events.jsonl             # append-only lifecycle event log (JSON Lines)
├── pitfalls.md              # answer-agnostic failure registry
├── scout-report.md          # scout output
├── candidates/cand-<n>.md   # one per proposer
├── critiques/crit-<n>.md    # one per falsifier
├── synthesis/syn-<n>.md     # one per synthesizer run
├── synthesis/conflict-<task>.json # git 3-way merge conflict artifact
├── verify/report-<task>.json
├── verify/summary.json
├── verify/security-audit.json # pre-merge security gate report
├── final.md                 # presented result
├── report.html / report.md  # optional export output (`opencode-teamwork export`)
└── interrupted.md           # present when the user stops a run
```

`<session-id>` = `YYYYMMDD-HHMMSS-<4 hex>`.

Worktrees are created **outside the repository** (nested git worktrees inside
the repo are a footgun). Default root: `$TEAMWORK_WORKTREES_DIR` or
`../.teamwork-worktrees/<session-id>/`.

## Topologies

| Topology | Shape |
| --- | --- |
| `small-focused` | 1 worker + 1 verifier loop |
| `iterative-coding` | 1 worker, test-driven tight loop on one module |
| `distributed-coding` | N workers fan-out + merge |
| `proof` | 1 strategist + 3-5 searchers + 1 formal checker |
| `massive-proof` | 1 meta-coordinator + 100+ searchers (opt-in) |
| `document-review` | 1 chair + 3 critics + 1 aggregator |

Legacy aliases — accept them, normalize on write:
`large-swarm` → `distributed-coding`, `doc-review` → `document-review`,
`long-proof` → `proof`, `massive-proof-swarm` → `massive-proof`.

## Schemas

### `spec.json` — one per dispatched worker (written by the sentinel)

```json
{
  "taskId": "R1-impl",
  "sessionId": "20260112-101500-a1b2",
  "title": "Implement R1",
  "topology": "distributed-coding",
  "objective": "one sentence",
  "requirements": ["R1", "R2"],
  "acceptanceCriteria": ["- [ ] ...", "- [ ] ..."],
  "localChecks": ["npm test -- foo"],
  "verification": ["how the verifier proves PASS"],
  "dependencies": [{ "taskId": "R0", "artifacts": ["synthesis/syn-1.md"] }],
  "avoidPitfalls": ["assumes input is sorted"],
  "worktree": "/abs/path/to/worktree",
  "baseBranch": "teamwork/base-<session-id>",
  "constraints": { "network": "allowed", "sandbox": "worktree-only" }
}
```

`constraints.network`: `allowed | denied | whitelist`.
`constraints.sandbox`: `full | read-only | worktree-only`.

### `plan.dag.json`

```json
{
  "sessionId": "20260112-101500-a1b2",
  "topology": "distributed-coding",
  "tasks": [
    {
      "id": "R1-impl",
      "dependsOn": [],
      "requirements": ["R1"],
      "agent": "team/worker",
      "status": "pending",
      "round": 0,
      "maxRounds": 4
    }
  ]
}
```

﻿### Worker capacity and session readback

`plan.dag.json` carries `maxConcurrentWorkers` (default 5; allowed range 1–8). `teamwork_next` counts tasks in `worker_active`, returns no more than the available slots in `readyForWorker`, and reports `workerCapacity` (`limit`, `active`, `available`, `queued`, `live`) plus `workerSessions` read back through the live OpenCode session API (session ID, role, model, parent, status, and liveness). Worker slots are freed at `worker_done`, so the Sentinel can call `teamwork_next` after each completion and refill immediately without waiting for the rest of the batch.

Raising the limit above five requires an authenticated Sentinel call and readback of five simultaneously live worker sessions with the expected task agent role. The same `teamwork_next` reducer owns this limit and queue; no second scheduler is introduced.

### `state.json` — coordinator checkpoint (rewritten on every accepted transition)

```json
{
  "version": 1,
  "sessionId": "20260112-101500-a1b2",
  "phase": "LOAD_SPEC|WORKTREE_INIT|DAG_BUILD|DISPATCH|TASK_AUDIT|TASK_MERGE|BLOCKED_BY_SECURITY|SECURITY_AUDIT|FINAL_MERGE|PRESENT_PARTIAL|DONE",
  "tasks": {
    "R1-impl": {
      "status": "pending|worker_active|worker_done|verifier_active|verified_pass|verified_fail|blocked",
      "round": 1,
      "branch": "teamwork/20260112-101500-a1b2-R1-impl",
      "worktree": "../.teamwork-worktrees/20260112-101500-a1b2/R1-impl",
      "workerSessionId": "<live OpenCode worker session>",
      "workerAgent": "team/worker",
      "executionReceipt": {
        "branch": "teamwork/20260112-101500-a1b2-R1-impl",
        "commitSha": "<40-64 hex commit SHA>",
        "summary": "Implemented core validation logic",
        "checks": [{ "name": "unit tests", "command": "bun test", "exitCode": 0 }],
        "artifacts": ["summary.md"],
        "sessionId": "<live OpenCode worker session>",
        "agent": "team/worker",
        "round": 1
      },
      "verifierSessionId": "<live OpenCode verifier session>",
      "verifierAgent": "team/verifier",
      "verification": {
        "status": "PASS|FAIL",
        "passedChecks": 4,
        "totalChecks": 4,
        "fatalFindings": [],
        "reportPath": "verify/report-R1-impl-round-1.json",
        "commitSha": "<same SHA as executionReceipt>",
        "round": 1,
        "sessionId": "<live OpenCode verifier session>",
        "agent": "team/verifier"
      },
      "feedback": "Verifier feedback for the next round",
      "updatedAt": "2026-01-12T10:15:00Z"
    }
  },
  "updatedAt": "2026-01-12T10:15:00Z"
}
```

The live state also stores `sessionAttribution`, task-scoped audit and merge receipts (`taskAuditReceipts`, `taskMergeReceipts`), the run audit receipt (`runAuditReceipt`), and the final merge receipt (`finalMergeReceipt`). The original branch, HEAD, and clean-worktree baseline are recorded at plan time.

Task lifecycle is an enforced state machine:

- `pending` -> `worker_active`: only the task's planned worker agent may start it, and every `dependsOn` task must already be `verified_pass`.
- `worker_active` -> `worker_done`: only the same live worker session may complete the round. It must submit an execution receipt with the exact task branch, branch-tip commit SHA, summary, command/exit-code checks, and artifact paths. In a Git repo the engine verifies that the SHA is the actual branch tip.
- `worker_done` -> `verifier_active`: only a live `team/verifier` session may start verification.
- `verifier_active` -> `verified_pass` / `verified_fail`: only the same verifier session may submit a verification receipt. The report must exist at `verify/report-<taskId>-round-<round>.json` and match the task, round, worker commit SHA, status, check counts, and fatal findings. PASS requires every check to pass and no fatal findings; FAIL requires a failed check or fatal finding plus actionable feedback.
- `verified_fail` -> `worker_active`: a new worker session may start only the next round. At `maxRounds`, the reducer derives `blocked`; callers cannot set `blocked` directly.
- Replaying the same transition from the same session/round with the same receipt is idempotent and does not append another event. Conflicting or out-of-order transitions are rejected without changing state.

`teamwork_plan` rejects duplicate task IDs, duplicate dependencies, unknown dependencies, self-dependencies, and dependency cycles before creating the run. `teamwork_task_update` also checks dependencies at dispatch time, so direct updates cannot bypass the DAG.

Resume: `verified_pass` and `pass` are terminal for task execution; `blocked` is not runnable. If every task has passed verification, resume reports the current task-audit, ordered task-merge, run-audit, or final-merge phase rather than claiming the entire run is complete. Active worker/verifier sessions must be reconciled before redispatch after a crash.

### Engine Tools

The plugin provides deterministic orchestration tools for the Sentinel coordinator:
- `teamwork_next`: evaluates DAG/lifecycle state and exposes `readyForWorker`, `readyForVerifier`, `readyForTaskAudit`, `readyForTaskMerge`, `waitingForTaskMerge`, run-audit readiness, final-merge readiness, and blockers.
- `teamwork_task_update`: authoritative reducer; validates live session role, dependency verification, execution/verification receipts, and idempotent replay.
- `teamwork_security_audit`: records task- or run-scoped audit receipts bound to the exact branch and commit SHA; unbound legacy PASS is informational only.
- `teamwork_worktree`: manages setup/diff/task merge/conflict resolution/final merge/cleanup; task and final merges require their matching receipts and SHA gates.

### Session lineage in `state.json`

`state.sessionAttribution` is a persistent map keyed by actual OpenCode child session ID. Entries preserve task/attempt/role/model/parent lineage and start/finish/elapsed timestamps; the engine enriches them as sessions progress and retains prior attempts across retries, even after the task's current worker/verifier session pointer advances.
### `costs.json`

```json
{
  "sessionId": "...",
  "budgetUsd": 20,
  "budgetSource": "credits|default|manual",
  "spentUsd": 0,
  "byTask": {},
  "byTaskTokens": {},
  "updatedAt": "ISO8601"
}
```

`byTask` maps a bucket name to its cumulative spend in USD. `byTaskTokens` is an
additive key (added after the original schema) keyed by bucket name. Both are
updated in the same locked section, but their key sets are **not** guaranteed to
be identical: every `byTaskTokens` key is also a `byTask` key, while a `byTask`
bucket can have spend and no `byTaskTokens` entry (see the all-zero case below):

```json
{
  "byTask":       { "R1-impl": 0.1234 },
  "byTaskTokens": { "R1-impl": { "input": 1200, "output": 640, "reasoning": 0, "cache": { "read": 300, "write": 40 } } }
}
```

Each `byTaskTokens` bucket holds integer token deltas (current session totals
minus the `lastTokens` recorded in `snapshots.json`), the same way cost deltas
are computed. A `costs.json` without `byTaskTokens` is valid: readers treat it as
absent. The manual `addUsd` path has no token data, so it adds dollars to `byTask`
only and leaves `byTaskTokens` untouched. The session-global `tokens` total is
unchanged.

A token delta whose five components are all zero (for example, a session whose
cost rose but whose tokens did not change) is skipped **before** either map is
touched. In that case the bucket still gains its spend in `byTask` but gets no
`byTaskTokens` key. Readers must treat a missing `byTaskTokens[<bucket>]` as "no
token data", not as zero.

**Bucket names are safe map keys.** A `taskId` must match
`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Both `teamwork_plan` (task ids and
`dependsOn`) and `teamwork_cost` (`taskId`) refuse anything else, so ids such as
`__proto__` or `a/b` are never stored. `byTask`, `byTaskTokens` and `state.tasks`
are null-prototype maps in memory, so an id such as `constructor` is an ordinary
key. The allowlist is the guard; `clean()` alone does not prevent these ids.

**Bucketing rule.** The authoritative mapping is `state.sessionAttribution` (`sessionId -> taskId, round, role, agent, model, parentId, startedAt, finishedAt, elapsedMs`). For each session in the full tree, `teamwork_cost` assigns its delta to the mapped task; root/coordinator sessions without a task mapping go to `_sentinel`; unmapped child sessions go to their agent bucket or `_unattributed`. The optional `taskId` input is a consistency assertion when the caller itself is a mapped worker/verifier session; it is not a blanket override for every session in the tree. A child caller is not added as a second root.

`teamwork_cost` records the last observed cost/token values plus agent, model, parentId, and taskId in `snapshots.json.bySession`. Call it after worker/verifier completion so the completed attempt is attributed before a retry advances the task's current session pointer.

**Timeline `tokens`.** The timeline view (`lib/timeline.mjs`) reports each task's
`tokens` as `costs.byTaskTokens[<taskId>]`, when that bucket exists and holds
finite numbers. It is `null` otherwise, and **always `null` for any run recorded
before `byTaskTokens` existed**. Per-task token counts are not reconstructed for
older runs.

When the session uses `opencode/` (managed) models and the `opencode_console`
MCP is connected, `teamwork_budget` tells the sentinel to derive `budgetUsd`
from console credits (`opencode_console_get_usage` →
`min(limitDollars - spentDollars)`), after asking the user whether to use the
full remaining budget or a partial (half) amount. `budgetSource` records where
the budget came from.

Cost and token consumption are read directly from OpenCode, not self-reported.
The engine discovers the full OpenCode session tree rooted at the run's sentinel
session (`opencode.db` SQLite tree query, background service API, or client get),
aggregating the root session and all child/subagent sessions (workers, verifiers,
scouts, auditors). Deltas between calls are tracked in `snapshots.json`. When
native discovery is unavailable (tests, non-OpenCode host) the tool falls back
to manual `addUsd`.

### `snapshots.json` — per-session cost baseline for delta tracking

```json
{
  "sessionId": "20260112-101500-a1b2",
  "rootSessionIds": ["ses_abc123"],
  "bySession": {
    "ses_abc123": {
      "lastCost": 0.62,
      "lastTokens": { "input": 1200, "output": 640, "reasoning": 0, "cache": { "read": 300, "write": 40 } },
      "agent": "team/sentinel",
      "model": { "providerID": "provider", "modelID": "model" },
      "parentId": null,
      "taskId": null,
      "timestamp": "ISO8601"
    }
  }
}
```

`lastCost` is the last cumulative cost observed for that OpenCode session.
Each `teamwork_cost` call queries the entire session tree, computes
`delta = current_cost - lastCost` for every session (sentinel + all subagents),
adds new spend to `costs.json`, and advances `lastCost`. Because the running total
is the sum of these deltas across the entire tree, cumulative cost is never
double-counted and subagent consumption is never lost or ignored.

### `events.jsonl` — lifecycle event log (JSON Lines)

Append-only log of run lifecycle events. Each event is one JSON object on its own
line, terminated by `\n`. Lines are only ever appended; nothing rewrites earlier
lines.

Each event records the following fields (nullable values are `null`; `taskIds` is omitted when not applicable):

- `ts` (string): ISO 8601 time the event was written
- `event` (string): event type from the lifecycle event set below
- `sessionId` (string): run session id (max 64 chars)
- `taskId` (string or null): task id (max 64 chars); null for run-level events
- `taskIds` (array, optional): task ids affected by a batch append
- `from` (string or null): previous status (max 32 chars)
- `to` (string): new status or PASS/FAIL (max 32 chars)
- `round` (integer): task round; 0 when not applicable
- `agent` (string or null): authenticated actor where available
- `model` (string/object or null): actor model/provider metadata where available
- `parentId` (string or null): parent OpenCode session id
- `childSessionId` (string or null): actual child/caller session id
- `elapsedMs` (integer or null): measured session duration where available
- `branch` (string or null): task branch (max 120 chars)
- `worktree` (string or null): task worktree path (max 200 chars)
- `phase` (string or null): run phase after the event (max 32 chars)

Supported event kinds include:

- `run_created`: written by `teamwork_plan` when the run is created.
- `task_transition`: written by `teamwork_task_update` after an accepted lifecycle transition.
- `security_audit` / `task_audit`: audit result and scope-bound audit activity.
- `task_merged` / `run_final_merged`: accepted task merge and final merge receipts.
- `worker_capacity_changed`: records an accepted worker-pool limit change.
- `tasks_appended`: records tasks added to an existing run.
- `task_recovered`: records reattachment or requeue after recovery.

Example (one `task_transition` line, wrapped here for readability):


```json
{"ts":"2026-01-12T10:15:00.000Z","event":"task_transition","sessionId":"20260112-101500-a1b2",
 "taskId":"R1-impl","from":"worker_active","to":"worker_done","round":1,
 "agent":"team/worker","branch":"teamwork/20260112-101500-a1b2-R1-impl",
 "worktree":"../.teamwork-worktrees/20260112-101500-a1b2/R1-impl","phase":"DISPATCH"}
```

﻿**Actor (`agent`) — live-session-derived.** For worker/verifier transitions and audit events, the engine derives the actor from authenticated OpenCode session context. Any optional caller-supplied agent label is only an assertion and is rejected if it differs. `model`, `parentId`, `childSessionId`, and `elapsedMs` are captured from live session context where available.

**Sanitising.** The caller-supplied and file-derived string fields (`sessionId`,
`taskId`, `from`, `to`, `agent`, `branch`, `worktree`, `phase`) are passed through
`clean()` and truncated to the limit above. `ts` is generated by the engine
(`new Date().toISOString()`) and `event` is a code-supplied literal, so neither goes
through `clean()`. `clean()` replaces C0 control characters, DEL, C1 controls
(U+0080–U+009F, including U+0085), and U+2028/U+2029 with spaces. A value can
therefore never add a second physical line. It is a line-safety and display
sanitiser, not a complete defence against hostile text, and it does not guard
against prototype-key collisions (see Bucket names above).

**Locking and symlinks.** Each append runs inside a per-file, in-process lock
(`withFileLock` keyed on the `events.jsonl` path). A symlinked
`events.jsonl` is refused: nothing is written through the link, and the link is left
in place.

**Best-effort, fail-open.** Writing is best-effort. Any error (including a refused
symlink) is swallowed, and no tool result changes because of it. The DAG engine
(`teamwork_next`, `teamwork_task_update`) never reads `events.jsonl`, so a run works
fully without it. Only the timeline view reads it. Without it the timeline falls back
to derived mode, with start and duration unknown.

### `verify/report-<taskId>-round-<round>.json` (verifier output)

```json
{
  "taskId": "R1-impl",
  "round": 1,
  "commitSha": "<exact worker branch HEAD>",
  "passedChecks": 4,
  "totalChecks": 4,
  "verifierAgent": "team/verifier",
  "verifierModel": "<model>",
  "timestamp": "ISO8601",
  "status": "PASS",
  "checks": [
    { "name": "...", "type": "programmatic|adversarial|rubric", "passed": true, "output": "..." }
  ],
  "feedbackForWorker": "...",
  "fatalFindings": [
    { "where": "file:line", "why": "...", "fix": "...", "reproduction": "..." }
  ]
}
```

### `verify/security-audit.json` (pre-merge security gate output)

```json
{
  "sessionId": "20260112-101500-a1b2",
  "status": "PASS|FAIL",
  "timestamp": "ISO8601",
  "severityCounts": { "critical": 0, "high": 0, "medium": 1, "low": 2 },
  "summary": "Audited base branch diff; no secrets or injection vectors found.",
  "findings": [
    {
      "id": "SEC-1",
      "severity": "Medium",
      "location": "src/api.ts:42",
      "description": "Unbounded payload buffer could allow memory pressure under high concurrency."
    }
  ]
}
```

If `critical` > 0 or `high` > 0, `status` is forced to `FAIL` and `teamwork_next` blocks final merge (`BLOCKED_BY_SECURITY`).

### `synthesis/conflict-<task>.json` (git 3-way merge conflict artifact)

Generated by `teamwork_worktree({ action: "merge" })` when a conflict occurs:

```json
{
  "taskId": "R2-impl",
  "sessionId": "20260112-101500-a1b2",
  "baseBranch": "teamwork/base-20260112-101500-a1b2",
  "incomingBranch": "teamwork/20260112-101500-a1b2-R2-impl",
  "conflictingFiles": ["src/router.ts"],
  "diffOurs": "...",
  "diffTheirs": "...",
  "timestamp": "ISO8601"
}
```

### `pitfalls.md`

One line per entry:

```
- [round 2] assumes the input is already sorted — seen in R1-impl
```

### `scout-report.md`, `candidates/*.md`, `critiques/*.md`, `synthesis/*.md`

Free-form markdown following the section structure described in the scout,
proposer, falsifier and synthesizer agent files.

## Export report (`report.html` / `report.md`)

`opencode-teamwork export` writes a human-readable report of one run. It is a
reporting output only: it is read by no engine tool, no agent, and no gate, and
deleting it changes nothing about the run.

**Where it is written.** Without `-o`, the file goes to the run directory:

- HTML (default): `.opencode/teamwork/<session-id>/report.html`
- Markdown (`-m` / `--markdown`): `.opencode/teamwork/<session-id>/report.md`

The CLI prints the **absolute** path of the file it wrote. With `-o <file>` the
report goes to that path instead. With `-o -` it is streamed to stdout and no file
is written. The export reads the run directory and never modifies it.

**Format: HTML.** A standalone single-file document. CSS is embedded in a `<style>`
block, and the file has no external CDN, fonts, scripts, or images. It works fully
offline and is safe to attach to an issue or archive. Dynamic text is HTML-escaped,
and absolute `http(s)://` URLs in quoted text are defanged, so the file contains no
live links.

**Format: Markdown.** GitHub-flavored Markdown with tables and a checklist. It is
suitable for pasting into a PR description or an issue comment.

**Contents** (both formats, in this order):

| Section | Source |
| --- | --- |
| Summary | `plan.dag.json`, `state.json`, `costs.json`, `events.jsonl`: session id, topology, overall status, phase, duration, budget, spend, tokens, task totals |
| Tasks | one row per task: status, worker, verifier, rounds, duration, cost, checks. Details: summary, feedback, fatal findings, branch, worktree |
| Acceptance checklist | (Markdown) one box per task, ticked when `verified_pass`, plus the security gate |
| Security audit | `verify/security-audit.json`: pre-merge status, severity counts, findings |
| Final verification | `verify/final.json`, when present |
| Pitfalls | `pitfalls.md` entries |
| Other cost buckets | cost buckets that are not task ids (HTML only, when present) |
| Warnings | files that were oversize, unreadable, or malformed and were skipped |

The overall status is decided from three inputs: the tasks, the security audit, and
`verify/final.json`. It is checked in this order:

1. `FAIL` when any task is `verified_fail` or `blocked`, when the security audit
   reports `FAIL` or has any `critical` or `high` finding, or when
   `verify/final.json` reports `FAIL`.
2. `PASS` when `verify/final.json` reports `PASS` (even if some tasks are not yet
   `verified_pass`).
3. `PASS` when there is at least one task, every task is `verified_pass`, and the
   audit did not fail.
4. Otherwise `INCOMPLETE`.

Missing `events.jsonl` data is shown
as "timing unknown" rather than guessed.

**Errors.** A missing or invalid run (no run directory, or no valid
`plan.dag.json` / `state.json`) makes `export` exit with code `1`, as does a
file-write error.
