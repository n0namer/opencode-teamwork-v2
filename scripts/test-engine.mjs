import { registerTeamworkTools, registerTeamworkHooks, describeRun } from "../plugins/opencode-teamwork/tools.ts"
import { listTeamworkRuns, inspectTeamworkRun, pruneTeamworkWorktrees } from "../lib/runs.mjs"
import { currentModels, readRawModelMap, writeModelMap, installAgents, DEFAULT_MODELS } from "../lib/team.mjs"
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { execFileSync } from "node:child_process"
import assert from "node:assert"
import { createHash } from "node:crypto"

const testDir = mkdtempSync(join(tmpdir(), "teamwork-engine-test-"))
execFileSync("git", ["init"], { cwd: testDir, stdio: "ignore" })
execFileSync("git", ["config", "user.name", "Teamwork QA"], { cwd: testDir })
execFileSync("git", ["config", "user.email", "teamwork-qa@example.invalid"], { cwd: testDir })
writeFileSync(join(testDir, "README.md"), "isolated Teamwork test root\n")
execFileSync("git", ["add", "README.md"], { cwd: testDir })
execFileSync("git", ["commit", "-m", "test fixture baseline"], { cwd: testDir, stdio: "ignore" })

function testAgentForSession(sessionID) {
  if (typeof sessionID !== "string") return undefined
  if (sessionID.startsWith("worker:")) return { agent: "team/worker", model: "plusvibe/z-ai/glm-5.3-flash", parentID: "sentinel:" + sessionID.split(":")[1] }
  if (sessionID.startsWith("ses_attr_worker") || sessionID === "ses_sec1_worker") return { agent: "team/worker", model: "plusvibe/z-ai/glm-5.3-flash" }
  if (sessionID.startsWith("verifier:")) return { agent: "team/verifier", model: "plusvibe/gpt-6.2-sol#medium", parentID: "sentinel:" + sessionID.split(":")[1] }
  if (sessionID.startsWith("security-auditor:")) return { agent: "team/security-auditor", model: "plusvibe/gpt-6.2-sol#medium", parentID: "sentinel:" + sessionID.split(":")[1] }
  if (sessionID.startsWith("proof-worker:")) return { agent: "team/proof-worker" }
  if (sessionID.startsWith("sentinel:")) return { agent: "team/sentinel" }
  if (sessionID === ROOT_SES) return { agent: "team/sentinel" }
  return undefined
}

