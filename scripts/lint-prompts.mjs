#!/usr/bin/env node
// Prompt/agent linter for opencode-teamwork-v2.
//
// Guards the invariants we keep breaking by hand:
//   * one canonical artifact root (.opencode/teamwork/<session-id>/)
//   * one canonical topology enum (parsed from docs/ARTIFACTS.md)
//   * no duplicated "run-time reminder" blocks / self-referential "agent file"
//   * no stale references (Antigravity, defaults.ts, agent.team/*)
//   * no `effect: ask` in agents that run in parallel (would stall a run)
//   * every command template consumes $ARGUMENTS
//
// Usage: node scripts/lint-prompts.mjs   (exit 1 on any violation)

import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, basename } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const agentsDir = join(root, "agents", "team")
const pluginFile = join(root, "plugins", "opencode-teamwork", "index.ts")
const artifactsFile = join(root, "docs", "ARTIFACTS.md")

const errors = []
const fail = (file, msg) => errors.push(`${basename(file)}: ${msg}`)

const agents = readdirSync(agentsDir).filter((f) => f.endsWith(".md"))
const read = (p) => readFileSync(p, "utf8")

// Canonical topologies, parsed from docs/ARTIFACTS.md so there is one source.
let canonical = []
if (!existsSync(artifactsFile)) {
  errors.push("docs/ARTIFACTS.md is missing")
} else {
  const md = read(artifactsFile)
  canonical = [...md.matchAll(/^\| `([a-z][a-z-]+)` \|/gm)].map((m) => m[1])
  if (canonical.length < 6) errors.push(`docs/ARTIFACTS.md: expected >=6 topologies, found ${canonical.length}`)
}

const LEGACY = ["large-swarm", "doc-review", "long-proof", "massive-proof-swarm"]
const FORBIDDEN = [
  ["Antigravity", "attribution removed; describe behavior, don't name-drop"],
  ["defaults.ts", "stale path — models live in agent frontmatter / teamwork.json"],
  ["agent.team/*", "stale V1 config key"],
  ["run-time reminder", "duplicated prompt block"],
  ["are in your agent file", "self-referential instruction"],
  ["in your agent file", "self-referential instruction"],
  [".teamwork-runs", "old artifact root"],
  ["<run-id>", "old id terminology"],
]

const PARALLEL_AGENTS = new Set([
  "proposer.md", "synthesizer.md", "worker.md", "proof-worker.md",
  "falsifier.md", "scout.md", "verifier.md",
])

for (const file of agents) {
  const path = join(agentsDir, file)
  const text = read(path)

  // Frontmatter
  const fm = text.match(/^---\n([\s\S]*?)\n---/)
  if (!fm) { fail(path, "missing frontmatter"); continue }
  if (file === "sentinel.md" && !/^mode:\s*all\s*$/m.test(fm[1])) {
    fail(path, "must use mode: all so BMad Loop can invoke Sentinel as a native child while retaining /teamwork primary mode")
  }
  if (file === "sentinel.md") {
    if (text.includes("maxConcurrentWorkers: 8") || text.includes("$20") || text.includes('budgetSource: "default"')) {
      fail(path, "contains an unauthorized worker-cap escalation or invented default USD budget")
    }
    if (!text.includes("No default numeric budget cap exists") || !text.includes("currently 5")) {
      fail(path, "must state the no-default-budget and current five-worker project policy")
    }
  }
  for (const key of ["description", "mode", "model"]) {
    if (!new RegExp(`^${key}:`, "m").test(fm[1])) fail(path, `frontmatter missing '${key}'`)
  }

  // Forbidden references
  for (const [needle, why] of FORBIDDEN) {
    if (text.includes(needle)) fail(path, `contains '${needle}' (${why})`)
  }

  // Legacy topology names allowed only on an alias-mapping line (contains '→')
  for (const line of text.split("\n")) {
    if (line.includes("→")) continue
    for (const legacy of LEGACY) {
      if (line.includes(legacy)) fail(path, `uses legacy topology '${legacy}'`)
    }
  }

  // Parallel agents must not block on 'ask'
  if (PARALLEL_AGENTS.has(file) && /effect:\s*ask/.test(text)) {
    fail(path, "uses 'effect: ask' but runs in parallel (would stall the run)")
  }
}

