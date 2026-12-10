import { registerTeamworkTools } from "../plugins/opencode-teamwork/tools.ts"
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert"

const testDir = mkdtempSync(join(tmpdir(), "teamwork-test-"))
process.env.XDG_DATA_HOME = testDir
mkdirSync(join(testDir, "opencode"), { recursive: true })

try {
  let registeredTools = {}
  const mockCtx = {
    tool: {
      transform: async (cb) => {
        const editor = {
          namespace: () => {},
          add: (tool) => {
            registeredTools[tool.name] = tool
          },
        }
        await cb(editor)
      },
    },
    session: {
      get: async ({ sessionID }) => {
        if (sessionID === "ses_eda9eef41ffe6AwWb3fM1kvOnz") return { agent: "team/sentinel", model: "plusvibe/gpt-6.2-astra#xhigh", cost: 1.25, tokens: { input: 1000, output: 250, reasoning: 10, cache: { read: 20, write: 5 } } }
        if (sessionID === "ses_worker_task1") return { agent: "team/worker", model: "plusvibe/z-ai/glm-5.3-flash", parentID: "ses_eda9eef41ffe6AwWb3fM1kvOnz", cost: 0.25, tokens: { input: 200, output: 100, reasoning: 5, cache: { read: 2, write: 1 } } }
        if (sessionID === "ses_worker_task2") return { agent: "team/worker", model: "plusvibe/z-ai/glm-5.3-flash", parentID: "ses_eda9eef41ffe6AwWb3fM1kvOnz", cost: 0.4, tokens: { input: 300, output: 150, reasoning: 8, cache: { read: 3, write: 1 } } }
        return undefined
      },
    },
  }

  await registerTeamworkTools(mockCtx, testDir)

  assert(registeredTools.plan, "plan tool must be registered")
  assert(registeredTools.cost, "cost tool must be registered")

  // 1. Test plan creates run and records root session
  const planRes = await registeredTools.plan.execute(
    {
      sessionId: "20261204-cost-attribution",
      topology: "small-focused",
      budgetUsd: 2,
      budgetSource: "manual",
      tasks: [{ id: "task-1" }, { id: "task-2" }],
    },
    { sessionID: "ses_eda9eef41ffe6AwWb3fM1kvOnz" },
  )

  assert(planRes.content.includes("Planned 2 task(s)"), "Plan should succeed")
  const dbPath = join(process.env.XDG_DATA_HOME, "opencode", "opencode.db")
  const db = new DatabaseSync(dbPath)
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, time_created TEXT, time_busy TEXT, time_idle TEXT, idle_outcome TEXT, time_suspended TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)")
  db.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_eda9eef41ffe6AwWb3fM1kvOnz", null, "team/sentinel", 1.25, 1000, 250, 10, 20, 5)
  db.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_worker_task1", "ses_eda9eef41ffe6AwWb3fM1kvOnz", "team/worker", 0.25, 200, 100, 5, 2, 1)
  db.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_worker_task2", "ses_eda9eef41ffe6AwWb3fM1kvOnz", "team/worker", 0.4, 300, 150, 8, 3, 1)
  db.prepare("UPDATE session_v2 SET cost=? WHERE id=?").run(1.25, "ses_eda9eef41ffe6AwWb3fM1kvOnz")
  db.close()
  await registeredTools.task_update.execute({ sessionId: "20261204-cost-attribution", taskId: "task-1", status: "worker_active", round: 1 }, { sessionID: "ses_worker_task1" })
  await registeredTools.task_update.execute({ sessionId: "20261204-cost-attribution", taskId: "task-2", status: "worker_active", round: 1 }, { sessionID: "ses_worker_task2" })

  // 2. Test cost tool reading real opencode DB session tree
  const costRes = await registeredTools.cost.execute({ sessionId: "20261204-cost-attribution", taskId: "task-1" }, { sessionID: "ses_eda9eef41ffe6AwWb3fM1kvOnz" })
  assert(costRes.content.includes("opencode session tree"), "Should report opencode session tree as source")
  assert(costRes.content.includes("spent: $"), "Should report spent amount")
  assert(costRes.pct > 0, "Percentage should reflect total consumption")
  const costsFile = join(testDir, ".opencode", "teamwork", "20261204-cost-attribution", "costs.json")
  const costs = JSON.parse(readFileSync(costsFile, "utf8"))
  assert.strictEqual(costs.byTask._sentinel ?? 0, 0, "root baseline spend must not be assigned to the caller's taskId")
  assert.strictEqual(costs.byTask["task-1"], 0.25, "worker 1 spend must follow its session->task mapping")
  assert.strictEqual(costs.byTask["task-2"], 0.4, "concurrent worker 2 spend must not be misattributed to worker 1")
  assert.strictEqual(costs.spentUsd, 0.65, "all unique session deltas must be counted exactly once")
  assert.strictEqual(costs.byAgent["team/worker"], 0.65, "agent totals must be separately observable")
  const snapshots = JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", "20261204-cost-attribution", "snapshots.json"), "utf8"))
  assert.strictEqual(snapshots.bySession.ses_worker_task1.taskId, "task-1")
  assert.strictEqual(snapshots.bySession.ses_worker_task1.model, "plusvibe/z-ai/glm-5.3-flash")
  assert.strictEqual(snapshots.bySession.ses_worker_task1.parentId, "ses_eda9eef41ffe6AwWb3fM1kvOnz")

  // 3. Second call should not double count
  const costRes2 = await registeredTools.cost.execute({ sessionId: "20261204-cost-attribution", taskId: "task-1" }, { sessionID: "ses_eda9eef41ffe6AwWb3fM1kvOnz" })
  assert.strictEqual(costRes.pct, costRes2.pct, "Percentage should remain identical on immediate re-call")
  const costFromWorker = await registeredTools.cost.execute({ sessionId: "20261204-cost-attribution", taskId: "task-1" }, { sessionID: "ses_worker_task1" })
  assert(costFromWorker.content.includes("opencode session tree"), "worker-side cost read must still traverse the single root tree")
  const afterWorkerRead = JSON.parse(readFileSync(costsFile, "utf8"))
  assert.strictEqual(afterWorkerRead.spentUsd, 0.65, "calling cost from a child must not duplicate the child in rootSessionIds")
  const mismatch = await registeredTools.cost.execute({ sessionId: "20261204-cost-attribution", taskId: "task-2" }, { sessionID: "ses_worker_task1" })
  assert(mismatch.content.startsWith("Error:"), "worker session must not claim another task's cost bucket")

  // 4. Test manual addUsd fallback when native client/tree is unavailable
  const mockOfflineCtx = {
    tool: mockCtx.tool,
    session: { get: async () => undefined },
  }
  let offlineTools = {}
  mockOfflineCtx.tool.transform = async (cb) => {
    await cb({
      namespace: () => {},
      add: (tool) => {
        offlineTools[tool.name] = tool
      },
    })
  }
  await registerTeamworkTools(mockOfflineCtx, testDir)

  await offlineTools.plan.execute(
    {
      topology: "small-focused",
      tasks: [{ id: "task-1" }],
    },
    { sessionID: "ses_offline_test" },
  )

  const costOffline = await offlineTools.cost.execute({ addUsd: 1.5, taskId: "T1" }, { sessionID: "ses_offline_test" })
  assert(costOffline.content.includes("Budget cap: not configured"), "manual fallback must not invent a budget cap")
  assert(costOffline.content.includes("spent: $1.5"), "Should record 1.5 in manual fallback mode")
  assert.strictEqual(costOffline.pct, null)
  assert.strictEqual(costOffline.shouldHalt, false)
  assert(costOffline.content.includes("manual (client unavailable)"), "Source should be manual")

  // 5. Unknown usage blocks the cost-visibility gate instead of reporting a false $0.
  await offlineTools.plan.execute({ sessionId: "20261204-unknown-usage", tasks: [{ id: "task-1" }] }, { sessionID: "ses_unknown_root" })
  const unknown = await offlineTools.cost.execute({ sessionId: "20261204-unknown-usage" }, { sessionID: "ses_unknown_root" })
  assert.strictEqual(unknown.status, "UNKNOWN")
  assert.strictEqual(unknown.shouldHalt, true)
  assert(unknown.content.includes("spent: UNKNOWN"))

  // 6. Manual fallback uses known session->task attribution and reconciles on DB recovery.
  await offlineTools.plan.execute({ sessionId: "20261204-manual-reconcile", tasks: [{ id: "task-1" }] }, { sessionID: "ses_manual_root" })
  const manualDir = join(testDir, ".opencode", "teamwork", "20261204-manual-reconcile")
  const manualState = JSON.parse(readFileSync(join(manualDir, "state.json"), "utf8"))
  manualState.sessionAttribution = { ses_manual_child: { taskId: "task-1", round: 1, role: "worker", agent: "team/worker" } }
  writeFileSync(join(manualDir, "state.json"), JSON.stringify(manualState, null, 2))
  await offlineTools.cost.execute({ sessionId: "20261204-manual-reconcile", taskId: "task-1", addUsd: 0.3 }, { sessionID: "ses_manual_root" })
  const db2 = new DatabaseSync(dbPath)
  db2.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_manual_root", null, "team/sentinel", 0, 0, 0, 0, 0, 0)
  db2.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_manual_child", "ses_manual_root", "team/worker", 0.3, 10, 2, 0, 0, 0)
  db2.close()
  await offlineTools.cost.execute({ sessionId: "20261204-manual-reconcile" }, { sessionID: "ses_manual_root" })
  const reconciled = JSON.parse(readFileSync(join(manualDir, "costs.json"), "utf8"))
  assert.strictEqual(reconciled.spentUsd, 0.3, "DB recovery must replace, not double-count, the manual estimate")
  assert.strictEqual(reconciled.manualBySession.ses_manual_root, undefined)

  // 7. Manual fallback from a known worker session retains its task bucket without input.taskId.
  await offlineTools.plan.execute({ sessionId: "20261204-manual-attribution", tasks: [{ id: "task-1" }] }, { sessionID: "ses_attribution_root" })
  const attributionDir = join(testDir, ".opencode", "teamwork", "20261204-manual-attribution")
  const attributionState = JSON.parse(readFileSync(join(attributionDir, "state.json"), "utf8"))
  attributionState.sessionAttribution = { ses_attribution_child: { taskId: "task-1", round: 1, role: "worker", agent: "team/worker" } }
  writeFileSync(join(attributionDir, "state.json"), JSON.stringify(attributionState, null, 2))
  await offlineTools.cost.execute({ sessionId: "20261204-manual-attribution", addUsd: 0.2 }, { sessionID: "ses_attribution_child" })
  const attributed = JSON.parse(readFileSync(join(attributionDir, "costs.json"), "utf8"))
  assert.strictEqual(attributed.byTask["task-1"], 0.2)
  assert.strictEqual(attributed.byTask._unattributed, undefined)

  // 8. Crash after costs.json but before snapshots.json is replay-safe.
  await offlineTools.plan.execute({ sessionId: "20261204-cost-snapshot-crash", tasks: [{ id: "task-1" }] }, { sessionID: "ses_crash_root" })
  const crashDir = join(testDir, ".opencode", "teamwork", "20261204-cost-snapshot-crash")
  const crashState = JSON.parse(readFileSync(join(crashDir, "state.json"), "utf8"))
  crashState.sessionAttribution = { ses_crash_child: { taskId: "task-1", round: 1, role: "worker", agent: "team/worker" } }
  writeFileSync(join(crashDir, "state.json"), JSON.stringify(crashState, null, 2))
  const db3 = new DatabaseSync(dbPath)
  db3.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_crash_root", null, "team/sentinel", 0, 0, 0, 0, 0, 0)
  db3.prepare("INSERT INTO session_v2 (id,parent_id,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?)").run("ses_crash_child", "ses_crash_root", "team/worker", 0.3, 10, 2, 0, 0, 0)
  db3.close()
  const snapshotsFile = join(crashDir, "snapshots.json")
  rmSync(snapshotsFile)
  mkdirSync(snapshotsFile)
  let snapshotWriteFailed = false
  try { await offlineTools.cost.execute({ sessionId: "20261204-cost-snapshot-crash" }, { sessionID: "ses_crash_root" }) } catch { snapshotWriteFailed = true }
  assert(snapshotWriteFailed, "fixture must fail snapshot commit after persisting the pending ledger transaction")
  assert.strictEqual(JSON.parse(readFileSync(join(crashDir, "costs.json"), "utf8")).spentUsd, 0.3)
  rmSync(snapshotsFile, { recursive: true, force: true })
  await offlineTools.cost.execute({ sessionId: "20261204-cost-snapshot-crash" }, { sessionID: "ses_crash_root" })
  const afterReplay = JSON.parse(readFileSync(join(crashDir, "costs.json"), "utf8"))
  assert.strictEqual(afterReplay.spentUsd, 0.3, "snapshot replay must not count the same usage twice")
  assert.strictEqual(afterReplay.pendingSnapshot, undefined)

  console.log("✓ test-cost passed: session tree aggregation & manual fallback verified")
} finally {
  rmSync(testDir, { recursive: true, force: true })
}