function installTestTaskUpdate(tools, root) {
  const raw = tools.task_update.execute.bind(tools.task_update)
  tools.task_update.execute = async (input, context = {}) => {
    const next = { ...input }
    const runId = next.sessionId
    const taskId = next.taskId
    const stateFile = join(root, ".opencode", "teamwork", runId || "", "state.json")
    const planFile = join(root, ".opencode", "teamwork", runId || "", "plan.dag.json")
    let state = { tasks: {} }
    let plan = { tasks: [] }
    try { state = JSON.parse(readFileSync(stateFile, "utf8")) } catch {}
    try { plan = JSON.parse(readFileSync(planFile, "utf8")) } catch {}
    const current = state.tasks?.[taskId] || { status: "pending", round: 0 }
    const def = (plan.tasks || []).find((t) => t.id === taskId)
    const isVerifier = ["verifier_active", "verified_pass", "verified_fail", "pass", "fail"].includes(String(next.status))
    const agent = next.agent || (isVerifier ? "team/verifier" : (def?.agent || "team/worker"))
    const prefix = agent === "team/verifier" ? "verifier" : agent === "team/proof-worker" ? "proof-worker" : agent === "team/worker" ? "worker" : "unknown"
    const round = Number.isFinite(next.round) ? Number(next.round) : (next.status === "worker_active" ? (current.status === "verified_fail" ? (Number(current.round) || 0) + 1 : current.status === "pending" ? 1 : Number(current.round) || 1) : Number(current.round) || 1)
    const sessionID = context?.sessionID || [prefix, runId, taskId, "r" + round].join(":")
    if (next.status === "worker_done" && !next.executionReceipt) {
      const branch = def?.branch || ("teamwork/" + runId + "-" + taskId)
      try { execFileSync("git", ["rev-parse", "--verify", branch + "^{commit}"], { cwd: root, stdio: "ignore" }) }
      catch { execFileSync("git", ["branch", branch, "HEAD"], { cwd: root, stdio: "ignore" }) }
      const commitSha = execFileSync("git", ["rev-parse", "--verify", branch + "^{commit}"], { cwd: root, encoding: "utf8" }).trim()
      next.executionReceipt = { branch, commitSha, summary: next.summary || "fixture worker summary", checks: [{ name: "fixture", command: "true", exitCode: 0 }], artifacts: ["summary.md"] }
    }
    if (["verified_pass", "verified_fail", "pass", "fail"].includes(String(next.status))) {
      const existing = next.verification || {}
      const status = String(existing.status || (next.status === "verified_pass" || next.status === "pass" ? "PASS" : "FAIL")).toUpperCase()
      const passedChecks = Number.isInteger(existing.passedChecks) ? existing.passedChecks : status === "PASS" ? 5 : 4
      const totalChecks = Number.isInteger(existing.totalChecks) ? existing.totalChecks : 5
      const fatalFindings = Array.isArray(existing.fatalFindings) ? existing.fatalFindings : []
      const receiptCommit = existing.commitSha || current.executionReceipt?.commitSha || "a".repeat(40)
      const reportPath = "verify/report-" + taskId + "-round-" + round + ".json"
      const checks = Array.from({ length: totalChecks }, (_, i) => ({ name: "check-" + (i + 1), passed: i < passedChecks }))
      const report = { taskId, round, commitSha: receiptCommit, status, passedChecks, totalChecks, fatalFindings, checks }
      const verifyDir = join(root, ".opencode", "teamwork", runId, "verify")
      mkdirSync(verifyDir, { recursive: true })
      writeFileSync(join(verifyDir, "report-" + taskId + "-round-" + round + ".json"), JSON.stringify(report, null, 2))
      next.verification = { ...existing, status, passedChecks, totalChecks, fatalFindings, reportPath, commitSha: receiptCommit, round }
    }
    return raw(next, { ...context, sessionID })
  }
}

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
    session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
  }

  await registerTeamworkTools(mockCtx, testDir)
  installTestTaskUpdate(registeredTools, testDir)
  // The actual permission hook must enforce the same deny contract as agent frontmatter.
  const permissionHooks = []
  await registerTeamworkHooks({ permission: { hook: async (name, callback) => permissionHooks.push({ name, callback }) }, session: { hook: async () => {} } }, testDir)
  const permissionEvaluate = permissionHooks.find((h) => h.name === "evaluate")?.callback
  assert(permissionEvaluate, "Teamwork permission evaluate hook must be registered")
  for (const [agent, actions] of [["team/verifier", ["edit", "webfetch", "subagent"]], ["team/falsifier", ["edit", "shell", "subagent"]], ["team/scout", ["edit", "subagent"]], ["team/security-auditor", ["edit", "webfetch", "subagent"]]]) {
    for (const action of actions) { const event = { agent, action, effect: "allow" }; permissionEvaluate(event); assert.strictEqual(event.effect, "deny", agent + " must deny " + action) }
  }
  for (const [agent, action] of [["team/verifier", "shell"], ["team/security-auditor", "shell"], ["team/scout", "shell"]]) {
    const event = { agent, action, effect: "allow" }; permissionEvaluate(event); assert.strictEqual(event.effect, "allow", agent + " must retain the documented shell capability")
  }
  let missingPermissionApiRejected = false
  try { await registerTeamworkHooks({ session: { hook: async () => {} } }, testDir) } catch { missingPermissionApiRejected = true }
  assert(missingPermissionApiRejected, "missing permission API must fail closed")

  assert(registeredTools.next, "next tool must be registered")
  assert(registeredTools.task_update, "task_update tool must be registered")
  assert(registeredTools.security_audit, "security_audit tool must be registered")
  assert(registeredTools.worktree, "worktree tool must be registered")

  // ==========================================
  // Part 1: DAG Engine & Dynamic Pitfall Injection
  // ==========================================
  console.log("Testing DAG Engine & Dynamic Pitfall Injection...")

  const planRes = await registeredTools.plan.execute({
    sessionId: "20261018-000000-test",
    topology: "distributed-coding",
    tasks: [
      { id: "T1", dependsOn: [], maxRounds: 2 },
      { id: "T2", dependsOn: ["T1"], maxRounds: 2 },
    ],
  })
  assert(planRes.content.includes("Planned 2 task(s)"), "Plan should create 2 tasks")
  const defaultCosts = JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", "20261018-000000-test", "costs.json"), "utf8"))
  assert.strictEqual(defaultCosts.budgetUsd, null, "omitting budgetUsd must not invent a numeric cap")
  assert.strictEqual(defaultCosts.budgetSource, "unspecified", "omitted budget must be marked unspecified")
  assert(planRes.content.includes("Budget cap: not configured"), "plan output must disclose that no cap is configured")

  const phaseStateFile = join(testDir, ".opencode", "teamwork", "20261018-000000-test", "state.json")
  const phaseState = JSON.parse(readFileSync(phaseStateFile, "utf8"))
  const originalPhase = phaseState.phase
  phaseState.phase = "BLOCKED_BY_SECURITY"
  writeFileSync(phaseStateFile, JSON.stringify(phaseState, null, 2))
  assert(describeRun(testDir).includes("phase BLOCKED_BY_SECURITY"), "run status must preserve the actual security-blocked phase")
  phaseState.phase = originalPhase
  writeFileSync(phaseStateFile, JSON.stringify(phaseState, null, 2))
  const explicitBudgetId = "20261018-000000-budg"
  const explicitPlan = await registeredTools.plan.execute({ sessionId: explicitBudgetId, topology: "small-focused", budgetUsd: 12.5, budgetSource: "manual", tasks: [{ id: "one" }] })
  const explicitCosts = JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", explicitBudgetId, "costs.json"), "utf8"))
  assert.strictEqual(explicitCosts.budgetUsd, 12.5, "an explicit budget must be preserved")
  assert.strictEqual(explicitCosts.budgetSource, "manual")
  assert(explicitPlan.content.includes("Budget: $12.5"), "explicit budget must be shown")
  const legacyBudgetId = "20261018-000000-legb"
  await registeredTools.plan.execute({ sessionId: legacyBudgetId, topology: "small-focused", tasks: [{ id: "one" }] })
  const legacyBudgetFile = join(testDir, ".opencode", "teamwork", legacyBudgetId, "costs.json")
  const legacyBudget = JSON.parse(readFileSync(legacyBudgetFile, "utf8"))
  legacyBudget.budgetUsd = 20
  legacyBudget.budgetSource = "default"
  writeFileSync(legacyBudgetFile, JSON.stringify(legacyBudget, null, 2))
  const resumedLegacy = await registeredTools.plan.execute({ sessionId: legacyBudgetId, topology: "small-focused", tasks: [{ id: "one" }] })
  const migratedBudget = JSON.parse(readFileSync(legacyBudgetFile, "utf8"))
  assert.strictEqual(migratedBudget.budgetUsd, null, "legacy invented default budget must be cleared on resume")
  assert.strictEqual(migratedBudget.budgetSource, "unspecified")
  assert(resumedLegacy.content.includes("Budget cap: not configured"))

  // Log a known pitfall for T1
  await registeredTools.pitfall.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    round: 1,
    pitfall: "Do not assume non-empty array",
  })

  // Step 1: Initial state -> T1 readyForWorker with avoidPitfalls
  let nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.readyForWorker.length, 1, "Only T1 should be ready for worker")
  assert.strictEqual(nextRes.readyForWorker[0].id, "T1")
  assert(nextRes.readyForWorker[0].avoidPitfalls.some((p) => p.includes("Do not assume non-empty array")), "Pitfall should be injected into readyForWorker")
  assert.strictEqual(nextRes.readyForVerifier.length, 0)

  // A dependent task cannot start or become terminal before its dependency passes.
  const depBypass = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "worker_active", agent: "team/worker" })
  assert(depBypass.content.includes("dependency T1 has not passed"), "worker_active must enforce DAG dependencies")
  const directPass = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "verified_pass", agent: "team/verifier" })
  assert(directPass.content.startsWith("Error:"), "pending -> verified_pass must be rejected")
  assert.strictEqual(JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", "20261018-000000-test", "state.json"), "utf8")).tasks.T2.status, "pending", "rejected terminal update must not mutate state")

  // Invalid DAGs are refused before a run directory is written.
  for (const [sid, tasks, expected] of [
    ["20261018-000000-unknown-dep", [{ id: "A", dependsOn: ["MISSING"] }], "unknown task"],
    ["20261018-000000-self-dep", [{ id: "A", dependsOn: ["A"] }], "cannot depend on itself"],
    ["20261018-000000-cycle", [{ id: "A", dependsOn: ["B"] }, { id: "B", dependsOn: ["A"] }], "cycle detected"],
    ["20261018-000000-duplicate", [{ id: "A" }, { id: "A" }], "duplicate task id"],
  ]) {
    const invalid = await registeredTools.plan.execute({ sessionId: sid, topology: "distributed-coding", tasks })
    assert(invalid.content.includes(expected), "invalid DAG " + sid + " must be refused: " + invalid.content)
  }

  // Step 2: Worker starts T1 -> worker_active
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "worker_active" })
  const lifecycleStateFile = join(testDir, ".opencode", "teamwork", "20261018-000000-test", "state.json")
  const stateAfterWorkerStart = JSON.parse(readFileSync(lifecycleStateFile, "utf8"))
  const firstWorkerSession = stateAfterWorkerStart.tasks.T1.workerSessionId
  assert(stateAfterWorkerStart.sessionAttribution[firstWorkerSession], "worker session must be recorded in append-only session attribution")
  assert.strictEqual(stateAfterWorkerStart.sessionAttribution[firstWorkerSession].taskId, "T1")
  assert.strictEqual(stateAfterWorkerStart.sessionAttribution[firstWorkerSession].round, 1)
  assert.strictEqual(stateAfterWorkerStart.sessionAttribution[firstWorkerSession].role, "worker")
  assert.strictEqual(stateAfterWorkerStart.sessionAttribution[firstWorkerSession].model, "plusvibe/z-ai/glm-5.3-flash")
  assert(stateAfterWorkerStart.sessionAttribution[firstWorkerSession].startedAt, "worker start timestamp must be recorded")
  const eventsFile = join(testDir, ".opencode", "teamwork", "20261018-000000-test", "events.jsonl")
  const eventsAfterWorkerStart = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).length
  const replayWorkerStart = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "worker_active" })
  assert.strictEqual(replayWorkerStart.idempotent, true, "same worker session/round replay must be idempotent")
  assert.strictEqual(readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).length, eventsAfterWorkerStart, "idempotent replay must not append a duplicate event")
  const missingExecutionReceipt = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "worker_done", executionReceipt: {} })
  assert(missingExecutionReceipt.content.startsWith("Error:"), "worker_done without a valid execution receipt must be rejected")
  assert.strictEqual(JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", "20261018-000000-test", "state.json"), "utf8")).tasks.T1.status, "worker_active", "invalid execution receipt must not advance state")
  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.readyForWorker.length, 0)
  assert.strictEqual(nextRes.inProgress.length, 1)
  assert.strictEqual(nextRes.inProgress[0].id, "T1")

  // Step 3: Worker commits -> worker_done
  await registeredTools.task_update.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    status: "worker_done",
    branch: "teamwork/20261018-000000-test-T1",
    summary: "Implemented T1",
  })
  const stateAfterWorkerDone = JSON.parse(readFileSync(lifecycleStateFile, "utf8"))
  const workerAttribution = stateAfterWorkerDone.sessionAttribution[firstWorkerSession]
  assert(workerAttribution.finishedAt, "worker finish timestamp must be recorded")
  assert(Number.isFinite(workerAttribution.elapsedMs) && workerAttribution.elapsedMs >= 0, "worker elapsed time must be machine-readable and non-negative")
  const workerDoneEvent = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).findLast((event) => event.taskId === "T1" && event.to === "worker_done")
  assert.strictEqual(workerDoneEvent.childSessionId, firstWorkerSession)
  assert.strictEqual(workerDoneEvent.model, "plusvibe/z-ai/glm-5.3-flash")
  assert(Number.isFinite(workerDoneEvent.elapsedMs) && workerDoneEvent.elapsedMs >= 0)
  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.readyForVerifier.length, 1)
  assert.strictEqual(nextRes.readyForVerifier[0].id, "T1")

  // Step 4: Verifier fails T1 (round 1) -> readyForWorker again for round 2
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "verifier_active", round: 1 })
  const stateAfterVerifierStart = JSON.parse(readFileSync(lifecycleStateFile, "utf8"))
  const firstVerifierSession = stateAfterVerifierStart.tasks.T1.verifierSessionId
  assert.strictEqual(stateAfterVerifierStart.sessionAttribution[firstVerifierSession].role, "verifier")
  assert.strictEqual(stateAfterVerifierStart.sessionAttribution[firstVerifierSession].model, "plusvibe/gpt-6.2-sol#medium")
  await registeredTools.task_update.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    status: "verified_fail",
    feedback: "Fix edge case in validation",
  })
  const stateAfterVerifierDone = JSON.parse(readFileSync(lifecycleStateFile, "utf8"))
  const verifierAttribution = stateAfterVerifierDone.sessionAttribution[firstVerifierSession]
  assert(verifierAttribution.finishedAt, "verifier finish timestamp must be recorded")
  assert(Number.isFinite(verifierAttribution.elapsedMs) && verifierAttribution.elapsedMs >= 0, "verifier elapsed time must be machine-readable and non-negative")
  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.readyForWorker.length, 1)
  assert.strictEqual(nextRes.readyForWorker[0].id, "T1")
  assert.strictEqual(nextRes.readyForWorker[0].round, 2, "Should advance to round 2")
  assert.strictEqual(nextRes.readyForWorker[0].feedback, "Fix edge case in validation")

  // Step 5: T1 passes on round 2
  await registeredTools.task_update.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    status: "worker_active",
    round: 2,
  })
  await registeredTools.task_update.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    status: "worker_done",
  })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "verifier_active", round: 2 })
  const badVerificationReceipt = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "verified_pass", verification: { status: "PASS", passedChecks: 5, totalChecks: 5, fatalFindings: [], commitSha: "b".repeat(40), round: 2, reportPath: "wrong.json" } })
  assert(badVerificationReceipt.content.startsWith("Error:"), "verification receipt for a different commit must be rejected")
  assert.strictEqual(JSON.parse(readFileSync(join(testDir, ".opencode", "teamwork", "20261018-000000-test", "state.json"), "utf8")).tasks.T1.status, "verifier_active", "invalid verification receipt must not advance state")
  await registeredTools.task_update.execute({
    sessionId: "20261018-000000-test",
    taskId: "T1",
    status: "verified_pass",
    verification: { status: "PASS", passedChecks: 5, totalChecks: 5 },
  })

  // Step 6: T1 passed -> T2 is unblocked and ready for worker!
  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.readyForWorker.length, 1)
  assert.strictEqual(nextRes.readyForWorker[0].id, "T2", "T2 should now be ready for worker")
  const resumeAfterT1 = await registeredTools.resume.execute({ sessionId: "20261018-000000-test" })
  assert(!resumeAfterT1.content.includes("T1: verified_pass"), "resume must treat verified_pass as terminal")
  const eventsBeforePassReplay = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).length
  const replayPass = await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T1", status: "verified_pass" })
  assert.strictEqual(replayPass.idempotent, true, "same verification receipt replay must be idempotent")
  assert.strictEqual(readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).length, eventsBeforePassReplay, "verified replay must not append a duplicate event")

  // Step 7: T2 passes -> Pre-merge security gate triggers!
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "worker_active" })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "worker_done" })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "verifier_active" })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-test", taskId: "T2", status: "verified_pass" })
  const resumeAfterAll = await registeredTools.resume.execute({ sessionId: "20261018-000000-test" })
  assert(resumeAfterAll.content.includes("all 2 tasks passed verification"), "resume must report verified tasks")
  assert(resumeAfterAll.content.includes("Continue at phase TASK_AUDIT"), "resume must not call the run complete before task audits and merges")
  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.status, "READY_FOR_TASK_AUDIT", "Task-scoped audit must precede any merge-authorizing run audit")

  const securityCheckIds = ["filesystem-write-boundary", "shell-command-boundary", "network-boundary", "worktree-path-boundary", "permission-hook"]
  const securityEvidenceDir = join(testDir, ".opencode", "teamwork", "20261018-000000-test", "verify", "security-evidence")
  mkdirSync(securityEvidenceDir, { recursive: true })
  const makeSecurityCheck = (id, status, extra = {}) => {
    const proof = { checkId: id, status, method: "automated-fixture", result: status, exitCode: status === "PASS" ? 0 : 1, observedAt: new Date().toISOString() }
    const bytes = JSON.stringify(proof, null, 2) + "\n"
    const file = join(securityEvidenceDir, id + ".json")
    writeFileSync(file, bytes)
    return { id, status, required: true, evidence: { path: "verify/security-evidence/" + id + ".json", sha256: createHash("sha256").update(bytes).digest("hex") }, ...extra }
  }
  const securityChecks = securityCheckIds.map((id) => makeSecurityCheck(id, "PASS"))

  // Step 8: An unbound legacy audit cannot authorize or block a task merge
  const failAuditRes = await registeredTools.security_audit.execute({
    sessionId: "20261018-000000-test",
    status: "PASS", // deliberately forged; the reducer must ignore this field
    findings: [{ id: "SEC-1", severity: "Critical", description: "Hardcoded API key in config", location: "config.js:10" }],
    checks: securityCheckIds.map((id) => makeSecurityCheck(id, id === "shell-command-boundary" ? "FAIL" : "PASS")),
    summary: "Critical secret detected",
  }, { sessionID: "security-auditor:20261018-000000-test:round1" })
  assert.strictEqual(failAuditRes.status, "FAIL")

  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.status, "READY_FOR_TASK_AUDIT", "unbound legacy audit must not replace the required task-scoped audit")

  // Evidence must be an actual in-run artifact with a matching SHA-256 and metadata.
  const invalidEvidenceRes = await registeredTools.security_audit.execute({
    sessionId: "20261018-000000-test",
    findings: [],
    checks: securityCheckIds.map((id, i) => { const c = makeSecurityCheck(id, "PASS"); return i === 0 ? { ...c, evidence: { ...c.evidence, sha256: "0".repeat(64) } } : c }),
  }, { sessionID: "security-auditor:20261018-000000-test:round1" })
  assert.strictEqual(invalidEvidenceRes.status, "FAIL", "security audit must reject caller-asserted PASS without matching evidence hash")
  const invalidEvidenceReport = JSON.parse(readFileSync(invalidEvidenceRes.reportPath, "utf8"))
  assert(invalidEvidenceReport.checkSummary.invalidEvidence.includes("filesystem-write-boundary"), "invalid evidence must be named in the receipt")
  // A symlinked parent directory must be rejected even when the target file itself is regular.
  {
    const symlinkRun = "20261018-000000-parent-link"
    await registeredTools.plan.execute({ sessionId: symlinkRun, topology: "small-focused", tasks: [{ id: "one" }] }, { sessionID: "sentinel:" + symlinkRun })
    const runDir = join(testDir, ".opencode", "teamwork", symlinkRun)
    const verifyPath = join(runDir, "verify")
    const outsideDir = mkdtempSync(join(tmpdir(), "teamwork-outside-"))
    let junctionCreated = false
    try { execFileSync("cmd.exe", ["/c", "mklink", "/J", verifyPath, outsideDir], { stdio: ["pipe", "pipe", "pipe"] }); junctionCreated = true } catch {}
    if (junctionCreated) {
      await assert.rejects(
        () => registeredTools.security_audit.execute({ sessionId: symlinkRun, checks: [], findings: [] }, { sessionID: "security-auditor:" + symlinkRun + ":round1" }),
        /symlinked Teamwork parent/,
        "security audit must refuse a symlinked verify parent before writing outside the run",
      )
      assert.strictEqual(existsSync(join(outsideDir, "security-audit.json")), false, "no audit artifact may be written through a junction")
      console.log("✓ symlinked verify parent is refused for run artifact writes")
    } else {
      console.log("- junction negative test unavailable on this Windows policy; path guard remains covered by leaf/path tests")
    }
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  // Step 8b: The five mandatory check IDs form a fail-closed PASS floor. A mandatory
  // check reported UNSUPPORTED must derive FAIL even when the caller asserts
  // required:false, and a mandatory id cannot be smuggled out by an extra check id.
  {
    const floorRes = await registeredTools.security_audit.execute({
      sessionId: "20261018-000000-test",
      findings: [],
      checks: securityCheckIds.map((id, i) => (i === 0 ? makeSecurityCheck(id, "UNSUPPORTED", { required: false }) : makeSecurityCheck(id, "PASS"))),
    }, { sessionID: "security-auditor:20261018-000000-test:round1" })
    assert.notStrictEqual(floorRes.status, "PASS", "a required:false downgrade attempt must never produce PASS")
    assert.strictEqual(floorRes.status, "FAIL", "a mandatory check reported UNSUPPORTED with required:false must derive FAIL")
    const floorReport = JSON.parse(readFileSync(floorRes.reportPath, "utf8"))
    assert(floorReport.checkSummary.requiredUnsupported.includes("filesystem-write-boundary"), "the downgraded mandatory check id must be named in requiredUnsupported")
    assert.strictEqual(floorReport.checks.find((c) => c.id === "filesystem-write-boundary").required, true, "recorded required flag must stay true for mandatory ids")
    const smuggleRes = await registeredTools.security_audit.execute({
      sessionId: "20261018-000000-test",
      findings: [],
      checks: [...securityCheckIds.slice(0, 4).map((id) => makeSecurityCheck(id, "PASS")), makeSecurityCheck("permission-hook-bypass", "PASS")],
    }, { sessionID: "security-auditor:20261018-000000-test:round1" })
    assert.strictEqual(smuggleRes.status, "FAIL", "replacing a mandatory id with an extra check id must derive FAIL (missing + unknown)")
    const smuggleReport = JSON.parse(readFileSync(smuggleRes.reportPath, "utf8"))
    assert(smuggleReport.checkSummary.missing.includes("permission-hook"), "the omitted mandatory id must be reported missing")
    assert(smuggleReport.checkSummary.unknown.includes("permission-hook-bypass"), "the smuggled extra id must be reported unknown")
    console.log("✓ mandatory audit PASS floor verified (UNSUPPORTED + required:false derives FAIL; smuggling refused)")
  }

  // Step 9: A passing unbound legacy report still cannot authorize a merge
  const passSecurityChecks = securityCheckIds.map((id) => makeSecurityCheck(id, "PASS"))
  const passAuditRes = await registeredTools.security_audit.execute({
    sessionId: "20261018-000000-test",
    status: "FAIL", // deliberately forged; the reducer derives PASS from checks/findings
    findings: [{ id: "SEC-2", severity: "Low", description: "Missing cache header", location: "server.js:20" }],
    checks: passSecurityChecks,
    summary: "All critical/high issues resolved",
  }, { sessionID: "security-auditor:20261018-000000-test:round1" })
  assert.strictEqual(passAuditRes.status, "PASS")
  const forgedCaller = await registeredTools.security_audit.execute({ sessionId: "20261018-000000-test", checks: passSecurityChecks, findings: [] }, { sessionID: "worker:20261018-000000-test:T1:r1" })
  assert(forgedCaller.content.startsWith("Error:"), "worker must not be able to submit an independent security audit receipt")

  nextRes = await registeredTools.next.execute({ sessionId: "20261018-000000-test" })
  assert.strictEqual(nextRes.status, "READY_FOR_TASK_AUDIT", "unbound legacy PASS must not bypass task-scoped audit and merge gates")

  console.log("✓ DAG engine, dynamic pitfall injection & security gate verified")

  // Execution receipts must match the actual task branch tip in a Git repository.
  {
    const receiptRoot = mkdtempSync(join(testDir, "receipt-git-"))
    const receiptTools = {}
    const receiptCtx = { tool: { transform: async (cb) => cb({ namespace: () => {}, add: (tool) => (receiptTools[tool.name] = tool) }) }, session: { get: async ({ sessionID }) => testAgentForSession(sessionID) } }
    execFileSync("git", ["init"], { cwd: receiptRoot, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "Teamwork Test"], { cwd: receiptRoot })
    execFileSync("git", ["config", "user.email", "teamwork-test@example.invalid"], { cwd: receiptRoot })
    writeFileSync(join(receiptRoot, "README.md"), "initial\n")
    execFileSync("git", ["add", "README.md"], { cwd: receiptRoot })
    execFileSync("git", ["commit", "-m", "initial"], { cwd: receiptRoot, stdio: "ignore" })
    const RUN = "20261018-000000-receipt"
    const TASK = "A"
    const branch = "teamwork/" + RUN + "-" + TASK
    execFileSync("git", ["checkout", "-b", branch], { cwd: receiptRoot, stdio: "ignore" })
    writeFileSync(join(receiptRoot, "change.txt"), "committed task change\n")
    execFileSync("git", ["add", "change.txt"], { cwd: receiptRoot })
    execFileSync("git", ["commit", "-m", "task change"], { cwd: receiptRoot, stdio: "ignore" })
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: receiptRoot, encoding: "utf8" }).trim()
    await registerTeamworkTools(receiptCtx, receiptRoot)
    await receiptTools.plan.execute({ sessionId: RUN, topology: "small-focused", tasks: [{ id: TASK }] })
    const workerSession = "worker:" + RUN + ":" + TASK + ":r1"
    await receiptTools.task_update.execute({ sessionId: RUN, taskId: TASK, status: "worker_active", round: 1 }, { sessionID: workerSession })
    const baseReceipt = { branch, commitSha, summary: "committed task change", checks: [{ name: "git diff check", command: "git diff --check", exitCode: 0 }], artifacts: ["summary.md"] }
    const wrong = await receiptTools.task_update.execute({ sessionId: RUN, taskId: TASK, status: "worker_done", round: 1, executionReceipt: { ...baseReceipt, commitSha: "b".repeat(40) } }, { sessionID: workerSession })
    assert(wrong.content.startsWith("Error:"), "worker commit SHA must match the actual task branch tip")
    assert.strictEqual(JSON.parse(readFileSync(join(receiptRoot, ".opencode", "teamwork", RUN, "state.json"), "utf8")).tasks[TASK].status, "worker_active")
    const good = await receiptTools.task_update.execute({ sessionId: RUN, taskId: TASK, status: "worker_done", round: 1, executionReceipt: baseReceipt }, { sessionID: workerSession })
    assert(good.content.startsWith("Task A updated: status=worker_done"), "matching execution receipt must be accepted")
    console.log("✓ execution receipt is bound to the actual Git branch tip (temporary Git repo)")
  }

  // Bounded worker pool, live-session gate for 5 -> 8, and three immediate refills.
  {
    const RUN = "20261018-000000-capacity"
    const taskIds = Array.from({ length: 11 }, (_, i) => "T" + String(i + 1).padStart(2, "0"))
    const planned = await registeredTools.plan.execute({ sessionId: RUN, topology: "distributed-coding", maxConcurrentWorkers: 5, tasks: taskIds.map((id) => ({ id, agent: "team/worker" })) })
    assert(planned.content.includes(RUN), "capacity test plan must be created")
    for (const id of taskIds.slice(0, 4)) await registeredTools.task_update.execute({ sessionId: RUN, taskId: id, status: "worker_active", round: 1 })
    const earlyRaise = await registeredTools.next.execute({ sessionId: RUN, maxConcurrentWorkers: 8 }, { sessionID: "sentinel:" + RUN })
    assert(earlyRaise.content.startsWith("Error:"), "capacity must not rise before five live workers are read back")
    await registeredTools.task_update.execute({ sessionId: RUN, taskId: taskIds[4], status: "worker_active", round: 1 })
    const atFive = await registeredTools.next.execute({ sessionId: RUN })
    assert.strictEqual(atFive.workerCapacity.limit, 5)
    assert.strictEqual(atFive.workerCapacity.active, 5)
    assert.strictEqual(atFive.workerCapacity.available, 0)
    assert.strictEqual(atFive.workerCapacity.live, 5, "five active workers must be confirmed by live session readback")
    assert.strictEqual(atFive.workerSessions.length, 5)
    assert(atFive.workerSessions.every((x) => x.live && x.agent === "team/worker"), "all five sessions must be real worker-role readbacks")
    const raised = await registeredTools.next.execute({ sessionId: RUN, maxConcurrentWorkers: 8 }, { sessionID: "sentinel:" + RUN })
    assert.strictEqual(raised.workerCapacity.limit, 8, "capacity may rise to eight only after five live workers")
    assert.strictEqual(raised.workerCapacity.available, 3)
    for (const id of raised.readyForWorker.map((t) => t.id)) await registeredTools.task_update.execute({ sessionId: RUN, taskId: id, status: "worker_active", round: 1 })
    const atEight = await registeredTools.next.execute({ sessionId: RUN })
    assert.strictEqual(atEight.workerCapacity.active, 8)
    assert.strictEqual(atEight.workerCapacity.live, 8)
    assert.strictEqual(atEight.readyForWorker.length, 0)
    let refills = 0
    for (const finished of taskIds.slice(0, 3)) {
      await registeredTools.task_update.execute({ sessionId: RUN, taskId: finished, status: "worker_done", round: 1 })
      const refill = await registeredTools.next.execute({ sessionId: RUN })
      assert.strictEqual(refill.workerCapacity.available, 1, "one completed worker must free exactly one slot")
      assert.strictEqual(refill.readyForWorker.length, 1, "next must return exactly one task for immediate refill")
      const nextId = refill.readyForWorker[0].id
      assert(!taskIds.slice(0, 8).includes(nextId), "refill must be a distinct queued task")
      await registeredTools.task_update.execute({ sessionId: RUN, taskId: nextId, status: "worker_active", round: 1 })
      refills++
    }
    assert.strictEqual(refills, 3, "at least three immediate slot refills must be exercised")
    console.log("✓ bounded pool 5 -> 8 and 3 refill transitions verified with mocked session registry; live OpenCode canary not exercised")
  }

  // ==========================================
  // Part 2: Max Rounds & Deadlock Detection
  // ==========================================
  console.log("Testing Max Rounds & Deadlock Detection...")

  await registeredTools.plan.execute({
    sessionId: "20261018-000000-deadlock",
    topology: "distributed-coding",
    tasks: [
      { id: "A", dependsOn: [], maxRounds: 1 },
      { id: "B", dependsOn: ["A"], maxRounds: 2 },
    ],
  })

  // Task A fails at round 1 (maxRounds is 1) -> transitions to blocked
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-deadlock", taskId: "A", status: "worker_active", round: 1 })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-deadlock", taskId: "A", status: "worker_done", round: 1 })
  await registeredTools.task_update.execute({ sessionId: "20261018-000000-deadlock", taskId: "A", status: "verifier_active", round: 1 })
  const updateBlockRes = await registeredTools.task_update.execute({
    sessionId: "20261018-000000-deadlock",
    taskId: "A",
    status: "verified_fail",
    round: 1,
    feedback: "max rounds exhausted",
  })
  assert.strictEqual(updateBlockRes.status, "blocked", "Task should be blocked when round >= maxRounds")

  const deadlockNext = await registeredTools.next.execute({ sessionId: "20261018-000000-deadlock" })
  assert.strictEqual(deadlockNext.status, "DEADLOCK", "Should report DEADLOCK when all runnable paths are blocked")

  console.log("✓ Max rounds & deadlock detection verified")

  // ==========================================
  // Part 3: Git Worktree Operations & Synthesizer Conflict Artifact
  // ==========================================
  console.log("Testing Git Worktree Tool & Conflict Resolution...")

  const gitRepoDir = mkdtempSync(join(tmpdir(), "teamwork-git-test-"))
  try {
    execFileSync("git", ["init"], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })
    execFileSync("git", ["config", "user.name", "Test Runner"], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })
    writeFileSync(join(gitRepoDir, "README.md"), "# Teamwork Test Repo\n")
    execFileSync("git", ["add", "README.md"], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })
    execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })

    const gitTools = {}
    await registerTeamworkTools(
      {
        tool: {
          transform: async (cb) => {
            await cb({
              namespace: () => {},
              add: (tool) => { gitTools[tool.name] = tool },
            })
          },
        },
        session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
      },
      gitRepoDir,
    )
    installTestTaskUpdate(gitTools, gitRepoDir)

    const gitSessionId = `20261018-000000-${Math.random().toString(16).slice(2, 6)}`
    const sentinelSession = "sentinel:" + gitSessionId
    const workerSession = "worker:" + gitSessionId + ":feature-1:r1"
    const verifierSession = "verifier:" + gitSessionId + ":feature-1:r1"
    const auditorSession = "security-auditor:" + gitSessionId + ":round1"
    await gitTools.plan.execute({ sessionId: gitSessionId, topology: "distributed-coding", tasks: [{ id: "feature-1" }, { id: "feature-2" }] })

    // Worktree base is configuration, but it must be absolute, outside the project, and non-symlinked.
    const savedWorktreesDir = process.env.TEAMWORK_WORKTREES_DIR
    process.env.TEAMWORK_WORKTREES_DIR = "relative-worktrees"
    const relativeBaseRefused = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "setup", role: "sentinel" }, { sessionID: sentinelSession })
    assert(relativeBaseRefused.content.includes("must be an absolute path"), "relative TEAMWORK_WORKTREES_DIR must fail closed")
    process.env.TEAMWORK_WORKTREES_DIR = join(gitRepoDir, "inside-repo-worktrees")
    const insideBaseRefused = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "setup", role: "sentinel" }, { sessionID: sentinelSession })
    assert(insideBaseRefused.content.includes("outside the project root"), "worktree base inside the project must fail closed")
    if (savedWorktreesDir === undefined) delete process.env.TEAMWORK_WORKTREES_DIR
    else process.env.TEAMWORK_WORKTREES_DIR = savedWorktreesDir

    const sentinelSetup = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "setup", role: "sentinel" }, { sessionID: sentinelSession })
    assert(sentinelSetup.worktreePath, "Sentinel worktree path should be returned")
    assert.strictEqual(sentinelSetup.branch, `teamwork/base-${gitSessionId}`)

    const workerSetup = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "setup", role: "worker", taskId: "feature-1" }, { sessionID: sentinelSession })
    assert(workerSetup.worktreePath, "Worker worktree path should be returned")
    assert.strictEqual(workerSetup.branch, `teamwork/${gitSessionId}-feature-1`)

    writeFileSync(join(workerSetup.worktreePath, "feature.txt"), "hello world\n")
    execFileSync("git", ["add", "feature.txt"], { cwd: workerSetup.worktreePath, stdio: ["pipe", "pipe", "pipe"] })
    execFileSync("git", ["commit", "-m", "Add feature.txt"], { cwd: workerSetup.worktreePath, stdio: ["pipe", "pipe", "pipe"] })
    const branch = workerSetup.branch
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workerSetup.worktreePath, encoding: "utf8" }).trim()

    const diffRes = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "diff", taskId: "feature-1" })
    assert(diffRes.hasChanges, "Diff should detect worker changes")
    assert(diffRes.content.includes("feature.txt"), "Diff content should mention feature.txt")

    const prematureMerge = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "merge", taskId: "feature-1" }, { sessionID: sentinelSession })
    assert(prematureMerge.content.startsWith("Error:"), "merge must refuse a task that has not passed independent verification")

    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-1", status: "worker_active", round: 1 }, { sessionID: workerSession })
    const executionReceipt = { branch, commitSha, summary: "feature implementation", checks: [{ name: "git diff check", command: "git diff --check", exitCode: 0 }], artifacts: ["feature.txt"] }
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-1", status: "worker_done", round: 1, executionReceipt }, { sessionID: workerSession })
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-1", status: "verifier_active", round: 1 }, { sessionID: verifierSession })
    const verification = { status: "PASS", passedChecks: 1, totalChecks: 1, fatalFindings: [], commitSha, round: 1, reportPath: "verify/report-feature-1-round-1.json" }
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-1", status: "verified_pass", round: 1, verification }, { sessionID: verifierSession })

    const securityEvidenceDir = join(gitRepoDir, ".opencode", "teamwork", gitSessionId, "verify", "security-evidence")
    mkdirSync(securityEvidenceDir, { recursive: true })
    const auditChecks = ["filesystem-write-boundary", "shell-command-boundary", "network-boundary", "worktree-path-boundary", "permission-hook"].map((id) => {
      const proof = { checkId: id, status: "PASS", method: "automated-fixture", result: "PASS", exitCode: 0, observedAt: new Date().toISOString() }
      const bytes = JSON.stringify(proof, null, 2) + "\n"
      writeFileSync(join(securityEvidenceDir, id + ".json"), bytes)
      return { id, status: "PASS", required: true, evidence: { path: "verify/security-evidence/" + id + ".json", sha256: createHash("sha256").update(bytes).digest("hex") } }
    })
    const auditRes = await gitTools.security_audit.execute({ sessionId: gitSessionId, scope: "task", taskId: "feature-1", branch, commitSha, findings: [], checks: auditChecks }, { sessionID: auditorSession })
    assert.strictEqual(auditRes.status, "PASS", "task-scoped audit must be bound to the exact verified branch SHA")

    const mergeRes = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "merge", taskId: "feature-1" }, { sessionID: sentinelSession })
    assert(mergeRes.merged, "audited and verified task merge should succeed")
    assert(!mergeRes.conflict)
    const mergeReplay = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "merge", taskId: "feature-1" }, { sessionID: sentinelSession })
    assert(mergeReplay.idempotent, "task merge replay must not create a second terminal effect")

    const prematureCleanup = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "cleanup" }, { sessionID: sentinelSession })
    assert(prematureCleanup.content.includes("blocked until final_merge"), "cleanup must refuse before run audit and final merge receipts are accepted")

    // Simulate a process crash after Git commits the task merge but before Teamwork
    // persists its receipt. A replay must recover the receipt without another merge.
    const crashWorkerSetup = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "setup", role: "worker", taskId: "feature-2" }, { sessionID: sentinelSession })
    assert(crashWorkerSetup.worktreePath, "Crash-recovery worker worktree should be returned")
    writeFileSync(join(crashWorkerSetup.worktreePath, "feature-2.txt"), "crash recovery\n")
    execFileSync("git", ["add", "feature-2.txt"], { cwd: crashWorkerSetup.worktreePath, stdio: ["pipe", "pipe", "pipe"] })
    execFileSync("git", ["commit", "-m", "Add feature-2"], { cwd: crashWorkerSetup.worktreePath, stdio: ["pipe", "pipe", "pipe"] })
    const crashBranch = crashWorkerSetup.branch
    const crashCommitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: crashWorkerSetup.worktreePath, encoding: "utf8" }).trim()
    const crashWorkerSession = "worker:" + gitSessionId + ":feature-2:r1"
    const crashVerifierSession = "verifier:" + gitSessionId + ":feature-2:r1"
    const crashAuditorSession = "security-auditor:" + gitSessionId + ":feature-2"
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-2", status: "worker_active", round: 1 }, { sessionID: crashWorkerSession })
    const crashExecutionReceipt = { branch: crashBranch, commitSha: crashCommitSha, summary: "feature-2 implementation", checks: [{ name: "git diff check", command: "git diff --check", exitCode: 0 }], artifacts: ["feature-2.txt"] }
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-2", status: "worker_done", round: 1, executionReceipt: crashExecutionReceipt }, { sessionID: crashWorkerSession })
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-2", status: "verifier_active", round: 1 }, { sessionID: crashVerifierSession })
    const crashVerification = { status: "PASS", passedChecks: 1, totalChecks: 1, fatalFindings: [], commitSha: crashCommitSha, round: 1, reportPath: "verify/report-feature-2-round-1.json" }
    await gitTools.task_update.execute({ sessionId: gitSessionId, taskId: "feature-2", status: "verified_pass", round: 1, verification: crashVerification }, { sessionID: crashVerifierSession })
    const crashAudit = await gitTools.security_audit.execute({ sessionId: gitSessionId, scope: "task", taskId: "feature-2", branch: crashBranch, commitSha: crashCommitSha, findings: [], checks: auditChecks }, { sessionID: crashAuditorSession })
    assert.strictEqual(crashAudit.status, "PASS", "second task must have an independently bound task audit")

    execFileSync("git", ["merge", "--no-ff", crashBranch, "-m", "Simulated crash after task merge"], { cwd: sentinelSetup.worktreePath, stdio: ["pipe", "pipe", "pipe"] })
    const sentinelAfterCrash = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sentinelSetup.worktreePath, encoding: "utf8" }).trim()
    const recoveredTaskMerge = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "merge", taskId: "feature-2" }, { sessionID: sentinelSession })
    assert(recoveredTaskMerge.merged && recoveredTaskMerge.idempotent, "task merge replay must recover after Git merge succeeded")
    assert.strictEqual(recoveredTaskMerge.receipt.recoveredAfterCrash, true, "task recovery receipt must identify crash recovery")
    const taskEventsFile = join(gitRepoDir, ".opencode", "teamwork", gitSessionId, "events.jsonl")
    const taskMergeEventCount = readFileSync(taskEventsFile, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.event === "task_merged" && event.taskId === "feature-2").length
    assert.strictEqual(taskMergeEventCount, 1, "task crash recovery must append exactly one merge event")
    const taskReplay = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "merge", taskId: "feature-2" }, { sessionID: sentinelSession })
    assert(taskReplay.idempotent, "recovered task merge replay must be idempotent")
    assert.strictEqual(execFileSync("git", ["rev-parse", "HEAD"], { cwd: sentinelSetup.worktreePath, encoding: "utf8" }).trim(), sentinelAfterCrash, "task replay must not create another merge commit")
    assert.strictEqual(readFileSync(taskEventsFile, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.event === "task_merged" && event.taskId === "feature-2").length, 1, "task replay must not append a duplicate terminal event")

    // Simulate the same crash window for final_merge: the original branch has
    // the exact audited merge commit, but state.json has no final receipt yet.
    const runAuditorSession = "security-auditor:" + gitSessionId + ":run"
    const sentinelHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sentinelSetup.worktreePath, encoding: "utf8" }).trim()
    const runAudit = await gitTools.security_audit.execute({ sessionId: gitSessionId, scope: "run", branch: "teamwork/base-" + gitSessionId, commitSha: sentinelHead, findings: [], checks: auditChecks }, { sessionID: runAuditorSession })
    assert.strictEqual(runAudit.status, "PASS", "run audit must bind to the fully merged Sentinel HEAD")
    execFileSync("git", ["merge", "--no-ff", "teamwork/base-" + gitSessionId, "-m", "Merge Teamwork run " + gitSessionId], { cwd: gitRepoDir, stdio: ["pipe", "pipe", "pipe"] })
    const finalHeadAfterCrash = execFileSync("git", ["rev-parse", "HEAD"], { cwd: gitRepoDir, encoding: "utf8" }).trim()
    const recoveredFinalMerge = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "final_merge" }, { sessionID: sentinelSession })
    assert(recoveredFinalMerge.merged && recoveredFinalMerge.idempotent, "final merge replay must recover after Git merge succeeded")
    assert.strictEqual(recoveredFinalMerge.receipt.recoveredAfterCrash, true, "final recovery receipt must identify crash recovery")
    const finalMergeEventCount = readFileSync(taskEventsFile, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.event === "run_final_merged").length
    assert.strictEqual(finalMergeEventCount, 1, "final crash recovery must append exactly one terminal event")
    const finalReplay = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "final_merge" }, { sessionID: sentinelSession })
    assert(finalReplay.idempotent, "final merge replay must be idempotent")
    assert.strictEqual(execFileSync("git", ["rev-parse", "HEAD"], { cwd: gitRepoDir, encoding: "utf8" }).trim(), finalHeadAfterCrash, "final replay must not create another merge commit")
    assert.strictEqual(readFileSync(taskEventsFile, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.event === "run_final_merged").length, 1, "final replay must not append a duplicate terminal event")
    const acceptedCleanup = await gitTools.worktree.execute({ sessionId: gitSessionId, action: "cleanup" }, { sessionID: sentinelSession })
    assert(acceptedCleanup.cleaned, "cleanup must succeed only after the recovered final merge receipt is accepted")

    console.log("✓ authenticated worktree setup, SHA-scoped audit gates, task/final crash recovery, idempotent replay, and cleanup verified")
  } finally {
    rmSync(gitRepoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  // F-1: security_audit(scope=task) must accept a plan-pinned task worktree.
  // A plan may pin a task to an existing absolute Git worktree path outside the
  // provisioned worktrees base (plan.dag.json tasks[].worktree, optionally with a
  // branch override). The audit gate must inspect that exact worktree instead of
  // refusing because the default provisioned worktree does not exist.
  {
    const pinnedRepoDir = mkdtempSync(join(tmpdir(), "teamwork-pinned-repo-"))
    const pinnedWtDir = mkdtempSync(join(tmpdir(), "teamwork-pinned-wt-"))
    try {
      execFileSync("git", ["init"], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })
      execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })
      execFileSync("git", ["config", "user.name", "Test Runner"], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })
      writeFileSync(join(pinnedRepoDir, "README.md"), "# Teamwork Pinned Worktree Test Repo\n")
      execFileSync("git", ["add", "README.md"], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })
      execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })
      // A real Git worktree already exists outside the provisioned worktrees base.
      const pinnedBranch = "integration/pinned-task"
      execFileSync("git", ["worktree", "add", "-b", pinnedBranch, pinnedWtDir], { cwd: pinnedRepoDir, stdio: ["pipe", "pipe", "pipe"] })

      const pinnedTools = {}
      await registerTeamworkTools(
        {
          tool: { transform: async (cb) => { await cb({ namespace: () => {}, add: (tool) => { pinnedTools[tool.name] = tool } }) } },
          session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
        },
        pinnedRepoDir,
      )
      installTestTaskUpdate(pinnedTools, pinnedRepoDir)

      const pinnedRun = "20261018-000000-pinned"
      const pinnedTask = "pinned-1"
      const pinnedSentinel = "sentinel:" + pinnedRun
      const pinnedWorker = "worker:" + pinnedRun + ":" + pinnedTask + ":r1"
      const pinnedVerifier = "verifier:" + pinnedRun + ":" + pinnedTask + ":r1"
      const pinnedAuditor = "security-auditor:" + pinnedRun + ":" + pinnedTask
      const plannedPin = await pinnedTools.plan.execute({ sessionId: pinnedRun, topology: "small-focused", tasks: [{ id: pinnedTask, branch: pinnedBranch, worktree: pinnedWtDir }] })
      assert(plannedPin.content.includes("Planned 1 task(s)"), "a plan pinning an existing worktree must be accepted")

      const pinnedSentinelSetup = await pinnedTools.worktree.execute({ sessionId: pinnedRun, action: "setup", role: "sentinel" }, { sessionID: pinnedSentinel })
      assert(pinnedSentinelSetup.worktreePath, "Sentinel worktree must be provisioned for the pinned-task merge")

      // The worker/verifier lifecycle runs entirely inside the pinned worktree.
      await pinnedTools.task_update.execute({ sessionId: pinnedRun, taskId: pinnedTask, status: "worker_active", round: 1, worktree: pinnedWtDir }, { sessionID: pinnedWorker })
      writeFileSync(join(pinnedWtDir, "pinned.txt"), "pinned worktree change\n")
      execFileSync("git", ["add", "pinned.txt"], { cwd: pinnedWtDir, stdio: ["pipe", "pipe", "pipe"] })
      execFileSync("git", ["commit", "-m", "Pinned task change"], { cwd: pinnedWtDir, stdio: ["pipe", "pipe", "pipe"] })
      const pinnedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: pinnedWtDir, encoding: "utf8" }).trim()
      await pinnedTools.task_update.execute({ sessionId: pinnedRun, taskId: pinnedTask, status: "worker_done", round: 1, executionReceipt: { branch: pinnedBranch, commitSha: pinnedSha, summary: "pinned implementation", checks: [{ name: "git diff check", command: "git diff --check", exitCode: 0 }], artifacts: ["pinned.txt"] } }, { sessionID: pinnedWorker })
      await pinnedTools.task_update.execute({ sessionId: pinnedRun, taskId: pinnedTask, status: "verifier_active", round: 1 }, { sessionID: pinnedVerifier })
      await pinnedTools.task_update.execute({ sessionId: pinnedRun, taskId: pinnedTask, status: "verified_pass", round: 1, verification: { status: "PASS", passedChecks: 1, totalChecks: 1, fatalFindings: [], commitSha: pinnedSha, round: 1, reportPath: "verify/report-pinned-1-round-1.json" } }, { sessionID: pinnedVerifier })

      const pinnedNext = await pinnedTools.next.execute({ sessionId: pinnedRun })
      assert.strictEqual(pinnedNext.status, "READY_FOR_TASK_AUDIT")
      assert.strictEqual(pinnedNext.readyForTaskAudit[0].worktree, pinnedWtDir, "next must direct the auditor to the plan-pinned worktree")

      // Precondition: no provisioned worktree exists for this task; the pinned
      // worktree is the only checkout of the audited branch at this SHA.
      const pinnedWorktreesBase = (process.env.TEAMWORK_WORKTREES_DIR || "").trim() || join(pinnedRepoDir, "..", ".teamwork-worktrees")
      assert(!existsSync(join(pinnedWorktreesBase, pinnedRun, pinnedTask)), "precondition: a plan-pinned task has no provisioned worktree")

      const pinnedEvidenceDir = join(pinnedRepoDir, ".opencode", "teamwork", pinnedRun, "verify", "security-evidence")
      mkdirSync(pinnedEvidenceDir, { recursive: true })
      const makePinnedCheck = (id) => {
        const proof = { checkId: id, status: "PASS", method: "automated-fixture", result: "PASS", exitCode: 0, observedAt: new Date().toISOString() }
        const bytes = JSON.stringify(proof, null, 2) + "\n"
        writeFileSync(join(pinnedEvidenceDir, id + ".json"), bytes)
        return { id, status: "PASS", required: true, evidence: { path: "verify/security-evidence/" + id + ".json", sha256: createHash("sha256").update(bytes).digest("hex") } }
      }
      const pinnedChecks = ["filesystem-write-boundary", "shell-command-boundary", "network-boundary", "worktree-path-boundary", "permission-hook"].map((id) => makePinnedCheck(id))
      const pinnedAuditFile = join(pinnedRepoDir, ".opencode", "teamwork", pinnedRun, "verify", "security-audit-task-" + pinnedTask + ".json")

      // Tampered pin paths must fail closed before any audit report is written.
      const pinnedPlanFile = join(pinnedRepoDir, ".opencode", "teamwork", pinnedRun, "plan.dag.json")
      const originalPinnedPlan = readFileSync(pinnedPlanFile, "utf8")
      try {
        const tamperPin = (worktree) => { const p = JSON.parse(originalPinnedPlan); p.tasks[0].worktree = worktree; writeFileSync(pinnedPlanFile, JSON.stringify(p, null, 2)) }
        tamperPin("relative/pinned-path")
        const relativePin = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
        assert(relativePin.content.startsWith("Error:") && relativePin.content.includes("absolute path"), "a relative pinned worktree path must fail closed")

        // A pinned absolute path that does not exist must fail closed with the
        // pinned-specific refusal (not the generic missing-provisioned-worktree error).
        tamperPin(join(pinnedRepoDir, "missing-worktrees", pinnedTask))
        const missingPin = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
        assert(missingPin.content.startsWith("Error:") && missingPin.content.includes("plan-pinned task worktree is missing"), "a nonexistent pinned worktree path must fail closed")

        const linkDir = join(pinnedRepoDir, "..", "teamwork-pinned-link-" + Math.random().toString(16).slice(2, 8))
        let linkCreated = false
        try { symlinkSync(pinnedWtDir, linkDir, "dir"); linkCreated = true } catch {}
        if (linkCreated) {
          try {
            tamperPin(linkDir)
            const linkedPin = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
            assert(linkedPin.content.startsWith("Error:") && linkedPin.content.includes("symlink"), "a symlinked pinned worktree path must fail closed")
            // A dangling symlink is still a symlinked leaf: the lstat guard must
            // fire even though the link's target does not exist.
            const danglingDir = linkDir + "-dangling"
            let danglingCreated = false
            try { symlinkSync(join(pinnedRepoDir, "no-such-pinned-target"), danglingDir, "dir"); danglingCreated = true } catch {}
            if (danglingCreated) {
              try {
                tamperPin(danglingDir)
                const danglingPin = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
                assert(danglingPin.content.startsWith("Error:") && danglingPin.content.includes("symlink"), "a dangling symlinked pinned worktree path must fail closed")
              } finally { rmSync(danglingDir, { force: true, maxRetries: 5, retryDelay: 200 }) }
            }
          } finally { rmSync(linkDir, { force: true, maxRetries: 5, retryDelay: 200 }) }
        } else {
          console.log("- symlinked pinned-worktree negative tests unavailable on this platform; leaf symlink guard remains enforced in code")
        }
      } finally {
        writeFileSync(pinnedPlanFile, originalPinnedPlan)
      }
      assert(!existsSync(pinnedAuditFile), "refused pinned-worktree audits must not write an audit report")

      // A dirty pinned worktree (untracked stray file) must fail closed with the
      // clean-tree refusal before any audit report is written.
      writeFileSync(join(pinnedWtDir, "stray.txt"), "untracked dirt\n")
      const dirtyPin = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
      assert(dirtyPin.content.startsWith("Error:") && dirtyPin.content.includes("security audit requires a clean audited worktree"), "a dirty pinned worktree must fail closed")
      rmSync(join(pinnedWtDir, "stray.txt"), { force: true, maxRetries: 5, retryDelay: 200 })
      assert(!existsSync(pinnedAuditFile), "refused dirty pinned-worktree audits must not write an audit report")

      // The plan-pinned worktree itself is audited and authorizes the task merge.
      const pinnedAudit = await pinnedTools.security_audit.execute({ sessionId: pinnedRun, scope: "task", taskId: pinnedTask, branch: pinnedBranch, commitSha: pinnedSha, findings: [], checks: pinnedChecks }, { sessionID: pinnedAuditor })
      assert.strictEqual(pinnedAudit.status, "PASS", "security_audit(scope=task) must accept the plan-pinned task worktree")
      const pinnedReport = JSON.parse(readFileSync(pinnedAuditFile, "utf8"))
      assert.strictEqual(pinnedReport.branch, pinnedBranch)
      assert.strictEqual(pinnedReport.commitSha, pinnedSha)
      assert.strictEqual(JSON.parse(readFileSync(join(pinnedRepoDir, ".opencode", "teamwork", pinnedRun, "state.json"), "utf8")).phase, "TASK_MERGE", "an accepted pinned-task audit must advance the run to TASK_MERGE")
      const pinnedMerge = await pinnedTools.worktree.execute({ sessionId: pinnedRun, action: "merge", taskId: pinnedTask }, { sessionID: pinnedSentinel })
      assert(pinnedMerge.merged, "an audit accepted on the plan-pinned worktree must authorize the task merge")

      // Unpinned regression: a task with no plan-pinned worktree and no branch
      // override must still fail closed when the provisioned worktree was never
      // created - the pre-fix refusal, before any report or phase advance.
      const unpinnedRun = "20261018-000000-unpinned"
      const unpinnedTask = "plain-1"
      const unpinnedWorker = "worker:" + unpinnedRun + ":" + unpinnedTask + ":r1"
      const unpinnedVerifier = "verifier:" + unpinnedRun + ":" + unpinnedTask + ":r1"
      const unpinnedAuditor = "security-auditor:" + unpinnedRun + ":" + unpinnedTask
      const plannedUnpinned = await pinnedTools.plan.execute({ sessionId: unpinnedRun, topology: "small-focused", tasks: [{ id: unpinnedTask }] })
      assert(plannedUnpinned.content.includes("Planned 1 task(s)"), "a plain unpinned task plan must be accepted")
      await pinnedTools.task_update.execute({ sessionId: unpinnedRun, taskId: unpinnedTask, status: "worker_active", round: 1 }, { sessionID: unpinnedWorker })
      await pinnedTools.task_update.execute({ sessionId: unpinnedRun, taskId: unpinnedTask, status: "worker_done", round: 1 }, { sessionID: unpinnedWorker })
      const unpinnedBranch = "teamwork/" + unpinnedRun + "-" + unpinnedTask
      const unpinnedSha = execFileSync("git", ["rev-parse", "--verify", unpinnedBranch + "^{commit}"], { cwd: pinnedRepoDir, encoding: "utf8" }).trim()
      await pinnedTools.task_update.execute({ sessionId: unpinnedRun, taskId: unpinnedTask, status: "verifier_active", round: 1 }, { sessionID: unpinnedVerifier })
      await pinnedTools.task_update.execute({ sessionId: unpinnedRun, taskId: unpinnedTask, status: "verified_pass", round: 1, verification: { status: "PASS", passedChecks: 1, totalChecks: 1, fatalFindings: [], commitSha: unpinnedSha, round: 1, reportPath: "verify/report-" + unpinnedTask + "-round-1.json" } }, { sessionID: unpinnedVerifier })
      const unpinnedAuditFile = join(pinnedRepoDir, ".opencode", "teamwork", unpinnedRun, "verify", "security-audit-task-" + unpinnedTask + ".json")
      const unpinnedStateFile = join(pinnedRepoDir, ".opencode", "teamwork", unpinnedRun, "state.json")
      const unpinnedPhaseBefore = JSON.parse(readFileSync(unpinnedStateFile, "utf8")).phase
      const missingWorktreeAudit = await pinnedTools.security_audit.execute({ sessionId: unpinnedRun, scope: "task", taskId: unpinnedTask, branch: unpinnedBranch, commitSha: unpinnedSha, findings: [], checks: [] }, { sessionID: unpinnedAuditor })
      assert.strictEqual(missingWorktreeAudit.content, "Error: audited task worktree is missing.", "an unpinned task without a provisioned worktree must fail closed with the pre-fix refusal")
      assert(!existsSync(unpinnedAuditFile), "a refused unpinned-task audit must not write an audit report")
      const unpinnedStateAfterRefusal = JSON.parse(readFileSync(unpinnedStateFile, "utf8"))
      assert.strictEqual(unpinnedStateAfterRefusal.phase, unpinnedPhaseBefore, "a refused unpinned-task audit must not advance the run phase (no phase advance without an accepted audit)")
      assert(unpinnedPhaseBefore !== "TASK_MERGE" && unpinnedPhaseBefore !== "DONE", "a refused unpinned-task audit must leave the run in a non-merge-authorized phase")
      console.log("✓ unpinned-task audit without a provisioned worktree fails closed (F-1)")

      console.log("✓ plan-pinned task worktree accepted by the task-scoped security audit (F-1)")
    } finally {
      try { rmSync(join((process.env.TEAMWORK_WORKTREES_DIR || "").trim() || join(pinnedRepoDir, "..", ".teamwork-worktrees"), "20261018-000000-pinned"), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
      rmSync(pinnedWtDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      rmSync(pinnedRepoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }

  // ==========================================
  // Part 4: CLI Run Management Helpers
  // ==========================================
  console.log("Testing CLI Run Management Helpers...")

  const runsList = listTeamworkRuns(testDir)
  assert(runsList.length >= 2, "Should list created test runs")
  const testRun = runsList.find((r) => r.sessionId === "20261018-000000-test")
  assert(testRun, "Test run should be present in list")
  assert.strictEqual(testRun.securityStatus, "PASS", "Security status should be PASS")

  const inspected = inspectTeamworkRun(testDir, "20261018-000000-test")
  assert(!inspected.error, "Inspect should succeed")
  assert.strictEqual(inspected.run.sessionId, "20261018-000000-test")
  assert(inspected.audit, "Security audit report should be included")
  assert(inspected.pitfalls.length > 0, "Pitfalls should be included")

  console.log("✓ CLI run management helpers verified")

  // ==========================================
  // Part 5: Model Map Priority Resolution
  // ==========================================
  console.log("Testing Model Map Priority Resolution (teamwork.json vs agent files)...")
  const configTestDir = mkdtempSync(join(tmpdir(), "teamwork-config-test-"))
  try {
    const agentsDir = join(configTestDir, "agents", "team")
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(join(agentsDir, "sentinel.md"), "---\nmodel: old-provider/old-model\n---\n")

    // Without teamwork.json, file model takes precedence over default
    const modelsFromFile = currentModels(configTestDir)
    assert.strictEqual(modelsFromFile["team/sentinel"], "old-provider/old-model")

    // When teamwork.json has custom override, it must take precedence over agent file
    writeModelMap(configTestDir, { "team/sentinel": "new-provider/new-model" })
    const modelsFromConfig = currentModels(configTestDir)
    assert.strictEqual(modelsFromConfig["team/sentinel"], "new-provider/new-model")

    console.log("✓ Model map priority resolution verified (teamwork.json > agent files > defaults)")
  } finally {
    rmSync(configTestDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  // ==========================================
  // Part 6: Attribution — actor identity, taskId buckets, byTaskTokens
  // ==========================================
  console.log("Testing attribution (actor identity, taskId buckets, byTaskTokens)...")

  // Hermetic OpenCode environment: HOME and every XDG/AppData root that
  // tools.ts consults point at a temp dir, so the real opencode.db and
  // service.json are never read. The fake session DB lives in there too.
  const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME", "LOCALAPPDATA"]
  async function withIsolatedOpencodeEnv(fn) {
    const home = mkdtempSync(join(testDir, "home-"))
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.XDG_DATA_HOME = join(home, "data")
    process.env.XDG_STATE_HOME = join(home, "state")
    process.env.LOCALAPPDATA = join(home, "localappdata")
    try {
      return await fn({ dbPath: join(home, "data", "opencode", "opencode.db") })
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  }

  // Probe ONCE which SQLite backend can seed the session_v2 fixture table:
  // node:sqlite (preferred) or the sqlite3 CLI. Returns null when neither exists.
  async function probeSqliteBackend() {
    try {
      const mod = await import("node:sqlite")
      if (typeof mod.DatabaseSync === "function") return "node:sqlite"
    } catch {}
    try {
      execFileSync("sqlite3", ["--version"], { stdio: ["pipe", "pipe", "pipe"] })
      return "sqlite3"
    } catch {}
    return null
  }
  const sqliteBackend = await probeSqliteBackend()

  // Seed the session_v2 table that tools.ts reads. Errors propagate: a seeding
  // failure with a backend present is a real test failure, never a skip.
  async function seedSessionDb(dbPath, rows) {
    mkdirSync(dirname(dbPath), { recursive: true })
    const ddl = `DROP TABLE IF EXISTS session_v2;
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, time_created INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, cost REAL,
        tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER);`
    const values = rows.map(
      (r) =>
        `INSERT INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES ('${r.id}', ${r.parent ? `'${r.parent}'` : "NULL"}, ${r.agent ? `'${r.agent}'` : "NULL"}, ${r.cost}, ${r.t.input}, ${r.t.output}, ${r.t.reasoning}, ${r.t.read}, ${r.t.write});`,
    )
    if (sqliteBackend === "node:sqlite") {
      const { DatabaseSync } = await import("node:sqlite")
      const db = new DatabaseSync(dbPath)
      try {
        db.exec(ddl + values.join("\n"))
      } finally {
        db.close()
      }
    } else {
      execFileSync("sqlite3", [dbPath], { input: ddl + values.join("\n"), stdio: ["pipe", "pipe", "pipe"] })
    }
  }

  const ROOT_SES = "ses_attr_root"
  const CHILD_SES = "ses_attr_worker"
  const ZERO_T = { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }
  const rootRow = { id: ROOT_SES, parent: null, agent: "sentinel", cost: 0, t: ZERO_T }
  const workerRow = (cost, t) => ({ id: CHILD_SES, parent: ROOT_SES, agent: "team/worker", cost, t })
  const T1 = { input: 1000, output: 200, reasoning: 10, read: 50, write: 5 }

  const runFile = (root, runId, name) => join(root, ".opencode", "teamwork", runId, name)
  const readEvents = (root, runId) =>
    readFileSync(runFile(root, runId, "events.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l))

  /** A fresh project root with the real tools registered and a run planned by the root session. */
  async function attrFixture(runId, planAgent = "team/worker", taskIds = ["alpha"]) {
    const root = mkdtempSync(join(testDir, "attr-"))
    const tools = {}
    await registerTeamworkTools(
      {
        tool: {
          transform: async (cb) => {
            await cb({
              namespace: () => {},
              add: (tool) => {
                tools[tool.name] = tool
              },
            })
          },
        },
        session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
      },
      root,
    )
    installTestTaskUpdate(tools, root)
    await tools.plan.execute(
      { sessionId: runId, topology: "iterative-coding", tasks: taskIds.map((id) => ({ id, agent: planAgent })) },
      { sessionID: ROOT_SES },
    )
    return { root, tools }
  }

  const RUN_A = "20261018-000000-attr1"
  const RUN_B = "20261018-000000-attr2"
  const RUN_C = "20261018-000000-attr3"
  const RUN_D = "20261018-000000-attr4"

  await withIsolatedOpencodeEnv(async ({ dbPath }) => {
    if (sqliteBackend === null) {
      console.log("⊘ skipped attribution DB tests: no node:sqlite and no sqlite3 CLI")
      return
    }

    // --- 6a: non-root spend WITH a taskId buckets to the task, not to the agent.
    {
      const f = await attrFixture(RUN_A)
      await seedSessionDb(dbPath, [rootRow, workerRow(0.3, T1)])
      await f.tools.task_update.execute({ sessionId: RUN_A, taskId: "alpha", status: "worker_active", round: 1 }, { sessionID: CHILD_SES })
      const res = await f.tools.cost.execute({ sessionId: RUN_A, taskId: "alpha" }, { sessionID: ROOT_SES })
      assert(res.content.includes("opencode database"), `spend must come from the session DB, got: ${res.content}`)
      const costs = JSON.parse(readFileSync(runFile(f.root, RUN_A, "costs.json"), "utf8"))
      assert.strictEqual(costs.byTask.alpha, 0.3, "subagent spend must bucket to the taskId")
      assert.strictEqual(costs.byTask["team/worker"], undefined, "agent name must not be used as a task bucket when session lineage exists")
      assert.deepStrictEqual(Object.keys(costs.byTask), ["alpha"])
      assert.strictEqual(costs.spentUsd, 0.3)
      console.log("✓ non-root spend with taskId buckets to the task; byTask['team/worker'] does not grow")
    }

    // --- 6b: the SAME fixture WITHOUT a taskId keeps child spend unattributed until task lineage exists.
    {
      const f = await attrFixture(RUN_B)
      await seedSessionDb(dbPath, [rootRow, workerRow(0.3, T1)])
      await f.tools.cost.execute({ sessionId: RUN_B }, { sessionID: ROOT_SES })
      const costs = JSON.parse(readFileSync(runFile(f.root, RUN_B, "costs.json"), "utf8"))
      assert.strictEqual(costs.byTask._unattributed, 0.3, "unmapped child sessions must remain unattributed rather than being guessed from agent name")
      assert.deepStrictEqual(Object.keys(costs.byTask), ["_unattributed"], "unmapped sessions must not be assigned to an arbitrary task")
      assert.deepStrictEqual(Object.keys(costs.byTaskTokens), ["_unattributed"], "token buckets must follow session attribution")
      console.log("✓ without taskId, unmapped child spend stays in the unattributed bucket")
    }

    // --- 6c: byTaskTokens SUMS per-session token deltas across the whole tree.
    // Two child sessions and a non-zero root all map to the same taskId, so the
    // expected bucket is the sum of every contribution. A last-writer-wins
    // (absolute) write would leave only one session's total and fail here.
    {
      const f = await attrFixture(RUN_C)
      const ROOT_T1 = { input: 400, output: 80, reasoning: 4, read: 20, write: 2 }
      const CHILD2 = "ses_attr_worker2"
      const child2Row = (cost, t) => ({ id: CHILD2, parent: ROOT_SES, agent: "team/worker", cost, t })
      const T2 = { input: 300, output: 60, reasoning: 3, read: 10, write: 1 }
      // Call 1: both worker sessions belong to task alpha; root tokens remain in the coordinator bucket.
      await seedSessionDb(dbPath, [{ ...rootRow, t: ROOT_T1 }, workerRow(0.3, T1), child2Row(0.2, T2)])
      const stateFile = runFile(f.root, RUN_C, "state.json")
      const state = JSON.parse(readFileSync(stateFile, "utf8"))
      state.sessionAttribution = { [CHILD_SES]: { taskId: "alpha", round: 1, role: "worker", agent: "team/worker" }, [CHILD2]: { taskId: "alpha", round: 2, role: "worker", agent: "team/worker" } }
      writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n")
      await f.tools.cost.execute({ sessionId: RUN_C, taskId: "alpha" }, { sessionID: ROOT_SES })
      // Call 2: root grows by R2-R1, child1 grows by T1'-T1, child2 unchanged. Only deltas may be added.
      const ROOT_T2 = { input: 500, output: 100, reasoning: 5, read: 30, write: 3 }
      const CHILD1_T2 = { input: 1500, output: 300, reasoning: 10, read: 50, write: 5 }
      await seedSessionDb(dbPath, [
        { ...rootRow, t: ROOT_T2 },
        workerRow(0.45, CHILD1_T2),
        child2Row(0.2, T2),
      ])
      await f.tools.cost.execute({ sessionId: RUN_C, taskId: "alpha" }, { sessionID: ROOT_SES })
      const costs = JSON.parse(readFileSync(runFile(f.root, RUN_C, "costs.json"), "utf8"))
      assert.strictEqual(costs.byTask.alpha, 0.65, "cost must accumulate only the two task-mapped worker session deltas")
      // Only the two child sessions mapped to task alpha contribute to its token bucket.
      assert.deepStrictEqual(costs.byTaskTokens.alpha, {
        input: 1500 + 300,
        output: 300 + 60,
        reasoning: 10 + 3,
        cache: { read: 50 + 10, write: 5 + 1 },
      }, "byTaskTokens must SUM per-session token deltas across the tree")
      const bucket = costs.byTaskTokens.alpha
      assert.deepStrictEqual(Object.keys(bucket).sort(), ["cache", "input", "output", "reasoning"])
      assert.deepStrictEqual(Object.keys(bucket.cache).sort(), ["read", "write"])
      for (const v of [bucket.input, bucket.output, bucket.reasoning, bucket.cache.read, bucket.cache.write]) {
        assert(Number.isFinite(v) && Number.isInteger(v) && v >= 0, `token value must be a finite non-negative integer, got ${v}`)
      }
      assert.deepStrictEqual(Object.keys(costs.byTaskTokens).sort(), Object.keys(costs.byTask).sort(), "byTaskTokens keys must match byTask keys")
      console.log("✓ byTaskTokens sums per-session token deltas across the tree (absolute-write mutation is caught)")
    }

    // --- 6d: a pre-existing costs.json WITHOUT byTaskTokens is tolerated.
    {
      const f = await attrFixture(RUN_D)
      const file = runFile(f.root, RUN_D, "costs.json")
      const legacy = JSON.parse(readFileSync(file, "utf8"))
      delete legacy.byTaskTokens
      writeFileSync(file, JSON.stringify(legacy, null, 2) + "\n")
      await seedSessionDb(dbPath, [rootRow, workerRow(0.3, T1)])
      await f.tools.task_update.execute({ sessionId: RUN_D, taskId: "alpha", status: "worker_active", round: 1 }, { sessionID: CHILD_SES })
      const res = await f.tools.cost.execute({ sessionId: RUN_D, taskId: "alpha" }, { sessionID: ROOT_SES })
      assert(res.content.includes("Budget cap: not configured"), `cost must report no configured cap, got: ${res.content}`)
      const costs = JSON.parse(readFileSync(file, "utf8"))
      assert.strictEqual(costs.byTask.alpha, 0.3)
      assert.strictEqual(costs.byTaskTokens.alpha.input, 1000, "a legacy costs.json must gain the byTaskTokens bucket")
      console.log("✓ pre-existing costs.json without byTaskTokens is tolerated")
    }

    // --- 6e: an explicitly authorized budget remains an active cost guard.
    {
      const RUN_E = "20261018-000000-attr5"
      const f = await attrFixture(RUN_E)
      await f.tools.plan.execute({ sessionId: RUN_E, topology: "iterative-coding", budgetUsd: 1, budgetSource: "manual", tasks: [{ id: "alpha" }] }, { sessionID: ROOT_SES })
      await seedSessionDb(dbPath, [rootRow, workerRow(0.85, T1)])
      const res = await f.tools.cost.execute({ sessionId: RUN_E }, { sessionID: ROOT_SES })
      assert.strictEqual(res.pct, 85, "explicit budget percentage must be calculated")
      assert.strictEqual(res.shouldHalt, true, "explicit budget at 80% must trigger the guard")
      assert(res.content.includes("85% of explicit budget used"))
    }
  })

  // --- 6f: actor identity is derived from the authenticated calling session.
  {
    const f = await attrFixture("20261018-000000-actor")
    const RUN = "20261018-000000-actor"
    const before = readEvents(f.root, RUN).length
    await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "worker_active" }, { sessionID: "worker:" + RUN + ":alpha:r1" })
    await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "worker_done" }, { sessionID: "worker:" + RUN + ":alpha:r1" })
    await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "verifier_active" }, { sessionID: "verifier:" + RUN + ":alpha:r1" })
    const events = readEvents(f.root, RUN)
    assert.strictEqual(events.length, before + 3, "exactly one event per transition")
    const [wa, wd, va] = events.slice(-3)
    assert.strictEqual(wa.agent, "team/worker", "authenticated worker session must be the recorded actor")
    assert.strictEqual(wd.agent, "team/worker")
    assert.strictEqual(va.agent, "team/verifier", "authenticated verifier session must be the recorded actor")
    console.log("✓ authenticated worker/verifier session identity is recorded in events.jsonl")
  }

  // --- 6f: missing live session identity fails closed; plan agent is not an authentication fallback.
  {
    const RUN = "20261018-000000-plan"
    const f = await attrFixture(RUN, "team/worker")
    const before = readEvents(f.root, RUN).length
    const rejected = await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "worker_active" }, { sessionID: "unmapped-session" })
    assert(rejected.content.startsWith("Error:"), "missing live caller identity must fail closed")
    assert.strictEqual(readEvents(f.root, RUN).length, before, "missing caller identity must not mutate events")
    console.log("✓ missing session lookup fails closed (mock session registry)")
  }

  // --- 6g: caller-supplied actor identity cannot override the authenticated session.
  {
    const RUN = "20261018-000000-inject"
    const f = await attrFixture(RUN)
    const file = runFile(f.root, RUN, "events.jsonl")
    const before = readEvents(f.root, RUN).length
    const rejected = await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "worker_active", agent: "team/verifier" }, { sessionID: "worker:" + RUN + ":alpha:r1" })
    assert(rejected.content.startsWith("Error:"), "caller-supplied actor identity must not be trusted")
    assert.strictEqual(readEvents(f.root, RUN).length, before, "rejected spoofed actor must not append an event")
    const raw = readFileSync(file, "utf8")
    for (const line of raw.split("\n").filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line))
    console.log("✓ caller-supplied agent spoofing is rejected before events.jsonl is changed (mock session registry)")
  }

  // ==========================================
  // Part 6h: N0N-171 regression probes — next↔task_update interleaving (CAS),
  // audit stale-write vs fresh transition, git-unavailable fail-closed worker_done.
  // ==========================================

  // --- 6h-a: teamwork_next must refuse a stale write when a task_update completes
  // inside its worker-session readback window (writeStateIfUnchanged CAS →
  // RETRY_STATE_CHANGED), and worker status, executionReceipt and session
  // attribution must survive the refusal.
  {
    const RUN = "20261018-000000-race1"
    const root = mkdtempSync(join(testDir, "race-"))
    const WORKER_SES = "worker:" + RUN + ":T2:r1"
    let releaseReadback
    const readbackGate = new Promise((resolve) => { releaseReadback = resolve })
    let armReadbackPark = false
    const tools = {}
    await registerTeamworkTools(
      {
        tool: { transform: async (cb) => cb({ namespace: () => {}, add: (tool) => { tools[tool.name] = tool } }) },
        session: { get: async ({ sessionID }) => {
          // Deterministic gate: teamwork_next parks here inside its worker-session
          // readback loop exactly once, while armed.
          if (armReadbackPark && sessionID === WORKER_SES) {
            armReadbackPark = false
            await readbackGate
          }
          return testAgentForSession(sessionID)
        } },
      },
      root,
    )
    installTestTaskUpdate(tools, root)
    await tools.plan.execute({ sessionId: RUN, topology: "distributed-coding", tasks: [{ id: "T1" }, { id: "T2", dependsOn: ["T1"] }] }, { sessionID: ROOT_SES })
    await tools.task_update.execute({ sessionId: RUN, taskId: "T1", status: "worker_active" }, {})
    await tools.task_update.execute({ sessionId: RUN, taskId: "T1", status: "worker_done" }, {})
    await tools.task_update.execute({ sessionId: RUN, taskId: "T1", status: "verifier_active" }, {})
    await tools.task_update.execute({ sessionId: RUN, taskId: "T1", status: "verified_pass", verification: { status: "PASS", passedChecks: 5, totalChecks: 5 } }, {})
    await tools.task_update.execute({ sessionId: RUN, taskId: "T2", status: "worker_active", round: 1 }, { sessionID: WORKER_SES })
    armReadbackPark = true
    const nextP = tools.next.execute({ sessionId: RUN }, {})
    const doneP = tools.task_update.execute({ sessionId: RUN, taskId: "T2", status: "worker_done" }, { sessionID: WORKER_SES })
    const doneRes = await doneP
    assert(doneRes.content.startsWith("Task T2 updated: status=worker_done"), "task_update(worker_done) must complete inside next's readback window: " + doneRes.content)
    releaseReadback()
    const raceNext = await nextP
    assert.strictEqual(raceNext.status, "RETRY_STATE_CHANGED", "next must refuse a stale write when state changed during its readback window")
    assert(raceNext.content.includes("no stale write was made"), "the refusal must say no stale write was made")
    const raceState = JSON.parse(readFileSync(runFile(root, RUN, "state.json"), "utf8"))
    assert.strictEqual(raceState.tasks.T2.status, "worker_done", "worker status must survive the refused stale write")
    assert(raceState.tasks.T2.executionReceipt?.commitSha, "executionReceipt must survive the refused stale write")
    assert.strictEqual(raceState.sessionAttribution[WORKER_SES]?.taskId, "T2", "session attribution must survive the refused stale write")
    // The refusal is recoverable: a sequential retry recomputes and writes the phase.
    const retryNext = await tools.next.execute({ sessionId: RUN }, {})
    assert.strictEqual(retryNext.status, "READY_FOR_TASK_AUDIT", "a sequential retry after the refusal must succeed")
    assert.strictEqual(JSON.parse(readFileSync(runFile(root, RUN, "state.json"), "utf8")).phase, "TASK_AUDIT", "the retried next must record the recomputed phase")
    console.log("✓ next↔task_update interleaving: stale write refused with RETRY_STATE_CHANGED; worker status, receipt and attribution survive")
  }

  // --- 6h-b: a task transition that lands while a security audit is recording must
  // survive the audit's locked state write (both orderings), and the phase must
  // reflect the audit result.
  {
    const mkAuditRaceFixture = async (runId, sessionGet) => {
      const root = mkdtempSync(join(testDir, "audit-race-"))
      const tools = {}
      await registerTeamworkTools(
        {
          tool: { transform: async (cb) => cb({ namespace: () => {}, add: (tool) => { tools[tool.name] = tool } }) },
          session: { get: sessionGet },
        },
        root,
      )
      await tools.plan.execute({ sessionId: runId, topology: "small-focused", tasks: [{ id: "one" }] }, { sessionID: ROOT_SES })
      const evidenceDir = join(root, ".opencode", "teamwork", runId, "verify", "security-evidence")
      mkdirSync(evidenceDir, { recursive: true })
      const passChecks = securityCheckIds.map((id) => {
        const proof = { checkId: id, status: "PASS", method: "automated-fixture", result: "PASS", exitCode: 0, observedAt: new Date().toISOString() }
        const bytes = JSON.stringify(proof, null, 2) + "\n"
        writeFileSync(join(evidenceDir, id + ".json"), bytes)
        return { id, status: "PASS", required: true, evidence: { path: "verify/security-evidence/" + id + ".json", sha256: createHash("sha256").update(bytes).digest("hex") } }
      })
      const failAuditInput = { sessionId: runId, findings: [{ id: "SEC-RACE", severity: "Critical", description: "race fixture critical finding", location: "fixture.js:1" }], checks: passChecks }
      const auditorSession = "security-auditor:" + runId + ":round1"
      return { root, tools, failAuditInput, auditorSession }
    }

    // Ordering 1 (deterministic dangerous window): the transition holds the state
    // lock (parked in its authenticated session readback, which the reducer reads
    // INSIDE its state lock) while the audit snapshots the pre-transition state and
    // blocks on the contended lock. The audit's fresh-read write must preserve the
    // transition that lands before its locked write.
    {
      const RUN = "20261018-000000-auditrace1"
      const TRANS_SES = "worker:" + RUN + ":one:r1"
      let releaseTransition
      const transitionGate = new Promise((resolve) => { releaseTransition = resolve })
      let armTransitionPark = false
      const f = await mkAuditRaceFixture(RUN, async ({ sessionID }) => {
        if (armTransitionPark && sessionID === TRANS_SES) {
          armTransitionPark = false
          await transitionGate
        }
        return testAgentForSession(sessionID)
      })
      armTransitionPark = true
      const transP = f.tools.task_update.execute({ sessionId: RUN, taskId: "one", status: "worker_active", round: 1 }, { sessionID: TRANS_SES })
      const auditP = f.tools.security_audit.execute({ ...f.failAuditInput, sessionId: RUN }, { sessionID: f.auditorSession })
      // Let the audit snapshot the pre-transition state and reach the contended
      // lock (bounded well below the reducer's 2s session-readback timeout).
      await new Promise((resolve) => setTimeout(resolve, 20))
      releaseTransition()
      const [transRes, auditRes] = await Promise.all([transP, auditP])
      assert(transRes.content.startsWith("Task one updated: status=worker_active"), "the parked transition must complete: " + transRes.content)
      assert.strictEqual(auditRes.status, "FAIL", "the concurrent audit must derive FAIL from its critical finding")
      const st = JSON.parse(readFileSync(runFile(f.root, RUN, "state.json"), "utf8"))
      assert.strictEqual(st.tasks.one.status, "worker_active", "a transition that landed before the audit's locked write must not be rolled back")
      assert.strictEqual(st.phase, "BLOCKED_BY_SECURITY", "the phase must reflect the audit FAIL result")
      assert.strictEqual(st.sessionAttribution[TRANS_SES]?.taskId, "one", "session attribution must survive the audit's write")
      console.log("✓ audit stale-write (transition first): fresh transition survives the audit's locked write; phase reflects FAIL")
    }

    // Ordering 2: the audit FAIL records first, then the transition lands; the
    // transition must be accepted and must not roll the security-blocked phase back.
    {
      const RUN = "20261018-000000-auditrace2"
      const TRANS_SES = "worker:" + RUN + ":one:r1"
      const f = await mkAuditRaceFixture(RUN, async ({ sessionID }) => testAgentForSession(sessionID))
      const auditRes = await f.tools.security_audit.execute({ ...f.failAuditInput, sessionId: RUN }, { sessionID: f.auditorSession })
      assert.strictEqual(auditRes.status, "FAIL")
      assert.strictEqual(JSON.parse(readFileSync(runFile(f.root, RUN, "state.json"), "utf8")).phase, "BLOCKED_BY_SECURITY")
      await f.tools.task_update.execute({ sessionId: RUN, taskId: "one", status: "worker_active", round: 1 }, { sessionID: TRANS_SES })
      const st = JSON.parse(readFileSync(runFile(f.root, RUN, "state.json"), "utf8"))
      assert.strictEqual(st.tasks.one.status, "worker_active", "the transition landing after the audit must be accepted")
      assert.strictEqual(st.phase, "BLOCKED_BY_SECURITY", "a fresh task transition must not roll back the security-blocked phase")
      console.log("✓ audit stale-write (audit first): later transition survives and the phase stays security-blocked")
    }
  }

  // --- 6h-c: worker_done fails closed when the project root is not a Git
  // repository; state.json must stay byte-identical after the refusal.
  {
    const RUN = "20261018-000000-nogit"
    const nogitRoot = mkdtempSync(join(tmpdir(), "teamwork-nogit-")) // deliberately NOT git-init'd
    const nogitTools = {}
    await registerTeamworkTools(
      {
        tool: { transform: async (cb) => cb({ namespace: () => {}, add: (tool) => { nogitTools[tool.name] = tool } }) },
        session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
      },
      nogitRoot,
    )
    // No installTestTaskUpdate here: the real reducer must run its own git chain.
    await nogitTools.plan.execute({ sessionId: RUN, topology: "small-focused", tasks: [{ id: "A" }] }, { sessionID: ROOT_SES })
    const workerSession = "worker:" + RUN + ":A:r1"
    await nogitTools.task_update.execute({ sessionId: RUN, taskId: "A", status: "worker_active", round: 1 }, { sessionID: workerSession })
    const stateFile = join(nogitRoot, ".opencode", "teamwork", RUN, "state.json")
    const before = readFileSync(stateFile, "utf8")
    const bad = await nogitTools.task_update.execute({ sessionId: RUN, taskId: "A", status: "worker_done", round: 1, executionReceipt: { branch: "teamwork/" + RUN + "-A", commitSha: "a".repeat(40), summary: "fixture summary", checks: [{ name: "fixture", command: "true", exitCode: 0 }], artifacts: ["summary.md"] } }, { sessionID: workerSession })
    assert(bad.content.startsWith("Error:"), "worker_done in a non-Git root must be refused: " + bad.content)
    assert(/unable to verify the project Git root|not a Git repository/.test(bad.content), "the refusal must name the unverifiable Git root: " + bad.content)
    assert.strictEqual(readFileSync(stateFile, "utf8"), before, "state.json must stay byte-identical after the git-root refusal")
    rmSync(nogitRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    console.log("✓ git-unavailable worker_done fails closed: refusal + byte-identical state (non-git root)")
  }
} finally {
  rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

// ==========================================
// Part 7: SEC-1 / SEC-3 — prototype-key integrity and tool-result sanitising
// ==========================================
{
  console.log("Testing prototype-key integrity and tool-result sanitising (SEC-1, SEC-3)...")
  const testDir7 = mkdtempSync(join(tmpdir(), "teamwork-sec1-test-"))
  const protoSnapshot = () => Reflect.ownKeys(Object.prototype).map(String).sort().join(",")
  const protoBefore = protoSnapshot()
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
  const costsOf = (root, runId) => JSON.parse(readFileSync(join(root, ".opencode", "teamwork", runId, "costs.json"), "utf8"))
  const stateOf = (root, runId) => JSON.parse(readFileSync(join(root, ".opencode", "teamwork", runId, "state.json"), "utf8"))
  // Any C0/DEL/C1 control character (incl. ESC, BEL, CSI U+009B, U+0085) in tool output.
  const CTRL = /[\x00-\x1f\x7f-\x9f]/
  const ENV7 = ["HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME", "LOCALAPPDATA"]
  const saved7 = Object.fromEntries(ENV7.map((k) => [k, process.env[k]]))
  const home7 = mkdtempSync(join(testDir7, "home-"))
  // Isolate from the real opencode.db / service.json so the manual addUsd path is deterministic.
  process.env.HOME = home7
  process.env.USERPROFILE = home7
  process.env.XDG_DATA_HOME = join(home7, "data")
  process.env.XDG_STATE_HOME = join(home7, "state")
  process.env.LOCALAPPDATA = join(home7, "localappdata")

  try {
    const fixture = async (runId, taskIds = ["alpha"]) => {
      const root = mkdtempSync(join(testDir7, "sec1-"))
      const tools = {}
      await registerTeamworkTools(
        {
          tool: {
            transform: async (cb) => {
              await cb({ namespace: () => {}, add: (tool) => (tools[tool.name] = tool) })
            },
          },
          session: { get: async ({ sessionID }) => testAgentForSession(sessionID) },
        },
        root,
      )
      installTestTaskUpdate(tools, root)
      const planRes = await tools.plan.execute({ sessionId: runId, topology: "iterative-coding", tasks: taskIds.map((id) => ({ id })) }, {})
      assert(planRes.content.startsWith("Planned"), `fixture plan must succeed: ${planRes.content}`)
      return { root, tools }
    }

    // --- 7a: a legal but Object.prototype-named task id keeps its spend (no NaN, no loss).
    {
      const RUN = "20261018-000000-sec1a"
      const f = await fixture(RUN)
      const res = await f.tools.cost.execute({ sessionId: RUN, taskId: "constructor", addUsd: 0.25 }, {})
      assert(!res.content.includes("NaN"), `breakdown must not contain NaN: ${res.content}`)
      const costs = costsOf(f.root, RUN)
      assert.strictEqual(costs.spentUsd, 0.25, "spentUsd must reflect the constructor-bucket spend")
      assert(hasOwn(costs.byTask, "constructor"), "constructor bucket must be persisted as an own key")
      assert.strictEqual(costs.byTask.constructor, 0.25, "constructor bucket must hold the amount")
      // A second spend accumulates into the same bucket.
      await f.tools.cost.execute({ sessionId: RUN, taskId: "constructor", addUsd: 0.5 }, {})
      assert.strictEqual(costsOf(f.root, RUN).byTask.constructor, 0.75, "constructor bucket must accumulate")
      console.log("✓ taskId 'constructor' is recorded: no NaN, spentUsd and bucket reflect the amount")
    }

    // --- 7b: '__proto__' is REJECTED by the allowlist; nothing is recorded or silently dropped.
    {
      const RUN = "20261018-000000-sec1b"
      const f = await fixture(RUN)
      const res = await f.tools.cost.execute({ sessionId: RUN, taskId: "__proto__", addUsd: 0.5 }, {})
      assert(res.content.startsWith("refused"), `'__proto__' must be refused by validation, got: ${res.content}`)
      const costs = costsOf(f.root, RUN)
      assert.strictEqual(costs.spentUsd, 0, "a refused spend must not change spentUsd")
      assert(!hasOwn(costs.byTask, "__proto__"), "'__proto__' must not be stored as a bucket")
      for (const bad of ["../escape", "a/b", "_sentinel", ""]) {
        const r = await f.tools.cost.execute({ sessionId: RUN, taskId: bad, addUsd: 0.1 }, {})
        if (bad === "") {
          assert(!r.content.startsWith("refused"), "an empty taskId is treated as absent, not refused")
        } else {
          assert(r.content.startsWith("refused"), `taskId ${JSON.stringify(bad)} must be refused: ${r.content}`)
        }
      }
      console.log("✓ taskId '__proto__' (and path-like ids) are refused by validation, never silently dropped")
    }

    // --- 7c: a task absent from the plan cannot be injected via an inherited member name.
    {
      const RUN = "20261018-000000-sec1c"
      const f = await fixture(RUN)
      for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
        const r = await f.tools.task_update.execute({ sessionId: RUN, taskId: id, status: "worker_active" }, {})
        assert(r.content.startsWith("Error:"), `task_update('${id}') for an absent or unsafe task must be refused: ${r.content}`)
      }
      assert.deepStrictEqual(Object.keys(stateOf(f.root, RUN).tasks), ["alpha"], "state.json must gain no phantom task")
      console.log("✓ task_update for an absent 'constructor'/'__proto__' injects no phantom task")
    }

    // --- 7d: a plan CAN declare 'constructor' as a normal task, and it works end to end.
    {
      const RUN = "20261018-000000-sec1d"
      const f = await fixture(RUN, ["constructor"])
      const st = stateOf(f.root, RUN)
      assert(hasOwn(st.tasks, "constructor"), "planned 'constructor' task must be an own key in state.json")
      const upd = await f.tools.task_update.execute({ sessionId: RUN, taskId: "constructor", status: "worker_active" }, {})
      assert(upd.content.startsWith("Task constructor updated"), `valid 'constructor' task must update: ${upd.content}`)
      assert.strictEqual(stateOf(f.root, RUN).tasks.constructor.status, "worker_active")
      console.log("✓ a planned task named 'constructor' is an ordinary task")
    }

    // --- 7e: plan refuses unsafe ids (task or dependsOn) and writes nothing for the refused plan.
    {
      const RUN = "20261018-000000-sec1e"
      const f = await fixture(RUN, ["ok"])
      const before = readFileSync(join(f.root, ".opencode", "teamwork", RUN, "plan.dag.json"), "utf8")
      for (const bad of [
        { tasks: [{ id: "__proto__" }] },
        { tasks: [{ id: "constructor/../x" }] },
        { tasks: [{ id: "ok2" }, { id: "a b" }] },
        { tasks: [{ id: "ok2", dependsOn: ["../up"] }] },
      ]) {
        const r = await f.tools.plan.execute({ sessionId: RUN, topology: "iterative-coding", ...bad }, {})
        assert(r.content.startsWith("refused"), `plan with unsafe id must be refused: ${r.content}`)
      }
      const after = readFileSync(join(f.root, ".opencode", "teamwork", RUN, "plan.dag.json"), "utf8")
      assert.strictEqual(after, before, "a refused plan must not overwrite plan.dag.json")
      console.log("✓ teamwork_plan refuses unsafe task ids and dependsOn before writing anything")
    }

    // --- 7f: SEC-3 — the branch echoed by task_update carries no raw control characters.
    {
      const RUN = "20261018-000000-sec3a"
      const f = await fixture(RUN)
      const hostile = "feat\x1b]52;c;SGVsbG8=\x07\u009b31m\x7f\u0085\u2028end"
      const r = await f.tools.task_update.execute({ sessionId: RUN, taskId: "alpha", status: "worker_active", branch: hostile }, {})
      assert(r.content.includes("branch=feat"), `branch must still be echoed: ${r.content}`)
      assert(!CTRL.test(r.content), `tool-result content must carry no control character: ${JSON.stringify(r.content)}`)
      assert(!r.content.includes("\u2028"), "no line separator in content")
      console.log("✓ task_update echoes the branch with ESC/OSC52/C1/DEL/U+0085 removed")
    }

    // --- 7g: SEC-3 — a hostile bucket key (legacy costs.json) is not echoed raw by cost.
    {
      const RUN = "20261018-000000-sec3b"
      const f = await fixture(RUN)
      const file = join(f.root, ".opencode", "teamwork", RUN, "costs.json")
      const costs = costsOf(f.root, RUN)
      costs.byTask = { ["k\x1b]52;c;QQ==\x07\u009b\x7f\u0085z"]: 0.1 }
      costs.spentUsd = 0.1
      writeFileSync(file, JSON.stringify(costs))
      const r = await f.tools.cost.execute({ sessionId: RUN }, {})
      assert(r.content.includes("$0.1"), `breakdown must still show the amount: ${r.content}`)
      // The template's own "\n" line separators are allowed; nothing else may be control.
      assert(!CTRL.test(r.content.replace(/\n/g, "")), `cost breakdown must carry no control character: ${JSON.stringify(r.content)}`)
      console.log("✓ teamwork_cost echoes bucket keys with ESC/OSC52/C1/DEL/U+0085 removed")
    }

    // --- 7h: per-task tokens through the session tree still accumulate for a 'constructor' bucket.
    {
      let haveSqlite = true
      try {
        await import("node:sqlite")
      } catch {
        haveSqlite = false
      }
      if (!haveSqlite) {
        console.log("⊘ skipped 'constructor' token-tree test: no node:sqlite")
      } else {
        const { DatabaseSync } = await import("node:sqlite")
        const RUN = "20261018-000000-sec1h"
        const f = await fixture(RUN, ["constructor"])
        const dbPath = join(home7, "data", "opencode", "opencode.db")
        mkdirSync(dirname(dbPath), { recursive: true })
        const db = new DatabaseSync(dbPath)
        try {
          db.exec(`DROP TABLE IF EXISTS session_v2;
            CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, time_created INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, cost REAL,
              tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
              tokens_cache_read INTEGER, tokens_cache_write INTEGER);
            INSERT INTO session_v2 VALUES ('ses_sec1_root', NULL, 'sentinel', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0);
            INSERT INTO session_v2 VALUES ('ses_sec1_worker', 'ses_sec1_root', 'team/worker', NULL, NULL, NULL, NULL, NULL, NULL, 0.3, 1000, 200, 10, 50, 5);`)
        } finally {
          db.close()
        }
        await f.tools.task_update.execute({ sessionId: RUN, taskId: "constructor", status: "worker_active", round: 1 }, { sessionID: "ses_sec1_worker" })
        const res = await f.tools.cost.execute({ sessionId: RUN, taskId: "constructor" }, { sessionID: "ses_sec1_root" })
        assert(!res.content.includes("NaN"), `no NaN in breakdown: ${res.content}`)
        const costs = costsOf(f.root, RUN)
        assert.strictEqual(costs.byTask.constructor, 0.3, "worker spend must bucket to 'constructor'")
        assert.strictEqual(costs.spentUsd, 0.3)
        assert(hasOwn(costs.byTaskTokens, "constructor"), "byTaskTokens must hold an own 'constructor' key")
        assert.deepStrictEqual(costs.byTaskTokens.constructor, {
          input: 1000,
          output: 200,
          reasoning: 10,
          cache: { read: 50, write: 5 },
        })
        console.log("✓ per-task tokens accumulate through the session tree for a 'constructor' bucket")
      }
    }

    // --- 7j: recovery is Sentinel-only, refuses live sessions, reattaches completed workers, requeues orphans, and is replay-idempotent.
    {
      const savedRecoveryXdg = process.env.XDG_DATA_HOME
      const recoveryRoot = mkdtempSync(join(tmpdir(), "recovery-engine-"))
      const recoveryData = join(recoveryRoot, "data")
      const dbPath = join(recoveryData, "opencode", "opencode.db")
      mkdirSync(dirname(dbPath), { recursive: true })
      process.env.XDG_DATA_HOME = recoveryData
      try {
      const { DatabaseSync } = await import("node:sqlite")
      const recoveryTools = {}
      const sessionInfo = new Map()
      const recoveryCtx = {
        tool: { transform: async (cb) => cb({ namespace: () => {}, add: (tool) => (recoveryTools[tool.name] = tool) }) },
        session: { get: async ({ sessionID }) => {
          if (typeof sessionID === "string" && sessionID.startsWith("sentinel:")) return { agent: "team/sentinel", model: "test/model" }
          return sessionInfo.get(sessionID)
        } },
      }
      await registerTeamworkTools(recoveryCtx, recoveryRoot)
      assert(recoveryTools.recover, "recover tool must be registered")
      const seedRecoveryDb = (rootId, childId, childState) => {
        const db = new DatabaseSync(dbPath)
        try {
          db.exec("DROP TABLE IF EXISTS session_v2; CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, time_created INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT, time_suspended INTEGER, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)")
          const insert = db.prepare("INSERT INTO session_v2 (id,parent_id,agent,title,time_created,time_busy,time_idle,idle_outcome,time_suspended,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          insert.run(rootId, null, "team/sentinel", "Teamwork run", Date.now(), Date.now(), null, null, null, 0, 0, 0, 0, 0, 0)
          insert.run(childId, rootId, "team/worker", "Task alpha", Date.now(), Date.now(), childState.timeIdle, childState.idleOutcome, null, 0.1, 10, 2, 0, 0, 0)
        } finally { db.close() }
      }
      const makeRecoveryRun = (runId, rootId, childId, round = 1) => {
        const dir = join(recoveryRoot, ".opencode", "teamwork", runId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "plan.dag.json"), JSON.stringify({ sessionId: runId, tasks: [{ id: "alpha", agent: "team/worker" }] }))
        writeFileSync(join(dir, "state.json"), JSON.stringify({ sessionId: runId, phase: "DISPATCH", tasks: { alpha: { status: "worker_active", round, branch: "teamwork/" + runId + "-alpha", workerSessionId: childId, workerAgent: "team/worker", workerStartedAt: new Date().toISOString() } }, sessionAttribution: { [childId]: { taskId: "alpha", round, role: "worker", agent: "team/worker" } } }))
        writeFileSync(join(dir, "costs.json"), JSON.stringify({ sessionId: runId, rootSessionIds: [rootId], budgetUsd: 5, spentUsd: 0, byTask: {}, byTaskTokens: {}, byAgent: {} }))
        writeFileSync(join(dir, "snapshots.json"), JSON.stringify({ sessionId: runId, rootSessionIds: [rootId], bySession: {} }))
        return dir
      }
      const readState = (dir) => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))
      const eventCount = (dir) => existsSync(join(dir, "events.jsonl")) ? readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).length : 0

      // A worker cannot invoke recovery.
      {
        const runId = "20261018-000000-recover-auth"
        const rootId = "ses_recover_auth_root"
        const childId = "ses_recover_auth_worker"
        const dir = makeRecoveryRun(runId, rootId, childId)
        const refused = await recoveryTools.recover.execute({ sessionId: runId, taskId: "alpha", reason: "QA" }, { sessionID: childId })
        assert(refused.content.includes("only the authenticated Sentinel"), "non-Sentinel recovery must fail closed")
        assert.strictEqual(readState(dir).tasks.alpha.status, "worker_active")
        assert.strictEqual(eventCount(dir), 0)
      }

      // A live worker session is never requeued.
      {
        const runId = "20261018-000000-recover-live"
        const rootId = "ses_recover_live_root"
        const childId = "ses_recover_live_worker"
        const dir = makeRecoveryRun(runId, rootId, childId)
        seedRecoveryDb(rootId, childId, { timeIdle: null, idleOutcome: null })
        sessionInfo.set(childId, { agent: "team/worker", time_idle: null, idle_outcome: null })
        const refused = await recoveryTools.recover.execute({ sessionId: runId, taskId: "alpha", reason: "QA" }, { sessionID: "sentinel:" + runId })
        assert(refused.content.includes("still match task alpha"), "live session must block recovery")
        assert.strictEqual(readState(dir).tasks.alpha.status, "worker_active")
        assert.strictEqual(eventCount(dir), 0)
      }

      // A uniquely identified completed worker is reattached once; replay has no second event.
      {
        const runId = "20261018-000000-recover-reattach"
        const rootId = "ses_recover_reattach_root"
        const childId = "ses_recover_reattach_worker"
        const dir = makeRecoveryRun(runId, rootId, childId)
        seedRecoveryDb(rootId, childId, { timeIdle: Date.now(), idleOutcome: "succeeded" })
        const args = { sessionId: runId, taskId: "alpha", reason: "QA completed child" }
        const first = await recoveryTools.recover.execute(args, { sessionID: "sentinel:" + runId })
        assert.strictEqual(first.status, "worker_active")
        assert.strictEqual(readState(dir).tasks.alpha.recovery.reattachedSessionId, childId)
        assert.strictEqual(eventCount(dir), 1)
        const replay = await recoveryTools.recover.execute(args, { sessionID: "sentinel:" + runId })
        assert.strictEqual(replay.idempotent, true, "reattach replay must be idempotent")
        assert.strictEqual(eventCount(dir), 1, "reattach replay must not append a second terminal/recovery event")
      }

      // An orphaned round 2 worker is requeued as verified_fail round 1; replay is idempotent.
      {
        const runId = "20261018-000000-recover-requeue"
        const rootId = "ses_recover_requeue_root"
        const childId = "ses_recover_requeue_worker"
        const dir = makeRecoveryRun(runId, rootId, childId, 2)
        seedRecoveryDb(rootId, childId, { timeIdle: Date.now(), idleOutcome: "error" })
        sessionInfo.set(childId, { agent: "team/worker", time_idle: Date.now(), idle_outcome: "error" })
        const args = { sessionId: runId, taskId: "alpha", reason: "QA crashed child" }
        const first = await recoveryTools.recover.execute(args, { sessionID: "sentinel:" + runId })
        const afterFirst = readState(dir)
        assert.strictEqual(first.status, "verified_fail")
        assert.strictEqual(first.round, 1)
        assert.strictEqual(afterFirst.tasks.alpha.round, 1)
        assert.strictEqual(afterFirst.sessionAttribution[childId].status, "orphaned")
        assert.strictEqual(eventCount(dir), 1)
        const replay = await recoveryTools.recover.execute(args, { sessionID: "sentinel:" + runId })
        assert.strictEqual(replay.idempotent, true, "orphan requeue replay must be idempotent")
        assert.strictEqual(eventCount(dir), 1, "orphan requeue replay must not append a second event")
      }
      console.log("PASS recovery: Sentinel-only, live-session guard, reattach, requeue round, idempotent replay")
      } finally {
        if (savedRecoveryXdg === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = savedRecoveryXdg
        rmSync(recoveryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      }
    }

    // --- 7i: Object.prototype was never modified by any of the above.
    assert.strictEqual(protoSnapshot(), protoBefore, "Object.prototype must have no new or removed own keys")
    assert.strictEqual(({}).spentUsd, undefined, "no global pollution via spentUsd")
    assert.strictEqual(({}).lastCost, undefined, "no global pollution via lastCost")
    console.log("✓ Object.prototype is unmodified after all SEC-1/SEC-3 cases")
  } finally {
    for (const k of ENV7) {
      if (saved7[k] === undefined) delete process.env[k]
      else process.env[k] = saved7[k]
    }
    rmSync(testDir7, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