// Plugin: commands must consume $ARGUMENTS and not use old paths
const plugin = read(pluginFile)
if (plugin.includes(".teamwork-runs")) fail(pluginFile, "old artifact root")
if (plugin.includes("maxConcurrentWorkers: 8") || plugin.includes("$20") || plugin.includes("default $20")) {
  fail(pluginFile, "command template contains an unauthorized worker-cap escalation or invented default USD budget")
}
for (const legacy of ["team-orchestrate", "team-propose", "team-falsify", "team-synthesize", "team-review"]) {
  if (plugin.includes(`name: "${legacy}"`)) fail(pluginFile, `legacy V1 command ${legacy} must not be registered`)
}
const orchestratorCompat = read(join(agentsDir, "orchestrator.md"))
if (!orchestratorCompat.includes("Teamwork V2 compatibility entrypoint") || !orchestratorCompat.includes("@team/sentinel")) {
  fail(join(agentsDir, "orchestrator.md"), "legacy orchestrator must delegate to Teamwork V2 Sentinel")
}
const argCount = (plugin.match(/\$ARGUMENTS/g) || []).length
const cmdCount = (plugin.match(/name:\s*"/g) || []).length
if (argCount < 1) fail(pluginFile, "no $ARGUMENTS substitution found")
if (argCount < cmdCount - 1) fail(pluginFile, `only ${argCount} $ARGUMENTS for ~${cmdCount} commands`)

// Canonical topology names must appear in the agents that route on them
for (const file of ["sentinel.md", "crafter.md"]) {
  const text = read(join(agentsDir, file))
  const missing = canonical.filter((t) => !text.includes(`\`${t}\``))
  if (missing.length) fail(join(agentsDir, file), `missing canonical topologies: ${missing.join(", ")}`)
}

// Guardrail invariants (see docs/GUARDRAILS.md)
if (!existsSync(join(root, "docs", "GUARDRAILS.md"))) errors.push("docs/GUARDRAILS.md is missing")
if (!agents.includes("security-auditor.md")) errors.push("agents/team/security-auditor.md is missing")

const toolsFile = join(root, "plugins", "opencode-teamwork", "tools.ts")
if (existsSync(toolsFile)) {
  const t = read(toolsFile)
  if (!/SESSION_ID/.test(t)) fail(toolsFile, "no session-id allowlist found")
  if (!/relative\(/.test(t) || !/startsWith\("\.\."\)/.test(t)) fail(toolsFile, "no path-containment check found")
  if (!/realpathSync\(/.test(t)) fail(toolsFile, "no realpath containment check (symlink escape)")
  if (!/lstatSync\(/.test(t)) fail(toolsFile, "no lstat check (symlinked run dir)")
  if (!/permission\?\.hook|permission\.hook/.test(t)) fail(toolsFile, "no permission hook found")
  if (t.includes("budgetUsd ?? 20") || t.includes("costs.budgetUsd ?? 20")) fail(toolsFile, "must not invent a default USD budget")
}

// No unquoted session-id / command substitution in a git command (injection).
// Scans the agent files AND the plugin's command templates.
const shellScanFiles = [...agents.map((f) => join(agentsDir, f)), pluginFile]
for (const path of shellScanFiles) {
  // Join backslash line-continuations so a split command can't slip through.
  for (const line of read(path).replace(/\\\r?\n/g, " ").split("\n")) {
    if (!/\bgit\s/.test(line)) continue
    if (line.includes("<session-id>")) fail(path, "unquoted <session-id> in a git command (command-injection risk)")
    if (line.includes("$(")) fail(path, "command substitution in a git command")
  }
}

if (errors.length) {
  console.error(`✗ prompt lint failed (${errors.length}):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`✓ prompt lint passed (${agents.length} agents, ${canonical.length} topologies)`)
