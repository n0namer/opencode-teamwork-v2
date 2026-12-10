// opencode-teamwork — Teamwork engine tools + hooks (V2 plugin API)
//
// Turns the mechanics that the prompts used to describe in prose (run dir,
// plan, state, cost, pitfalls, resume) into real tools, and uses hooks to
// enforce the read-only guarantee and to inject run context automatically.
//
// Security notes:
//   * Every run path is built from a VALIDATED session id and asserted to stay
//     inside the run root (no path traversal / arbitrary file write).
//   * Untrusted run state is sanitised before it is injected into any system
//     prompt (no stored prompt injection).
//   * The read-only policy is an explicit per-agent deny list (fail-closed):
//     an unknown agent is not silently allowed to escalate via subagent/webfetch.
//
// No OpenCode imports: tool definitions are plain objects, so the loader never
// has to resolve node_modules for this package.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, appendFileSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"

// ---------------------------------------------------------------------------
// OpenCode native cost tracking
//
// Total consumption is computed exactly from OpenCode across the entire
// session tree: the root Sentinel session + all spawned child/subagent
// sessions (workers, verifiers, scouts, challengers, etc.).
//
// We discover OpenCode session trees via three redundant channels:
//   1. OpenCode SQLite database (`session_v2` recursive query) via `node:sqlite`
//   2. OpenCode SQLite database via `sqlite3` CLI
//   3. OpenCode background service API (`GET /api/session?parentID=...`)
//   4. Native client fallback (`ctx.session.get({ sessionID })`)
//
// We snapshot cumulative cost per session and report deltas, ensuring a run's
// spend is measured honestly — never self-reported or lost if a worker halts.
// ---------------------------------------------------------------------------

interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

interface SessionSnapshot {
  /** Last observed cumulative cost for this OpenCode session, in USD. */
  lastCost: number
  lastTokens: TokenUsage
  agent?: string
  timestamp: string
}

interface SnapshotsFile {
  sessionId: string
  rootSessionIds?: string[]
  bySession: Record<string, SessionSnapshot>
}

interface SessionUsageItem {
  id: string
  parentId?: string
  agent?: string
  title?: string
  timeCreated?: number | null
  timeBusy?: number | null
  timeIdle?: number | null
  idleOutcome?: string | null
  timeSuspended?: number | null
  cost: number
  tokens: TokenUsage
}

interface TreeUsageResult {
  sessions: SessionUsageItem[]
  source: string
}

function normalizeTokens(t: any): TokenUsage {
  return {
    input: Number(t?.input) || 0,
    output: Number(t?.output) || 0,
    reasoning: Number(t?.reasoning) || 0,
    cache: { read: Number(t?.cache?.read) || 0, write: Number(t?.cache?.write) || 0 },
  }
}

function readSnapshots(file: string): SnapshotsFile | undefined {
  try {
    refuseSymlink(file)
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SnapshotsFile
    if (!parsed || typeof parsed !== "object" || typeof parsed.bySession !== "object") return undefined
    if (!Array.isArray(parsed.rootSessionIds)) parsed.rootSessionIds = []
    return parsed
  } catch {
    return undefined
  }
}

function writeSnapshots(file: string, value: SnapshotsFile) {
  refuseSymlink(file)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + ".tmp"
  refuseSymlink(tmp)
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n")
  renameSync(tmp, file)
}

function getOpencodeDbPath(): string | undefined {
  const candidates: string[] = []
  if (process.env.XDG_DATA_HOME) {
    candidates.push(join(process.env.XDG_DATA_HOME, "opencode", "opencode.db"))
  }
  const home = homedir()
  candidates.push(join(home, ".local", "share", "opencode", "opencode.db"))
  candidates.push(join(home, "Library", "Application Support", "opencode", "opencode.db"))
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, "opencode", "opencode.db"))
  }
  candidates.push(join(home, "AppData", "Local", "opencode", "opencode.db"))
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p
    } catch {}
  }
  return undefined
}

function getOpencodeService(): { url: string; auth: string } | undefined {
  const candidates: string[] = []
  if (process.env.XDG_STATE_HOME) {
    candidates.push(join(process.env.XDG_STATE_HOME, "opencode", "service.json"))
  }
  const home = homedir()
  candidates.push(join(home, ".local", "state", "opencode", "service.json"))
  candidates.push(join(home, "Library", "Application Support", "opencode", "service.json"))
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, "opencode", "service.json"))
  }
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const raw = JSON.parse(readFileSync(p, "utf8"))
        if (raw?.url) {
          const auth = "Basic " + Buffer.from(`opencode:${raw.password ?? ""}`).toString("base64")
          return { url: raw.url, auth }
        }
      }
    } catch {}
  }
  return undefined
}

async function fetchServiceTree(url: string, auth: string, rootIds: string[]): Promise<SessionUsageItem[] | undefined> {
  const sessions: SessionUsageItem[] = []
  const seen = new Set<string>()
  const queue: string[] = [...rootIds]

  for (const rootId of rootIds) {
    if (seen.has(rootId)) continue
    seen.add(rootId)
    try {
      const res = await fetch(`${url}/api/session/${encodeURIComponent(rootId)}`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(3000),
      })
      if (res.ok) {
        const json: any = await res.json()
        const s = json?.data
        if (s && typeof s.cost === "number") {
          sessions.push({
            id: s.id,
            parentId: s.parentID,
            agent: s.agent,
            title: s.title,
            timeCreated: s.time_created ?? null,
            timeBusy: s.time_busy ?? null,
            timeIdle: s.time_idle ?? null,
            idleOutcome: s.idle_outcome ?? null,
            timeSuspended: s.time_suspended ?? null,
            cost: s.cost,
            tokens: normalizeTokens(s.tokens),
          })
        }
      }
    } catch {}
  }

  while (queue.length > 0) {
    const parentId = queue.shift()!
    try {
      const res = await fetch(`${url}/api/session?parentID=${encodeURIComponent(parentId)}`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(3000),
      })
      if (res.ok) {
        const json: any = await res.json()
        const children = Array.isArray(json?.data) ? json.data : []
        for (const c of children) {
          if (c?.id && !seen.has(c.id)) {
            seen.add(c.id)
            queue.push(c.id)
            sessions.push({
              id: c.id,
              parentId: c.parentID,
              agent: c.agent,
              title: c.title,
              timeCreated: c.time_created ?? null,
              timeBusy: c.time_busy ?? null,
              timeIdle: c.time_idle ?? null,
              idleOutcome: c.idle_outcome ?? null,
              timeSuspended: c.time_suspended ?? null,
              cost: Number(c.cost) || 0,
              tokens: normalizeTokens(c.tokens),
            })
          }
        }
      }
    } catch {}
  }

  return sessions.length ? sessions : undefined
}

/**
 * Read the real cumulative cost + tokens for an OpenCode session tree (root +
 * all child/subagent sessions).
 */
async function readSessionTreeUsage(
  ctx: any,
  rootIds: string[],
  fallbackSessionId?: string,
): Promise<TreeUsageResult | undefined> {
  const safeIds = Array.from(new Set([...rootIds, ...(rootIds.length === 0 && fallbackSessionId ? [fallbackSessionId] : [])])).filter(
    (id) => typeof id === "string" && /^[0-9A-Za-z_.-]+$/.test(id),
  )
  if (!safeIds.length) return undefined

  // 1. Try local SQLite database (node:sqlite)
  const dbPath = getOpencodeDbPath()
  if (dbPath) {
    try {
      const { DatabaseSync } = await import("node:sqlite")
      const db = new DatabaseSync(dbPath, { readOnly: true })
      let rows: any[] = []
      try {
      const placeholders = safeIds.map(() => "?").join(", ")
      const stmt = db.prepare(`
        WITH RECURSIVE tree AS (
          SELECT id, parent_id, agent, title, time_created, time_busy, time_idle, idle_outcome, time_suspended, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
          FROM session_v2 WHERE id IN (${placeholders})
          UNION
          SELECT s.id, s.parent_id, s.agent, s.title, s.time_created, s.time_busy, s.time_idle, s.idle_outcome, s.time_suspended, s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write
          FROM session_v2 s JOIN tree t ON s.parent_id = t.id
        )
        SELECT id, parent_id, agent, title, time_created, time_busy, time_idle, idle_outcome, time_suspended, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM tree;
      `)
      rows = stmt.all(...safeIds)
      } finally {
        try { db.close() } catch {}
      }
      if (rows && rows.length > 0) {
        return {
          sessions: rows.map((r: any) => ({
            id: String(r.id),
            parentId: r.parent_id ? String(r.parent_id) : undefined,
            agent: r.agent ? String(r.agent) : undefined,
            title: r.title ? String(r.title) : undefined,
            timeCreated: r.time_created == null ? null : Number(r.time_created),
            timeBusy: r.time_busy == null ? null : Number(r.time_busy),
            timeIdle: r.time_idle == null ? null : Number(r.time_idle),
            idleOutcome: r.idle_outcome ? String(r.idle_outcome) : null,
            timeSuspended: r.time_suspended == null ? null : Number(r.time_suspended),
            cost: Number(r.cost) || 0,
            tokens: {
              input: Number(r.tokens_input) || 0,
              output: Number(r.tokens_output) || 0,
              reasoning: Number(r.tokens_reasoning) || 0,
              cache: { read: Number(r.tokens_cache_read) || 0, write: Number(r.tokens_cache_write) || 0 },
            },
          })),
          source: "opencode database (node:sqlite)",
        }
      }
    } catch {}

    // 2. Try sqlite3 CLI fallback
    try {
      const inClause = safeIds.map((id) => `'${id}'`).join(", ")
      const sql = `
        WITH RECURSIVE tree AS (
          SELECT id, parent_id, agent, title, time_created, time_busy, time_idle, idle_outcome, time_suspended, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
          FROM session_v2 WHERE id IN (${inClause})
          UNION
          SELECT s.id, s.parent_id, s.agent, s.title, s.time_created, s.time_busy, s.time_idle, s.idle_outcome, s.time_suspended, s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write
          FROM session_v2 s JOIN tree t ON s.parent_id = t.id
        )
        SELECT id, coalesce(parent_id, ''), coalesce(agent, ''), coalesce(title, ''), coalesce(time_created, ''), coalesce(time_busy, ''), coalesce(time_idle, ''), coalesce(idle_outcome, ''), coalesce(time_suspended, ''), cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM tree;
      `
      const raw = execFileSync("sqlite3", [dbPath, "-separator", "\t", sql], { encoding: "utf8", timeout: 5000 })
      const lines = raw.trim().split("\n").filter(Boolean)
      if (lines.length > 0) {
        return {
          sessions: lines.map((line) => {
            const [id, parentId, agent, title, timeCreated, timeBusy, timeIdle, idleOutcome, timeSuspended, cost, inp, out, reas, cr, cw] = line.split("\t")
            return {
              id,
              parentId: parentId || undefined,
              agent: agent || undefined,
              title: title || undefined,
              timeCreated: timeCreated ? Number(timeCreated) : null,
              timeBusy: timeBusy ? Number(timeBusy) : null,
              timeIdle: timeIdle ? Number(timeIdle) : null,
              idleOutcome: idleOutcome || null,
              timeSuspended: timeSuspended ? Number(timeSuspended) : null,
              cost: Number(cost) || 0,
              tokens: {
                input: Number(inp) || 0,
                output: Number(out) || 0,
                reasoning: Number(reas) || 0,
                cache: { read: Number(cr) || 0, write: Number(cw) || 0 },
              },
            }
          }),
          source: "opencode database (sqlite3 CLI)",
        }
      }
    } catch {}
  }

  // 3. Try OpenCode background service API
  const svc = getOpencodeService()
  if (svc) {
    try {
      const items = await fetchServiceTree(svc.url, svc.auth, safeIds)
      if (items && items.length > 0) {
        return {
          sessions: items,
          source: "opencode service API",
        }
      }
    } catch {}
  }

  // 4. Fallback to client ctx.session.get
  const fallbackSessions: SessionUsageItem[] = []
  for (const id of safeIds) {
    const u = await readSessionUsage(ctx, id)
    if (u) {
      let info: any
      try { info = await ctx.session.get({ sessionID: id }) } catch {}
      fallbackSessions.push({ id, parentId: info?.parentID, agent: info?.agent, title: info?.title, timeCreated: info?.time_created ?? null, timeBusy: info?.time_busy ?? null, timeIdle: info?.time_idle ?? null, idleOutcome: info?.idle_outcome ?? null, timeSuspended: info?.time_suspended ?? null, cost: u.cost, tokens: u.tokens })
    }
  }
  if (fallbackSessions.length > 0) {
    return {
      sessions: fallbackSessions,
      source: `opencode session ${safeIds[0]}`,
    }
  }

  return undefined
}

/**
 * Read cumulative cost + tokens for a single session from ctx.session.get.
 * Used for baselines or as a single-session fallback.
 */
async function readSessionUsage(
  ctx: any,
  sessionID: string | undefined,
): Promise<{ cost: number; tokens: TokenUsage } | undefined> {
  if (!sessionID || typeof ctx?.session?.get !== "function") return undefined
  try {
    const info = await ctx.session.get({ sessionID })
    if (!info || typeof info.cost !== "number") return undefined
    return { cost: info.cost, tokens: normalizeTokens(info.tokens) }
  } catch {
    return undefined
  }
}

/** Reject if `p` does not settle within `ms`; the timer is always cleared. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms)
  })
  return Promise.race([p, guard]).finally(() => clearTimeout(timer))
}

/**
 * Best-effort actor lookup for the calling session. Fail-open: never throws and
 * never blocks longer than 2s. Order: the client's session.get agent, then the
 * agent recorded for that session in snapshots.json (same source as
 * bySession[*].agent). Returns undefined when neither is available.
 */
async function deriveCallerAgent(ctx: any, run: string, sessionID: string | undefined): Promise<string | undefined> {
  if (!sessionID) return undefined
  try {
    if (typeof ctx?.session?.get === "function") {
      const info: any = await withTimeout(Promise.resolve(ctx.session.get({ sessionID })), 2000)
      const a = typeof info?.agent === "string" ? clean(info.agent, 64).trim() : ""
      if (a) return a
    }
  } catch {}
  try {
    const a = readSnapshots(join(run, "snapshots.json"))?.bySession?.[sessionID]?.agent
    if (typeof a === "string") {
      const c = clean(a, 64).trim()
      if (c) return c
    }
  } catch {}
  return undefined
}

function isLiveSessionInfo(info: any, expectedAgent?: string): boolean {
  if (!info || (expectedAgent && info.agent !== expectedAgent)) return false
  if ((info.time_idle ?? info.timeIdle) != null || (info.idle_outcome ?? info.idleOutcome) != null || (info.time_suspended ?? info.timeSuspended) != null) return false
  return true
}

type TokenTotals = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

/** Non-negative integer, 0 for anything non-finite. */
function tokenInt(v: unknown): number {
  const n = Math.round(Number(v))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Add the token delta (cur - prev.lastTokens) of one session to
 * costs.byTaskTokens[bucket]. Mirrors the cost-delta baseline: no prior snapshot
 * means the full current total is the delta. A prior snapshot without
 * lastTokens cannot yield an honest delta, so it is skipped. An all-zero token
 * delta returns early WITHOUT touching either map, so byTaskTokens and byTask
 * key sets can diverge (a bucket can have spend and no token entry).
 * Both maps are null-prototype (see nullMap) so no bucket name collides.
 */
function accumulateTokenDelta(costs: any, bucket: string, cur: TokenTotals | undefined, prev: any) {
  if (!cur || typeof cur !== "object") return
  if (prev && !prev.lastTokens) return
  const base: any = prev ? prev.lastTokens : undefined
  const d = {
    input: tokenInt(cur.input) - tokenInt(base?.input),
    output: tokenInt(cur.output) - tokenInt(base?.output),
    reasoning: tokenInt(cur.reasoning) - tokenInt(base?.reasoning),
    cache: {
      read: tokenInt(cur.cache?.read) - tokenInt(base?.cache?.read),
      write: tokenInt(cur.cache?.write) - tokenInt(base?.cache?.write),
    },
  }
  const parts = [d.input, d.output, d.reasoning, d.cache.read, d.cache.write].map((x) => Math.max(0, x))
  if (parts.every((x) => x === 0)) return
  costs.byTaskTokens = nullMap(costs.byTaskTokens)
  costs.byTask = nullMap(costs.byTask)
  if (costs.byTask[bucket] === undefined) costs.byTask[bucket] = 0
  const b = costs.byTaskTokens[bucket]
  const cur2 = b && typeof b === "object" ? b : { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  costs.byTaskTokens[bucket] = {
    input: tokenInt(cur2.input) + parts[0],
    output: tokenInt(cur2.output) + parts[1],
    reasoning: tokenInt(cur2.reasoning) + parts[2],
    cache: {
      read: tokenInt(cur2.cache?.read) + parts[3],
      write: tokenInt(cur2.cache?.write) + parts[4],
    },
  }
}

/** True when the opencode_console MCP server is connected for this location. */
async function isConsoleMcpConnected(ctx: any): Promise<boolean> {
  try {
    if (typeof ctx?.mcp?.list !== "function") return false
    const out = await ctx.mcp.list()
    const servers = Array.isArray(out) ? out : (out?.data ?? [])
    return servers.some((s: any) => /console/i.test(String(s?.name ?? "")) && s?.status?.status === "connected")
  } catch {
    return false
  }
}

/** Provider id of a Model.Ref, unwrapping the `{ location, data }` client envelope. */
function providerOf(value: any): string | undefined {
  const v = value && typeof value === "object" && "data" in value ? value.data : value
  return v?.providerID ?? v?.provider ?? undefined
}

/**
 * True when the run is on managed `opencode/` models — checked against the
 * active session's model, the location default model, and every `team/*`
 * agent's configured model. Any `opencode` provider ⇒ console credits apply.
 */
async function usesOpencodeModel(ctx: any, sessionID?: string): Promise<boolean> {
  // 1. The active session's model.
  try {
    if (sessionID && typeof ctx?.session?.get === "function") {
      const s: any = await ctx.session.get({ sessionID })
      if (providerOf(s?.model ?? s?.data?.model) === "opencode") return true
    }
  } catch {}
  // 2. The location default model.
  try {
    if (typeof ctx?.model?.default === "function") {
      if (providerOf(await ctx.model.default()) === "opencode") return true
    }
  } catch {}
  // 3. Any team/* agent configured with an opencode/ model.
  try {
    if (typeof ctx?.agent?.list === "function") {
      const out: any = await ctx.agent.list()
      const agents = Array.isArray(out) ? out : (out?.data ?? [])
      return agents.some((a: any) => /^team\//.test(String(a?.id ?? a?.name ?? "")) && providerOf(a?.model) === "opencode")
    }
  } catch {}
  return false
}

const RUN_ROOT = ".opencode/teamwork"

// session ids are generated by us; anything else must match this allowlist.
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/

/**
 * A task id is used as a single filesystem path segment (worktree dir, verifier
 * dir, report/conflict file names) and inside git branch names. Only allow a
 * conservative single-segment token. `clean()` is NOT sufficient: it keeps `/`
 * and `..`, which let `../../x` escape the worktrees base (SEC-1).
 */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
function isSafeTaskId(id: string): boolean {
  return TASK_ID.test(id) && id !== "." && id !== ".."
}

/**
 * Lexical containment check: `child` must be a strict descendant of `parent`.
 * Returns an error string when it is not, `undefined` when it is safe.
 * Must be evaluated BEFORE any mkdir / rmSync / git worktree add on `child`.
 */
function containmentError(parent: string, child: string): string | undefined {
  const base = resolve(parent)
  const target = resolve(child)
  const rel = relative(base, target)
  if (!rel || isAbsolute(rel) || rel.startsWith("..")) {
    return "refused: target path escapes the worktrees base"
  }
  // Reject symlink/junction components from the trusted base through an existing target.
  let cursor = target
  while (cursor !== base && cursor !== dirname(cursor)) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) return "refused: worktree path contains a symlink/junction"
    } catch (error: any) {
      if (error?.code !== "ENOENT") return "refused: worktree path cannot be inspected"
    }
    cursor = dirname(cursor)
  }
  try {
    if (lstatSync(base).isSymbolicLink()) return "refused: worktrees base is a symlink/junction"
  } catch (error: any) {
    if (error?.code !== "ENOENT") return "refused: worktrees base cannot be inspected"
  }
  return undefined
}

function resolveWorktreesBase(root: string, configured?: string): { base?: string; error?: string } {
  const raw = configured === undefined || configured.trim() === "" ? join(root, "..", ".teamwork-worktrees") : configured.trim()
  if (configured !== undefined && configured.trim() !== "" && !isAbsolute(raw)) {
    return { error: "refused: TEAMWORK_WORKTREES_DIR must be an absolute path" }
  }
  const base = resolve(raw)
  let project: string
  try { project = realpathSync(root) } catch { return { error: "refused: project root is not resolvable" } }
  const inside = relative(project, base)
  if (!inside || (!inside.startsWith("..") && !isAbsolute(inside))) {
    return { error: "refused: TEAMWORK_WORKTREES_DIR must be outside the project root" }
  }
  const projectInsideBase = relative(base, project)
  if (!projectInsideBase || (!projectInsideBase.startsWith("..") && !isAbsolute(projectInsideBase))) {
    return { error: "refused: TEAMWORK_WORKTREES_DIR cannot be an ancestor of the project root" }
  }
  // Walk every existing component. This rejects symlinked ancestors, not just a symlink at the leaf.
  const parts: string[] = []
  let cursor = base
  while (cursor !== dirname(cursor)) { parts.push(cursor); cursor = dirname(cursor) }
  parts.push(cursor)
  for (const part of parts) {
    try {
      const st = lstatSync(part)
      if (st.isSymbolicLink()) return { error: "refused: TEAMWORK_WORKTREES_DIR contains a symlink/junction component" }
      if (part === base && !st.isDirectory()) return { error: "refused: TEAMWORK_WORKTREES_DIR is not a directory" }
    } catch (error: any) {
      if (error?.code !== "ENOENT") return { error: "refused: TEAMWORK_WORKTREES_DIR cannot be inspected" }
    }
  }
  try {
    let nearest = base
    while (!existsSync(nearest) && nearest !== dirname(nearest)) nearest = dirname(nearest)
    if (existsSync(nearest) && realpathSync(nearest) !== resolve(nearest)) {
      return { error: "refused: TEAMWORK_WORKTREES_DIR resolves through a symlink/junction" }
    }
  } catch { return { error: "refused: TEAMWORK_WORKTREES_DIR is not resolvable" } }
  return { base }
}
const PHASES = new Set(["LOAD_SPEC", "WORKTREE_INIT", "DAG_BUILD", "DISPATCH", "TASK_AUDIT", "TASK_MERGE", "BLOCKED_BY_SECURITY", "SECURITY_AUDIT", "FINAL_MERGE", "MERGE", "PRESENT_PARTIAL", "DONE"])

// Per-agent read-only policy, enforced in code. Keys are agent ids; values are
// the actions that agent may NOT perform. Anything not listed keeps its
// frontmatter permissions.
const READ_ONLY_ACTIONS: Record<string, Set<string>> = {
  // Real OpenCode permission actions only (see the V2 docs): edit covers the
  // write tool too, so "write"/"task" are intentionally not listed.
  "team/verifier": new Set(["edit", "webfetch", "subagent"]),
  "team/falsifier": new Set(["edit", "shell", "subagent"]),
  "team/scout": new Set(["edit", "subagent"]),
  "team/security-auditor": new Set(["edit", "webfetch", "subagent"]),
}

const pad = (n: number) => String(n).padStart(2, "0")

function newSessionId(): string {
  const d = new Date()
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const hex = Math.random().toString(16).slice(2, 6)
  return `${ts}-${hex}`
}

/**
 * Strip control characters (C0, DEL, C1 incl. U+0085) / line separators and cap
 * length. Never inject raw file text. Matches lib/timeline.mjs CONTROL_CHARS.
 * NOT a prototype-safety mechanism: task ids need the TASK_ID allowlist and
 * object-keyed state needs nullMap().
 */
function clean(value: unknown, max = 64): string {
  return String(value ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f-\x9f\u0085\u2028\u2029]/g, " ")
    .slice(0, max)
}

/**
 * Null-prototype copy of an object-keyed map (byTask, byTaskTokens, state.tasks).
 * With no prototype, no inherited member name (constructor, __proto__, ...) can
 * collide with a task/bucket key. Own keys are copied with [[Set]] onto a
 * null-prototype target, so a "__proto__" key becomes an ordinary own property.
 * JSON.stringify serialises the result exactly like a plain object.
 */
function nullMap<T = any>(src?: unknown): Record<string, T> {
  const out: Record<string, T> = Object.create(null)
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const k of Object.keys(src as object)) out[k] = (src as Record<string, T>)[k]
  }
  return out
}

function runsDir(root: string) {
  return join(root, RUN_ROOT)
}

function readPitfalls(run: string, taskId?: string): string[] {
  try {
    const file = join(run, "pitfalls.md")
    refuseSymlink(file)
    if (!existsSync(file)) return []
    const content = readFileSync(file, "utf8")
    const lines = content
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("-"))
      .map((l) => clean(l.replace(/^-\s*/, ""), 200))
    if (!taskId) return lines
    const targetTag = `seen in ${clean(taskId, 64)}`
    return lines.filter((l) => !l.includes("seen in ") || l.includes(targetTag))
  } catch {
    return []
  }
}

/**
 * Validate the run root itself: `.opencode` and `.opencode/teamwork` must not
 * be symlinks, and the resolved base must stay inside the project root. This
 * closes the "commit `.opencode/teamwork` as a symlink" escape that a run-dir
 * check alone misses.
 */
function runsBase(root: string): { base: string } | { error: string } {
  const parent = join(root, ".opencode")
  const base = join(parent, "teamwork")
  for (const p of [parent, base]) {
    try {
      if (existsSync(p) && lstatSync(p).isSymbolicLink()) return { error: "refused: run root is a symlink" }
    } catch {
      return { error: "refused: run root is not readable" }
    }
  }
  if (existsSync(base)) {
    try {
      const rel = relative(realpathSync(root), realpathSync(base))
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { error: "refused: run root escapes the project" }
    } catch {
      return { error: "refused: run root is not resolvable" }
    }
  }
  return { base }
}

/**
 * Refuse to write through a symlinked file (would escape the run dir).
 * lstat the path directly: existsSync() follows links, so a *dangling* symlink
 * would otherwise be missed and the write would follow it.
 */
function refuseSymlink(file: string) {
  const absolute = resolve(file)
  const marker = sep + ".opencode" + sep + "teamwork" + sep
  const markerIndex = absolute.lastIndexOf(marker)
  if (markerIndex >= 0) {
    const afterMarker = absolute.slice(markerIndex + marker.length)
    const runId = afterMarker.split(sep)[0]
    if (!runId || runId === "." || runId === "..") throw new Error("refused: invalid Teamwork run path")
    const runRoot = absolute.slice(0, markerIndex) + marker + runId
    const parentRel = relative(runRoot, dirname(absolute))
    if (isAbsolute(parentRel) || parentRel === ".." || parentRel.startsWith("..")) throw new Error("refused: artifact parent escapes the Teamwork run")
    const dirs = [runRoot]
    let cursor = runRoot
    for (const part of parentRel.split(/[\\/]+/).filter((value) => value && value !== ".")) {
      cursor = join(cursor, part)
      dirs.push(cursor)
    }
    for (const dir of dirs) {
      try {
        const st = lstatSync(dir)
        if (st.isSymbolicLink()) throw new Error("refused: refusing symlinked Teamwork parent " + basename(dir))
        if (!st.isDirectory()) throw new Error("refused: Teamwork parent is not a directory " + basename(dir))
      } catch (error: any) {
        if (error?.code === "ENOENT") break
        throw error
      }
    }
  }
  try {
    if (lstatSync(absolute).isSymbolicLink()) throw new Error("refused: refusing to write through symlink " + basename(absolute))
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error
  }
}

function listRuns(root: string) {
  const b = runsBase(root)
  if ("error" in b) return [] as { name: string; path: string; mtime: number }[]
  const dir = b.base
  if (!existsSync(dir)) return [] as { name: string; path: string; mtime: number }[]
  return readdirSync(dir)
    .map((name) => {
      const path = join(dir, name)
      let mtime = 0
      try {
        mtime = lstatSync(path).mtimeMs
      } catch {}
      return { name, path, mtime }
    })
    .filter((e) => {
      try {
        // lstat: a symlinked dir is NOT a run (would escape the root).
        return lstatSync(e.path).isDirectory()
      } catch {
        return false
      }
    })
    .filter((e) => SESSION_ID.test(e.name)) // only names we could have generated
    .sort((a, b) => b.mtime - a.mtime)
}

/**
 * Resolve a run directory. Validates the run root, the session id (allowlist),
 * and asserts — lexically and via realpath — that the result stays inside the
 * run root. Closes `..` traversal and symlink escapes.
 */
function resolveRun(root: string, sessionId?: string): { run?: string; error?: string } {
  const b = runsBase(root)
  if ("error" in b) return { error: b.error }
  const base = b.base

  if (sessionId) {
    if (!SESSION_ID.test(sessionId)) return { error: `refused: invalid session id "${clean(sessionId, 32)}"` }
    const run = join(base, sessionId)
    const rel = relative(base, run)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { error: "refused: session id escapes the run root" }
    if (existsSync(run)) {
      try {
        if (lstatSync(run).isSymbolicLink()) return { error: "refused: run dir is a symlink" }
        const relReal = relative(realpathSync(base), realpathSync(run))
        if (!relReal || relReal.startsWith("..") || isAbsolute(relReal)) return { error: "refused: run dir escapes the run root" }
      } catch {
        return { error: "refused: run dir is not resolvable" }
      }
    }
    return { run }
  }
  const latest = listRuns(root)[0]?.path
  return latest ? { run: latest } : { error: "no Teamwork run found" }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    refuseSymlink(file)
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, value: unknown) {
  refuseSymlink(file)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + ".tmp"
  refuseSymlink(tmp)
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n")
  renameSync(tmp, file)
}

function touch(file: string, content: string) {
  refuseSymlink(file)
  mkdirSync(dirname(file), { recursive: true })
  if (!existsSync(file)) writeFileSync(file, content)
}

/**
 * Append one lifecycle event to `<run>/events.jsonl` (append-only, one JSON
 * object per line). Fail-open: any error is swallowed so the DAG engine never
 * depends on the event log. Every string field is sanitised with clean() so no
 * value can inject a second physical line.
 */
async function appendEvent(
  run: string,
  ev: {
    event: "run_created" | "task_transition" | "security_audit" | "task_audit" | "task_merged" | "run_final_merged" | "worker_capacity_changed" | "tasks_appended" | "task_recovered"
    sessionId: string
    taskId?: string | null
    taskIds?: string[]
    from?: string | null
    to: string
    round?: number
    agent?: string | null
    model?: string | { providerID?: string; modelID?: string } | null
    parentId?: string | null
    childSessionId?: string | null
    elapsedMs?: number | null
    branch?: string | null
    worktree?: string | null
    phase?: string | null
  },
) {
  try {
    const eventsFile = join(run, "events.jsonl")
    await withFileLock(eventsFile, () => {
      refuseSymlink(eventsFile)
      const opt = (v: unknown, max: number) => (v === null || v === undefined || v === "" ? null : clean(v, max))
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        event: ev.event,
        sessionId: clean(ev.sessionId, 64),
        taskId: opt(ev.taskId, 64),
        taskIds: Array.isArray(ev.taskIds) ? ev.taskIds.map((id) => clean(id, 64)).filter(Boolean) : undefined,
        from: opt(ev.from, 32),
        to: clean(ev.to, 32),
        round: Number(ev.round) || 0,
        agent: opt(ev.agent, 64),
        model: typeof ev.model === "string" ? opt(ev.model, 128) : ev.model && typeof ev.model === "object" ? { providerID: opt(ev.model.providerID, 64), modelID: opt(ev.model.modelID, 128) } : null,
        parentId: opt(ev.parentId, 64),
        childSessionId: opt(ev.childSessionId, 64),
        elapsedMs: Number.isFinite(Number(ev.elapsedMs)) ? Math.max(0, Number(ev.elapsedMs)) : null,
        branch: opt(ev.branch, 120),
        worktree: opt(ev.worktree, 200),
        phase: opt(ev.phase, 32),
      })
      appendFileSync(eventsFile, line + "\n")
    })
  } catch {
    // fail-open: an events.jsonl write failure must never alter tool results
  }
}

// Serialise read-modify-write of a run's cost files within this process, so
// concurrent agents (parallel workers calling teamwork_cost at once) cannot
// clobber each other's attribution. Keyed by the file path; the whole async
// section — including the client read — runs inside the lock.
const fileLocks = new Map<string, Promise<unknown>>()
function withFileLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = fileLocks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  fileLocks.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next as Promise<T>
}

/**
 * Compact, sanitised run summary injected into team agents' system prompt.
 * Only whitelisted/enumerated fields are emitted; no raw file content.
 */
export function describeRun(root: string): string | undefined {
  const { run } = resolveRun(root)
  if (!run) return undefined
  const state = readJson<any>(join(run, "state.json"), undefined)
  if (!state) return undefined
  const tasks = Object.values(state.tasks || {}) as any[]
  const pass = tasks.filter((t) => t?.status === "pass" || t?.status === "verified_pass").length
  const fail = tasks.filter((t) => t?.status === "fail" || t?.status === "verified_fail" || t?.status === "blocked").length
  const allPitfalls = readPitfalls(run)
  const pitfalls = allPitfalls.length
  const recentPitfalls = allPitfalls.slice(-2).map((p) => clean(p, 70))
  const pitfallSuffix = recentPitfalls.length ? ` (recent: ${recentPitfalls.join("; ")})` : ""
  const id = basename(run)
  if (!SESSION_ID.test(id)) return undefined // never inject a non-conforming dir name
  const phase = PHASES.has(state.phase) ? state.phase : "UNKNOWN"
  const costs = readJson<any>(join(run, "costs.json"), undefined)
  let costLine = "Cost: unknown."
  if (costs && typeof costs.spentUsd === "number") {
    const spent = Number(costs.spentUsd) || 0
    if (typeof costs.budgetUsd === "number") {
      const budget = costs.budgetUsd
      const pct = budget > 0 ? Math.floor((spent / budget) * 100) : 0
      costLine = `Cost: $${spent} of $${budget} (${pct}%)${pct >= 80 ? " - near explicit budget" : ""}.`
    } else {
      costLine = `Cost: $${spent} (no budget cap configured).`
    }
  }

  return [
    `[teamwork] active run ${id} — phase ${phase}.`,
    `Tasks: ${pass}/${tasks.length} pass, ${fail} fail. Open pitfalls: ${pitfalls}${pitfallSuffix}.`,
    costLine,
    `State: ${join(runsDir(root), id, "state.json")} (read it before dispatching).`,
  ].join("\n")
}

export async function registerTeamworkTools(ctx: any, root: string) {
  if (!ctx?.tool?.transform) return
  const gitText = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  const externalGitStatus = (cwd: string, runId: string) => {
    const raw = gitText(cwd, ["status", "--porcelain", "--untracked-files=all"])
    const runPrefix = ".opencode/teamwork/" + runId + "/"
    return raw.split(/\r?\n/).filter(Boolean).filter((line) => {
      let filePath = line.slice(3).trim()
      if (filePath.startsWith("\"") && filePath.endsWith("\"")) filePath = filePath.slice(1, -1)
      filePath = filePath.replace(/\\/g, "/")
      return filePath !== ".opencode/teamwork/" + runId && !filePath.startsWith(runPrefix)
    }).join("\n")
  }
  const fileSha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
  const gitIsAncestor = (cwd: string, ancestor: string, descendant: string) => {
    try { execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" }); return true } catch { return false }
  }
  const taskMergeReceiptValid = (run: string, state: any, taskId: string, branch: string, commitSha: string) => {
    const receipt = state?.taskMergeReceipts?.[taskId]
    const audit = state?.taskAuditReceipts?.[taskId]
    const sentinelBranch = "teamwork/base-" + basename(run)
    if (!receipt || receipt.status !== "MERGED" || receipt.branch !== branch || receipt.commitSha !== commitSha || receipt.sentinelBranch !== sentinelBranch || !audit || receipt.auditSha256 !== audit.sha256) return false
    try {
      const sentinelHead = gitText(root, ["rev-parse", "--verify", sentinelBranch + "^{commit}"])
      const acceptedCommit = receipt.resolutionCommitSha || commitSha
      return gitIsAncestor(root, acceptedCommit, sentinelHead)
    } catch { return false }
  }
  const auditReceiptValid = (run: string, state: any, scope: "task" | "run", taskId: string | undefined, branch: string, commitSha: string) => {
    const receipt = scope === "task" ? state?.taskAuditReceipts?.[taskId || ""] : state?.runAuditReceipt
    if (!receipt || receipt.scope !== scope || receipt.status !== "PASS" || receipt.branch !== branch || receipt.commitSha !== commitSha || receipt.checkedBy !== "team/security-auditor") return false
    if (typeof receipt.path !== "string" || typeof receipt.sha256 !== "string") return false
    const reportPath = join(run, receipt.path)
    try {
      refuseSymlink(reportPath)
      if (!existsSync(reportPath) || fileSha256(reportPath) !== receipt.sha256) return false
      const report = readJson<any>(reportPath, undefined)
      return !!report && report.scope === scope && (report.taskId ?? null) === (taskId ?? null) && report.branch === branch && report.commitSha === commitSha && report.status === "PASS" && report.checkedBy?.agent === "team/security-auditor"
    } catch { return false }
  }
  await ctx.tool.transform((editor: any) => {
    editor.namespace({
      name: "teamwork",
      description: "Deterministic Teamwork run state: plan, status, resume, cost, pitfalls.",
    })

    editor.add({
      name: "plan",
      description:
        "Create a Teamwork run directory and write plan.dag.json + state.json + costs.json. Returns the run path and the (validated) session id. Call this once before dispatching workers.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Reuse an existing session id; omit to create one." },
          topology: { type: "string", description: "small-focused | iterative-coding | distributed-coding | proof | massive-proof | document-review" },
          budgetUsd: { type: "number", description: "Optional explicit run budget in USD. Omit when no numeric budget was authorized; no default cap is applied." },
          budgetSource: { type: "string", description: "Where an explicit budget came from: credits | manual | explicit-policy | unspecified." },
          maxConcurrentWorkers: { type: "number", description: "Worker pool cap, 1-8; defaults to 5. Raising above 5 requires explicit user authorization and live session readback; never exceed the active project/user cap." },
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                dependsOn: { type: "array", items: { type: "string" } },
                requirements: { type: "array", items: { type: "string" } },
                agent: { type: "string" },
                maxRounds: { type: "number" },
                branch: { type: "string", description: "Reuse an existing branch; do not create a new branch." },
                worktree: { type: "string", description: "Reuse an existing absolute worktree path; do not create a new worktree." },
              },
              required: ["id"],
              additionalProperties: true,
            },
          },
        },
        required: ["topology", "tasks"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const sessionId = input.sessionId || newSessionId()
        const resolved = resolveRun(root, sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        // SEC-1: task ids become keys of state/costs maps and path/branch segments.
        // Refuse the whole plan (before anything is written) on any unsafe id.
        const planTasks = Array.isArray(input.tasks) ? input.tasks : []
        if (planTasks.length === 0) return { content: "refused: a Teamwork plan must contain at least one task" }
        for (const t of planTasks) {
          const ids = [t?.id, ...(Array.isArray(t?.dependsOn) ? t.dependsOn : [])]
          const i = ids.findIndex((id: unknown) => typeof id !== "string" || !isSafeTaskId(id))
          if (i !== -1) {
            return { content: `refused: invalid task id "${clean(ids[i], 32)}" (must be a single segment matching ${TASK_ID})` }
          }
        }
        const taskIds = planTasks.map((t: any) => t.id as string)
        const taskIdSet = new Set(taskIds)
        if (taskIdSet.size !== taskIds.length) return { content: "refused: duplicate task id in DAG" }
        const depsByTask = new Map<string, string[]>()
        for (const t of planTasks) {
          const deps = Array.isArray(t?.dependsOn) ? t.dependsOn as string[] : []
          if (new Set(deps).size !== deps.length) return { content: `refused: duplicate dependency for task "${t.id}"` }
          if (deps.includes(t.id)) return { content: `refused: task "${t.id}" cannot depend on itself` }
          const missing = deps.find((dep) => !taskIdSet.has(dep))
          if (missing) return { content: `refused: task "${t.id}" depends on unknown task "${missing}"` }
          depsByTask.set(t.id, deps)
        }
        const visiting = new Set<string>()
        const visited = new Set<string>()
        const hasCycle = (id: string): boolean => {
          if (visiting.has(id)) return true
          if (visited.has(id)) return false
          visiting.add(id)
          for (const dep of depsByTask.get(id) || []) if (hasCycle(dep)) return true
          visiting.delete(id)
          visited.add(id)
          return false
        }
        if (taskIds.some((id) => hasCycle(id))) return { content: "refused: dependency cycle detected in DAG" }
        const maxConcurrentWorkers = input.maxConcurrentWorkers === undefined ? 5 : Number(input.maxConcurrentWorkers)
        if (!Number.isInteger(maxConcurrentWorkers) || maxConcurrentWorkers < 1 || maxConcurrentWorkers > 8) return { content: "refused: maxConcurrentWorkers must be an integer from 1 to 8" }
        let originalGitState: any = { originalBranch: null, originalHead: null, originalClean: false, originalStatusHash: null }
        try {
          const originalBranch = gitText(root, ["branch", "--show-current"])
          const originalHead = gitText(root, ["rev-parse", "HEAD"])
          const originalStatus = gitText(root, ["status", "--porcelain", "--untracked-files=all"])
          originalGitState = {
            originalBranch: originalBranch || null,
            originalHead: originalHead || null,
            originalClean: !!originalBranch && !!originalHead && originalStatus.length === 0,
            originalStatusHash: createHash("sha256").update(originalStatus).digest("hex"),
          }
        } catch {}
        mkdirSync(run, { recursive: true })
        const tasks = (input.tasks || []).map((t: any) => ({
          id: clean(t.id, 64),
          dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map((d: any) => clean(d, 64)) : [],
          requirements: Array.isArray(t.requirements) ? t.requirements.map((r: any) => clean(r, 120)) : [],
          agent: clean(t.agent || "team/worker", 64),
          status: "pending",
          round: 0,
          maxRounds: Number.isFinite(t.maxRounds) ? t.maxRounds : 4,
          ...(typeof t.branch === "string" && t.branch.trim() ? { branch: clean(t.branch, 120) } : {}),
          ...(typeof t.worktree === "string" && t.worktree.trim() ? { worktree: clean(t.worktree, 400) } : {}),
        }))
        for (const task of tasks) {
          if (task.worktree && (!isAbsolute(task.worktree) || !existsSync(task.worktree))) return { content: "refused: task " + task.id + " worktree must be an existing absolute path" }
          if (task.branch && !task.worktree) return { content: "refused: task " + task.id + " branch override requires an existing worktree" }
          if (task.branch && task.worktree) {
            try {
              const actualBranch = execFileSync("git", ["branch", "--show-current"], { cwd: task.worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
              if (actualBranch !== task.branch) return { content: "refused: task " + task.id + " branch/worktree mismatch (expected " + task.branch + ", found " + actualBranch + ")" }
            } catch { return { content: "refused: task " + task.id + " worktree is not a readable Git worktree" } }
          }
        }
        const planFile = join(run, "plan.dag.json")
        const stateFile = join(run, "state.json")
        writeJson(planFile, {
          sessionId,
          topology: clean(input.topology, 64),
          maxConcurrentWorkers,
          originalGitState,
          tasks,
        })
        if (!existsSync(stateFile)) {
          writeJson(stateFile, {
            version: 1,
            mergeGateVersion: 1,
            sessionId,
            phase: "DISPATCH",
            originalBranch: originalGitState.originalBranch,
            originalHead: originalGitState.originalHead,
            originalClean: originalGitState.originalClean,
            originalStatusHash: originalGitState.originalStatusHash,
            tasks: nullMap(Object.fromEntries(tasks.map((t: any) => [t.id, { status: "pending", round: 0 }]))),
            updatedAt: new Date().toISOString(),
          })
        }
        const hasExplicitBudget = typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd)
        if (hasExplicitBudget && input.budgetUsd < 0) return { content: "refused: budgetUsd must be non-negative" }
        let budget = hasExplicitBudget ? input.budgetUsd : null
        const costsFile = join(run, "costs.json")
        const callSession = typeof context?.sessionID === "string" ? context.sessionID : undefined
        await withFileLock(costsFile, async () => {
          const existing = readJson<any>(costsFile, undefined)
          if (!existing) {
            writeJson(costsFile, {
              sessionId,
              rootSessionIds: callSession ? [callSession] : [],
              budgetUsd: budget,
              budgetSource: input.budgetSource ? clean(input.budgetSource, 32) : hasExplicitBudget ? "manual" : "unspecified",
              spentUsd: 0,
              byTask: nullMap(),
              byTaskTokens: nullMap(),
              updatedAt: new Date().toISOString(),
            })
          } else {
            existing.byTaskTokens = nullMap(existing.byTaskTokens)
            existing.byTask = nullMap(existing.byTask)
            if (callSession) {
              const currentRoots = Array.isArray(existing.rootSessionIds) ? existing.rootSessionIds : []
              if (!currentRoots.includes(callSession)) existing.rootSessionIds = [...currentRoots, callSession]
            }
            if (hasExplicitBudget) {
              existing.budgetUsd = budget
              if (!input.budgetSource) existing.budgetSource = "manual"
            } else if (existing.budgetSource === "default") {
              existing.budgetUsd = null
              existing.budgetSource = "unspecified"
            }
            if (!hasExplicitBudget && typeof existing.budgetUsd === "number") budget = existing.budgetUsd
            if (input.budgetSource) existing.budgetSource = clean(input.budgetSource, 32)
            existing.updatedAt = new Date().toISOString()
            writeJson(costsFile, existing)
          }
          const now = new Date().toISOString()
          const snaps = readSnapshots(join(run, "snapshots.json")) ?? { sessionId, rootSessionIds: [], bySession: {} }
          snaps.sessionId = sessionId
          if (!snaps.rootSessionIds) snaps.rootSessionIds = []
          if (callSession && !snaps.rootSessionIds.includes(callSession)) snaps.rootSessionIds.push(callSession)
          const usage = await readSessionUsage(ctx, callSession)
          if (callSession && usage && !snaps.bySession[callSession]) {
            snaps.bySession[callSession] = { lastCost: usage.cost, lastTokens: usage.tokens, timestamp: now }
          }
          writeSnapshots(join(run, "snapshots.json"), snaps)
        })
        touch(join(run, "pitfalls.md"), "# Pitfalls\n\n_answer-agnostic failure modes; one per line_\n")
        await appendEvent(run, { event: "run_created", sessionId, taskId: null, from: null, to: "pending", round: 0, phase: "DAG_BUILD" })
        let creditWarning = ""
        if (input.budgetSource !== "credits" && (await isConsoleMcpConnected(ctx)) && (await usesOpencodeModel(ctx, context?.sessionID))) {
          creditWarning = "\n⚠ opencode/ models + opencode_console connected — run teamwork_budget and derive budgetUsd from credits before dispatching."
        }
        const budgetLine = budget === null
          ? "Budget cap: not configured"
          : `Budget: $${budget} (source: ${input.budgetSource ? clean(input.budgetSource, 32) : "manual"})`
        return {
          content: `Planned ${tasks.length} task(s).\nSESSION_ID: ${sessionId}\nRun dir: ${run}\n${budgetLine}\nplan.dag.json + state.json + costs.json written.${creditWarning}`,
        }
      },
    })

    editor.add({
      name: "status",
      description: "Read the active (or given) Teamwork run and summarize per-task progress.",
      input: { type: "object", properties: { sessionId: { type: "string" } }, additionalProperties: false },
      execute: async (input: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const state = readJson<any>(join(run, "state.json"), {})
        const tasks = state.tasks || {}
        const lines = Object.entries(tasks).map(([id, t]: any) => `  ${clean(id, 64)}: ${clean(t?.status, 24)} (round ${Number(t?.round) || 0})`)
        const pass = Object.values(tasks).filter((t: any) => t?.status === "pass" || t?.status === "verified_pass").length
        return { content: `Run ${basename(run)} — phase ${PHASES.has(state.phase) ? state.phase : "UNKNOWN"}\n${pass}/${lines.length} verified pass\n${lines.join("\n")}` }
      },
    })

    editor.add({
      name: "resume",
      description: "Return the tasks that still need work (pending/running/fail) so a restarted Sentinel can continue where it stopped.",
      input: { type: "object", properties: { sessionId: { type: "string" } }, additionalProperties: false },
      execute: async (input: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const state = readJson<any>(join(run, "state.json"), {})
        const taskEntries = Object.entries(state.tasks || {})
        const allPassed = taskEntries.length > 0 && taskEntries.every(([, t]: any) => t?.status === "pass" || t?.status === "verified_pass")
        const phase = PHASES.has(state.phase) ? state.phase : "UNKNOWN"
        if (allPassed && state.finalMergeReceipt?.status === "MERGED") return { content: `Run ${basename(run)} is complete (all tasks verified and final merge receipt accepted).` }
        if (allPassed) return { content: `Run ${basename(run)}: all ${taskEntries.length} tasks passed verification. Continue at phase ${phase}; task audits, ordered task merges, run audit, and final merge remain required.` }
        const open = taskEntries.filter(([, t]: any) => t?.status !== "pass" && t?.status !== "verified_pass")
        return {
          content: `Resume ${basename(run)} at phase ${phase}. Open tasks:\n` + open.map(([id, t]: any) => `  ${clean(id, 64)}: ${clean(t?.status, 24)} round ${Number(t?.round) || 0}`).join("\n"),
        }
      },
    })

    editor.add({
      name: "recover",
      description: "Sentinel-only crash recovery. Reattach a uniquely identified completed child session when attribution was lost, or requeue an orphan only after OpenCode session readback confirms no matching live session; preserve attribution and append a recovery event.",
      input: { type: "object", properties: { sessionId: { type: "string" }, taskId: { type: "string" }, reason: { type: "string" } }, required: ["taskId", "reason"], additionalProperties: false },
      execute: async (input: any, context: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const callSession = typeof context?.sessionID === "string" ? context.sessionID : undefined
        const callerAgent = await deriveCallerAgent(ctx, run, callSession)
        if (callerAgent !== "team/sentinel") return { content: "Error: only the authenticated Sentinel may recover an orphaned task." }
        if (typeof input?.taskId !== "string" || !isSafeTaskId(input.taskId)) return { content: "Error: invalid taskId." }
        const reason = clean(input.reason, 500).trim()
        if (!reason) return { content: "Error: recovery reason is required." }
        const stateFile = join(run, "state.json")
        const planFile = join(run, "plan.dag.json")
        return await withFileLock(stateFile, async () => {
          const state = readJson<any>(stateFile, undefined)
          const plan = readJson<any>(planFile, undefined)
          if (!state || !Array.isArray(plan?.tasks)) return { content: "Error: missing valid plan/state." }
          state.tasks = nullMap(state.tasks)
          state.sessionAttribution = nullMap(state.sessionAttribution)
          const def = plan.tasks.find((t: any) => t?.id === input.taskId)
          if (!def) return { content: "Error: task " + input.taskId + " is not in this run." }
          const current = state.tasks[input.taskId] || { status: "pending", round: 0 }
          const currentStatus = String(current.status || "pending")
          const priorRecovery = current.recovery || {}
          if (currentStatus === "worker_active" && priorRecovery.reattachedAt && priorRecovery.reattachedSessionId && priorRecovery.reattachedSessionId === current.workerSessionId) {
            return { content: "Recovery replay accepted: completed worker session " + current.workerSessionId + " is already reattached.", taskId: input.taskId, oldSessionId: current.workerSessionId, status: currentStatus, round: Number(current.round) || 0, idempotent: true }
          }
          if (["pending", "verified_fail", "worker_done"].includes(currentStatus) && priorRecovery.recoveredAt) {
            return { content: "Recovery replay accepted: task " + input.taskId + " is already in recovered state " + currentStatus + ".", taskId: input.taskId, oldSessionId: priorRecovery.oldSessionId ?? null, status: currentStatus, round: Number(current.round) || 0, idempotent: true }
          }
          const isPriorReattachRecovery = currentStatus === "verified_fail"
            && current.recovery?.oldSessionId == null
            && Array.isArray(current.recovery?.relatedSessionIds)
            && current.recovery.relatedSessionIds.length === 1
            && String(current.recovery?.reason || "").includes("worker_done task_update was rejected")
          if (!["worker_active", "verifier_active"].includes(currentStatus) && !isPriorReattachRecovery) return { content: "Error: task " + input.taskId + " is " + currentStatus + "; only active tasks can be recovered." }
          const oldSessionId = currentStatus === "worker_active" || isPriorReattachRecovery ? current.workerSessionId : current.verifierSessionId
          const expectedAgent = currentStatus === "worker_active" || isPriorReattachRecovery ? (def.agent || "team/worker") : "team/verifier"
          const costs = readJson<any>(join(run, "costs.json"), {})
          const snapshots = readSnapshots(join(run, "snapshots.json"))
          const rootIds = Array.isArray(costs?.rootSessionIds) ? costs.rootSessionIds : Array.isArray(snapshots?.rootSessionIds) ? snapshots.rootSessionIds : []
          if (!rootIds.length) return { content: "Error: no authoritative run root session IDs; refusing recovery." }
          const tree = await readSessionTreeUsage(ctx, rootIds, callSession)
          if (!tree || !["opencode database (node:sqlite)", "opencode database (sqlite3 CLI)", "opencode service API"].includes(tree.source)) return { content: "Error: authoritative OpenCode session-tree readback is unavailable; refusing recovery." }
          const attributedIds = Object.entries(state.sessionAttribution).filter(([, value]: any) => value?.taskId === input.taskId && value?.role === (currentStatus === "worker_active" ? "worker" : "verifier")).map(([id]) => id)
          const matchingSessions = tree.sessions.filter((item: any) => item.agent === expectedAgent && (String(item.title || "").toLowerCase().includes(String(input.taskId).toLowerCase()) || attributedIds.includes(item.id)))
          const relatedSessionIds = matchingSessions.map((item: any) => item.id)
          const liveMatches = matchingSessions.filter((item: any) => isLiveSessionInfo(item))
          if (liveMatches.length) return { content: "Error: live " + expectedAgent + " session(s) still match task " + input.taskId + ": " + liveMatches.map((item: any) => item.id).join(", ") + ". Refusing recovery." }
          const reattachCandidateId = isPriorReattachRecovery
            ? String(current.recovery.relatedSessionIds[0] || "")
            : (currentStatus === "worker_active"
              ? (typeof oldSessionId === "string" && oldSessionId ? oldSessionId : relatedSessionIds.length === 1 ? relatedSessionIds[0] : "")
              : "")
          const reattachCandidate = reattachCandidateId
            ? tree.sessions.find((item: any) => item.id === reattachCandidateId && item.agent === expectedAgent)
            : undefined
          const reattachOutcome = String(reattachCandidate?.idle_outcome ?? reattachCandidate?.idleOutcome ?? reattachCandidate?.outcome ?? "")
          if (reattachCandidate && reattachOutcome === "succeeded" && !isLiveSessionInfo(reattachCandidate) && (currentStatus === "worker_active" || isPriorReattachRecovery)) {
            const priorAttribution = state.sessionAttribution[reattachCandidateId]
            if (priorAttribution?.taskId && priorAttribution.taskId !== input.taskId) return { content: "Error: completed child session " + reattachCandidateId + " is already attributed to another task; refusing reattachment." }
            if (priorAttribution?.role && priorAttribution.role !== "worker") return { content: "Error: completed child session " + reattachCandidateId + " has a non-worker attribution; refusing reattachment." }
            const reattachNow = new Date().toISOString()
            const originalRound = isPriorReattachRecovery
              ? (Number(current.recovery?.originalRound) || Math.max(1, (Number(current.round) || 1) + 1))
              : Math.max(1, Number(current.round) || 1)
            state.sessionAttribution[reattachCandidateId] = {
              ...(priorAttribution || {}),
              taskId: input.taskId,
              round: originalRound,
              role: "worker",
              agent: expectedAgent,
              model: reattachCandidate.model ?? priorAttribution?.model ?? null,
              parentId: reattachCandidate.parentID ?? reattachCandidate.parent_id ?? priorAttribution?.parentId ?? null,
              startedAt: null,
              status: "worker_active",
              reattachedAt: reattachNow,
              originalCreatedAt: reattachCandidate.time_created ?? reattachCandidate.timeCreated ?? null,
              originalIdleAt: reattachCandidate.time_idle ?? reattachCandidate.timeIdle ?? null,
            }
            state.tasks[input.taskId] = {
              ...current,
              status: "worker_active",
              round: originalRound,
              workerSessionId: reattachCandidateId,
              workerAgent: expectedAgent,
              workerStartedAt: null,
              verifierSessionId: null,
              verifierAgent: null,
              verifierStartedAt: null,
              executionReceipt: null,
              executionReceiptKey: null,
              verification: null,
              verificationReceipt: null,
              verificationReceiptKey: null,
              recovery: { ...(current.recovery || {}), reattachedSessionId: reattachCandidateId, reattachedAt: reattachNow, originalRound, reason },
              updatedAt: reattachNow,
            }
            state.updatedAt = reattachNow
            writeJson(stateFile, state)
            await appendEvent(run, { event: "task_recovered", sessionId: basename(run), taskId: input.taskId, from: currentStatus, to: "worker_active", round: originalRound, agent: callerAgent, childSessionId: reattachCandidateId, phase: state.phase ?? null, recoveryMode: "reattach_completed_worker" })
            return { content: "Reattached completed worker session " + reattachCandidateId + " to task " + input.taskId + " at round " + originalRound + ". It may now submit its execution receipt.", taskId: input.taskId, oldSessionId: reattachCandidateId, status: "worker_active", round: originalRound }
          }
          let oldInfo: any
          if (typeof oldSessionId === "string" && oldSessionId) {
            try { oldInfo = await withTimeout(Promise.resolve(ctx.session.get({ sessionID: oldSessionId })), 2000) }
            catch { return { content: "Error: could not read back child session " + oldSessionId + "; refusing recovery until liveness is known." } }
            if (isLiveSessionInfo(oldInfo)) return { content: "Error: child session " + oldSessionId + " is still live; task " + input.taskId + " will not be reclaimed." }
          }
          const now = new Date().toISOString()
          if (typeof oldSessionId === "string" && oldSessionId) {
            const oldAttribution = state.sessionAttribution[oldSessionId] || { taskId: input.taskId, round: Number(current.round) || 1, role: currentStatus === "worker_active" ? "worker" : "verifier", agent: oldInfo?.agent ?? null }
            state.sessionAttribution[oldSessionId] = { ...oldAttribution, status: "orphaned", recoveredAt: now, recoveryReason: reason }
          }
          let nextStatus: string
          let nextRound = Number(current.round) || 1
          let nextTask: any
          if (currentStatus === "worker_active") {
            nextStatus = nextRound > 1 ? "verified_fail" : "pending"
            nextRound = nextRound > 1 ? nextRound - 1 : 0
            nextTask = { ...current, status: nextStatus, round: nextRound, workerSessionId: null, workerAgent: null, workerStartedAt: null, feedback: current.feedback || reason, recovery: { oldSessionId: oldSessionId ?? null, relatedSessionIds, sessionTreeSource: tree.source, recoveredAt: now, reason }, updatedAt: now }
          } else if (current.executionReceipt) {
            nextStatus = "worker_done"
            nextTask = { ...current, status: nextStatus, verifierSessionId: null, verifierAgent: null, verifierStartedAt: null, recovery: { oldSessionId, recoveredAt: now, reason }, updatedAt: now }
          } else {
            nextStatus = "pending"
            nextRound = 0
            nextTask = { ...current, status: nextStatus, round: nextRound, workerSessionId: null, workerAgent: null, workerStartedAt: null, verifierSessionId: null, verifierAgent: null, verifierStartedAt: null, recovery: { oldSessionId, recoveredAt: now, reason }, updatedAt: now }
          }
          state.tasks[input.taskId] = nextTask
          state.updatedAt = now
          writeJson(stateFile, state)
          await appendEvent(run, { event: "task_recovered", sessionId: basename(run), taskId: input.taskId, from: currentStatus, to: nextStatus, round: nextRound, agent: callerAgent, childSessionId: oldSessionId, phase: state.phase ?? null })
          return { content: "Recovered orphaned " + currentStatus + " task " + input.taskId + ": " + oldSessionId + " is not live. Next state: " + nextStatus + ", round " + nextRound + ".", taskId: input.taskId, oldSessionId, status: nextStatus, round: nextRound }
        })
      },
    })

    editor.add({
      name: "cost",
      description:
        "Read the run budget and report real spend across the full session tree (Sentinel + all workers/verifiers). Uses OpenCode's native cost and token tracking; falls back to manual addUsd when client/db is unavailable. Warns at 80%.",
      input: { type: "object", properties: { sessionId: { type: "string" }, addUsd: { type: "number" }, taskId: { type: "string" } }, additionalProperties: false },
      execute: async (input: any, context: any) => {
        // SEC-1: the taskId becomes a costs.byTask key. Refuse unsafe ids (e.g.
        // "__proto__", "a/b") before any read or write.
        if (input?.taskId && (typeof input.taskId !== "string" || !isSafeTaskId(input.taskId))) {
          return { content: `refused: invalid task id "${clean(input.taskId, 32)}" (must be a single segment matching ${TASK_ID})` }
        }
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const file = join(run, "costs.json")
        const snapshotsFile = join(run, "snapshots.json")

        const callSession = typeof context?.sessionID === "string" ? context.sessionID : undefined

        // Serialise the whole read-modify-write (including the client read) so
        // parallel workers cannot lose each other's attribution.
        return await withFileLock(file, async () => {
          const costs = readJson<any>(file, undefined)
          if (!costs || typeof costs !== "object") {
            return { content: `No costs.json for run ${basename(run)} — call teamwork_plan first.` }
          }
          // Null-prototype maps (SEC-1): no bucket name can collide with an inherited member.
          costs.byTask = nullMap(costs.byTask)
          // Additive key: tolerate its absence in costs.json written before it existed.
          costs.byTaskTokens = nullMap(costs.byTaskTokens)
          costs.byAgent = nullMap(costs.byAgent)
          costs.manualBySession = nullMap(costs.manualBySession)
          const budget = typeof costs.budgetUsd === "number" && Number.isFinite(costs.budgetUsd) ? costs.budgetUsd : null
          const budgetLabel = budget === null ? "Budget cap: not configured" : "Budget: $" + budget
          const state = readJson<any>(join(run, "state.json"), undefined)
          const sessionToTask = new Map<string, string>()
          for (const [sessionID, attribution] of Object.entries(state?.sessionAttribution ?? {})) {
            if ((attribution as any)?.taskId) sessionToTask.set(sessionID, String((attribution as any).taskId))
          }
          for (const [taskId, taskState] of Object.entries(state?.tasks ?? {})) {
            if ((taskState as any)?.workerSessionId && !sessionToTask.has(String((taskState as any).workerSessionId))) sessionToTask.set(String((taskState as any).workerSessionId), taskId)
            if ((taskState as any)?.verifierSessionId && !sessionToTask.has(String((taskState as any).verifierSessionId))) sessionToTask.set(String((taskState as any).verifierSessionId), taskId)
          }
          const callerTask = callSession ? sessionToTask.get(callSession) : undefined
          if (input.taskId && callerTask && callerTask !== input.taskId) return { content: `Error: session ${callSession} belongs to task ${callerTask}, not ${input.taskId}.` }

          let snaps = readSnapshots(snapshotsFile) ?? { sessionId: basename(run), rootSessionIds: [], bySession: {} }
          if (costs.pendingSnapshot !== undefined) {
            const pending = costs.pendingSnapshot
            if (!pending || pending.sessionId !== basename(run) || !Array.isArray(pending.rootSessionIds) || !pending.bySession || typeof pending.bySession !== "object") return { content: "Error: invalid pending cost snapshot transaction; refusing to alter the ledger." }
            writeSnapshots(snapshotsFile, pending)
            snaps = pending
            delete costs.pendingSnapshot
            writeJson(file, costs)
          }
          snaps.sessionId = basename(run)
          if (!snaps.rootSessionIds) snaps.rootSessionIds = []
          if (callSession && !snaps.rootSessionIds.includes(callSession)) {
            snaps.rootSessionIds.push(callSession)
          }
          if (Array.isArray(costs.rootSessionIds)) {
            for (const r of costs.rootSessionIds) {
              if (typeof r === "string" && !snaps.rootSessionIds.includes(r)) {
                snaps.rootSessionIds.push(r)
              }
            }
          }

          const addToBucket = (bucketName: string, amount: number) => {
            if (amount <= 0) return
            costs.byTask[bucketName] = Math.round(((costs.byTask[bucketName] || 0) + amount) * 1e4) / 1e4
          }
          const removeManualForSession = (id: string) => {
            const manual = costs.manualBySession[id]
            if (!manual) return
            const remaining = Math.round(((Number(costs.byTask[manual.bucket]) || 0) - (Number(manual.amountUsd) || 0)) * 1e4) / 1e4
            if (remaining > 0) costs.byTask[manual.bucket] = remaining
            else delete costs.byTask[manual.bucket]
            delete costs.manualBySession[id]
          }
          const persistCostAndSnapshots = () => {
            costs.pendingSnapshot = JSON.parse(JSON.stringify(snaps))
            writeJson(file, costs)
            writeSnapshots(snapshotsFile, snaps)
            delete costs.pendingSnapshot
            writeJson(file, costs)
          }
          const recordManual = (amount: number) => {
            const key = callSession || "_manual"
            const bucket = callerTask || (input.taskId ? clean(input.taskId, 64) : callSession && snaps.rootSessionIds.includes(callSession) ? "_sentinel" : "_unattributed")
            const entry = costs.manualBySession[key] || { amountUsd: 0, bucket }
            entry.amountUsd = Math.round(((Number(entry.amountUsd) || 0) + amount) * 1e4) / 1e4
            entry.bucket = bucket
            costs.manualBySession[key] = entry
            addToBucket(bucket, amount)
            costs.spentUsd = Math.round(Object.values(costs.byTask).reduce((a: number, b: any) => a + (Number(b) || 0), 0) * 1e4) / 1e4
            costs.updatedAt = new Date().toISOString()
            writeJson(file, costs)
          }

          const treeResult = await readSessionTreeUsage(ctx, snaps.rootSessionIds, callSession)
          let source: string

          if (treeResult && treeResult.sessions.length > 0) {
            const now = new Date().toISOString()
            const totalTokens: TokenUsage = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

            for (const s of treeResult.sessions) {
              const prev = snaps.bySession[s.id]
              const delta = prev
                ? Math.round((s.cost - prev.lastCost) * 1e4) / 1e4
                : Math.round(s.cost * 1e4) / 1e4

              let sessionInfo: any
              try { sessionInfo = await ctx.session.get({ sessionID: s.id }) } catch {}
              const mappedTask = sessionToTask.get(s.id)
              const isRoot = snaps.rootSessionIds.includes(s.id)
              const bucket = mappedTask || (isRoot ? "_sentinel" : "_unattributed")
              removeManualForSession(s.id)
              snaps.bySession[s.id] = {
                lastCost: s.cost,
                lastTokens: s.tokens,
                agent: s.agent ?? sessionInfo?.agent,
                model: sessionInfo?.model ?? null,
                parentId: s.parentId ?? sessionInfo?.parentID ?? null,
                taskId: mappedTask ?? null,
                timestamp: now,
              }
              if (delta > 0) {
                addToBucket(bucket, delta)
                const agentBucket = clean(s.agent ?? sessionInfo?.agent ?? "unknown", 64)
                costs.byAgent[agentBucket] = Math.round(((costs.byAgent[agentBucket] || 0) + delta) * 1e4) / 1e4
              }
              accumulateTokenDelta(costs, bucket, s.tokens, prev)

              totalTokens.input += s.tokens.input
              totalTokens.output += s.tokens.output
              totalTokens.reasoning += s.tokens.reasoning
              totalTokens.cache.read += s.tokens.cache.read
              totalTokens.cache.write += s.tokens.cache.write
            }

            costs.spentUsd =
              Math.round(Object.values(costs.byTask).reduce((a: number, b: any) => a + (Number(b) || 0), 0) * 1e4) / 1e4
            costs.tokens = totalTokens
            costs.rootSessionIds = snaps.rootSessionIds
            costs.updatedAt = now
            persistCostAndSnapshots()
            source = `opencode session tree (${treeResult.sessions.length} sessions, via ${treeResult.source})`
          } else if (callSession) {
            const usage = await readSessionUsage(ctx, callSession)
            if (usage) {
              const now = new Date().toISOString()
              const prev = snaps.bySession[callSession]
              const delta = prev
                ? Math.round((usage.cost - prev.lastCost) * 1e4) / 1e4
                : Math.round(usage.cost * 1e4) / 1e4
              removeManualForSession(callSession)
              snaps.bySession[callSession] = { lastCost: usage.cost, lastTokens: usage.tokens, timestamp: now }
              const bucket = sessionToTask.get(callSession) || (snaps.rootSessionIds.includes(callSession) ? "_sentinel" : "_unattributed")
              if (delta > 0) addToBucket(bucket, delta)
              accumulateTokenDelta(costs, bucket, usage.tokens, prev)
              costs.spentUsd =
                Math.round(Object.values(costs.byTask).reduce((a: number, b: any) => a + (Number(b) || 0), 0) * 1e4) / 1e4
              costs.updatedAt = now
              persistCostAndSnapshots()
              source = `opencode session ${callSession}`
            } else if (typeof input?.addUsd === "number" && Number.isFinite(input.addUsd)) {
              if (input.addUsd < 0) return { content: "Error: addUsd must be non-negative" }
              recordManual(input.addUsd)
              source = "manual (client unavailable)"
            } else {
              return { content: budgetLabel + " - spent: UNKNOWN (last known $" + (Number(costs.spentUsd) || 0) + "); usage readback unavailable; cost visibility gate blocked.", status: "UNKNOWN", shouldHalt: true, pct: null }
            }
          } else if (typeof input?.addUsd === "number" && Number.isFinite(input.addUsd)) {
            if (input.addUsd < 0) return { content: "Error: addUsd must be non-negative" }
            recordManual(input.addUsd)
            source = "manual (client unavailable)"
          } else {
            return { content: budgetLabel + " - spent: UNKNOWN (last known $" + (Number(costs.spentUsd) || 0) + "); usage readback unavailable; cost visibility gate blocked.", status: "UNKNOWN", shouldHalt: true, pct: null }
          }

          const pct = budget !== null && budget > 0 ? Math.floor((costs.spentUsd / budget) * 100) : null
          const warn = pct !== null && pct >= 80 ? `\n${pct}% of explicit budget used - halt non-essential workers and ask the user.` : ""
          // SEC-3: the bucket key is echoed to the caller, so it is sanitised too.
          const taskBreakdown = Object.entries(costs.byTask).map(([k, v]) => `    ${clean(k, 64)}: $${v}`).join("\n")
          return {
            content: `${budgetLabel} - spent: $${costs.spentUsd}${pct === null ? "" : ` (${pct}%)`}${warn}${taskBreakdown ? `\nPer-task:\n${taskBreakdown}` : ""}\n(source: ${source})`,
            shouldHalt: pct !== null && pct >= 80,
            pct,
          }
        })
      },
    })

    editor.add({
      name: "budget",
      description:
        "Preflight the run budget BEFORE teamwork_plan. If console-credit budgeting applies, derive an explicit budget from credits and user choice. Otherwise no default cap is configured; omit budgetUsd unless an approved numeric budget exists. Actual spend is still tracked.",
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input: any, context: any) => {
        const consoleOnline = await isConsoleMcpConnected(ctx)
        const opencodeModel = await usesOpencodeModel(ctx, context?.sessionID)
        if (consoleOnline && opencodeModel) {
          return {
            content: [
              "Budget preflight: opencode/ (managed) models detected AND opencode_console is connected.",
              "1. Call opencode_console_get_usage to read your budgets.",
              "2. remaining = min over budgets of (limitDollars - spentDollars).",
              "3. ASK THE USER: use the FULL remaining budget, or PARTIAL (half)?",
              "4. Pass the chosen budgetUsd to teamwork_plan.",
              "budgetSource: credits",
            ].join("\n"),
            applyCredits: true,
          }
        }
        return {
          content: `Budget preflight: console-credit budgeting does not apply (consoleOnline=${consoleOnline}, opencodeModel=${opencodeModel}). No default budget cap is configured; omit budgetUsd unless an explicit approved budget exists. Actual spend will still be tracked.`,
          applyCredits: false,
        }
      },
    })

    editor.add({
      name: "pitfall",
      description: "Append an answer-agnostic failure mode to the run's pitfall registry.",
      input: {
        type: "object",
        properties: { sessionId: { type: "string" }, round: { type: "number" }, taskId: { type: "string" }, pitfall: { type: "string" } },
        required: ["pitfall"],
        additionalProperties: false,
      },
      execute: async (input: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const file = join(run, "pitfalls.md")
        refuseSymlink(file)
        const line = `- [round ${Number(input.round) || "?"}] ${clean(input.pitfall, 200)}${input.taskId ? ` — seen in ${clean(input.taskId, 64)}` : ""}\n`
        appendFileSync(file, line)
        return { content: `Logged pitfall: ${line.trim()}` }
      },
    })

    editor.add({
      name: "next",
      description:
        "Determine next actionable DAG work, including task-scoped security audits, dependency-ordered task merges, the run-scoped security audit, and final merge. ALL_PASSED is returned only after the final merge receipt is verified.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Teamwork session id (defaults to active run)." },
          maxConcurrentWorkers: { type: "number", description: "Worker pool cap, 1-8; defaults to 5. Raising above 5 requires explicit user authorization and live session readback; never exceed the active project/user cap." },
        },
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string

        const plan = readJson<any>(join(run, "plan.dag.json"), undefined)
        const state = readJson<any>(join(run, "state.json"), undefined)
        const stateFile = join(run, "state.json")
        const stateSnapshot = JSON.stringify(state)
        const writeStateIfUnchanged = async () => withFileLock(stateFile, () => {
          const latest = readJson<any>(stateFile, undefined)
          if (!latest || JSON.stringify(latest) !== stateSnapshot) return false
          writeJson(stateFile, state)
          return true
        })
        if (!plan || !Array.isArray(plan.tasks)) {
          return { content: `No valid plan.dag.json found for run ${basename(run)}.` }
        }
        if (!state || typeof state.tasks !== "object") {
          return { content: `No valid state.json found for run ${basename(run)}.` }
        }

        const planFile = join(run, "plan.dag.json")
        let workerLimit = Number.isInteger(plan.maxConcurrentWorkers) ? Number(plan.maxConcurrentWorkers) : 5
        if (input.maxConcurrentWorkers !== undefined) {
          const requested = Number(input.maxConcurrentWorkers)
          if (!Number.isInteger(requested) || requested < 1 || requested > 8) return { content: "Error: maxConcurrentWorkers must be an integer from 1 to 8." }
          const callerAgent = await deriveCallerAgent(ctx, run, context?.sessionID)
          if (callerAgent !== "team/sentinel") return { content: "Error: only the authenticated Sentinel session may change worker capacity." }
          if (requested > workerLimit) {
            const active = plan.tasks.filter((t: any) => state.tasks[t.id]?.status === "worker_active")
            const live = [] as any[]
            for (const def of active) {
              const sessionID = state.tasks[def.id]?.workerSessionId
              if (!sessionID) continue
              try {
                const info: any = await withTimeout(Promise.resolve(ctx.session.get({ sessionID })), 2000)
                if (isLiveSessionInfo(info, def.agent || "team/worker")) live.push({ taskId: def.id, sessionID, agent: info.agent })
              } catch {}
            }
            const required = Math.min(5, requested)
            if (live.length < required) return { content: `Error: capacity increase to ${requested} requires ${required} simultaneously live worker sessions; readback confirms ${live.length}.`, liveWorkers: live }
          }
          if (requested !== workerLimit) {
            const previous = workerLimit
            plan.maxConcurrentWorkers = requested
            writeJson(planFile, plan)
            await appendEvent(run, { event: "worker_capacity_changed", sessionId: basename(run), from: String(previous), to: String(requested), agent: callerAgent, phase: state.phase ?? null })
            workerLimit = requested
          }
        }
        const taskDefs = new Map<string, any>(plan.tasks.map((t: any) => [t.id, t]))
        const taskStates = nullMap<any>(state.tasks)

        const isPassed = (id: string) => {
          const s = taskStates[id]?.status
          return s === "verified_pass" || s === "pass"
        }

        const isBlocked = (id: string) => {
          const s = taskStates[id]?.status
          const r = Number(taskStates[id]?.round) || 0
          const maxR = Number(taskDefs.get(id)?.maxRounds) || 4
          return s === "blocked" || (s === "verified_fail" && r >= maxR) || (s === "fail" && r >= maxR)
        }

        const readyForWorker: any[] = []
        const readyForVerifier: any[] = []
        const inProgress: any[] = []
        const blockedTasks: any[] = []
        const passedTasks: any[] = []

        for (const [id, def] of taskDefs.entries()) {
          const st = taskStates[id] || { status: "pending", round: 0 }
          const status = st.status || "pending"
          const round = Number(st.round) || 0
          const maxRounds = Number(def.maxRounds) || 4
          const deps = Array.isArray(def.dependsOn) ? def.dependsOn : []

          if (isPassed(id)) {
            passedTasks.push({ id, status, round })
            continue
          }

          if (isBlocked(id)) {
            blockedTasks.push({ id, status, round, reason: "Max rounds exceeded or explicitly blocked" })
            continue
          }

          const blockedDep = deps.find(isBlocked)
          if (blockedDep) {
            blockedTasks.push({ id, status: "blocked", reason: `Dependency ${blockedDep} failed/blocked` })
            continue
          }

          const allDepsPassed = deps.every((dep: string) => isPassed(dep))

          if (status === "worker_done") {
            readyForVerifier.push({
              id,
              agent: "team/verifier",
              branch: st.branch || def.branch || ("teamwork/" + basename(run) + "-" + id),
              worktree: st.worktree || def.worktree,
              round,
              summary: st.summary,
            })
          } else if (status === "worker_active" || status === "verifier_active" || status === "running") {
            inProgress.push({
              id,
              status,
              round,
              branch: st.branch,
            })
          } else if (allDepsPassed && (status === "pending" || ((status === "verified_fail" || status === "fail") && round < maxRounds))) {
            const pitfalls = readPitfalls(run, id)
            readyForWorker.push({
              id,
              agent: def.agent || "team/worker",
              round: (status === "verified_fail" || status === "fail") ? round + 1 : (round || 1),
              maxRounds,
              requirements: def.requirements || [],
              dependsOn: deps,
              branch: st.branch || def.branch || ("teamwork/" + basename(run) + "-" + id),
              worktree: st.worktree || def.worktree,
              feedback: st.feedback,
              avoidPitfalls: pitfalls,
            })
          }
        }

        const activeWorkerCount = Array.from(taskDefs.keys()).filter((id) => taskStates[id]?.status === "worker_active").length
        const availableWorkerSlots = Math.max(0, workerLimit - activeWorkerCount)
        const readyWorkerCandidates = readyForWorker.length
        if (readyForWorker.length > availableWorkerSlots) readyForWorker.splice(availableWorkerSlots)
        const queuedForWorker = Math.max(0, readyWorkerCandidates - readyForWorker.length)
        const workerSessions: any[] = []
        for (const [id, def] of taskDefs.entries()) {
          const st = taskStates[id]
          if (st?.status !== "worker_active" || !st.workerSessionId) continue
          let info: any
          try { info = await withTimeout(Promise.resolve(ctx.session.get({ sessionID: st.workerSessionId })), 2000) } catch {}
          workerSessions.push({ taskId: id, sessionID: st.workerSessionId, agent: info?.agent, model: info?.model, parentID: info?.parentID, sessionStatus: info?.status, idleOutcome: info?.idle_outcome, timeIdle: info?.time_idle, live: isLiveSessionInfo(info, def.agent || "team/worker") })
        }
        const workerCapacity = { limit: workerLimit, active: activeWorkerCount, available: availableWorkerSlots, queued: queuedForWorker, live: workerSessions.filter((x) => x.live).length }

        const readyForTaskAudit: any[] = []
        const readyForTaskMerge: any[] = []
        const waitingForTaskMerge: any[] = []
        const blockedBySecurity: any[] = []
        for (const passed of passedTasks) {
          const id = passed.id
          const def = taskDefs.get(id)
          const taskState = taskStates[id] || {}
          const branch = clean(taskState.branch || def?.branch || ("teamwork/" + basename(run) + "-" + id), 120)
          const commitSha = String(taskState.executionReceipt?.commitSha || "").toLowerCase()
          if (taskMergeReceiptValid(run, state, id, branch, commitSha)) continue
          let branchHead = ""
          try { branchHead = gitText(root, ["rev-parse", "--verify", branch + "^{commit}"]).toLowerCase() } catch {}
          const auditValid = !!commitSha && branchHead === commitSha && auditReceiptValid(run, state, "task", id, branch, commitSha)
          if (!auditValid) {
            const auditFile = join(run, "verify", "security-audit-task-" + id + ".json")
            const audit = existsSync(auditFile) ? readJson<any>(auditFile, undefined) : undefined
            if (audit?.status === "FAIL") blockedBySecurity.push({ id, report: auditFile, findings: audit.severityCounts || {} })
            else readyForTaskAudit.push({ id, agent: "team/security-auditor", branch, commitSha, worktree: taskState.worktree || def?.worktree })
            continue
          }
          const deps = Array.isArray(def?.dependsOn) ? def.dependsOn : []
          const unmergedDeps = deps.filter((dep: string) => {
            const depDef = taskDefs.get(dep)
            const depState = taskStates[dep] || {}
            const depBranch = clean(depState.branch || depDef?.branch || ("teamwork/" + basename(run) + "-" + dep), 120)
            const depSha = String(depState.executionReceipt?.commitSha || "").toLowerCase()
            return !taskMergeReceiptValid(run, state, dep, depBranch, depSha)
          })
          if (unmergedDeps.length) waitingForTaskMerge.push({ id, dependsOn: unmergedDeps, branch, commitSha })
          else readyForTaskMerge.push({ id, branch, commitSha, agent: "team/sentinel" })
        }

        const allTasksPassed = passedTasks.length === taskDefs.size
        if (blockedBySecurity.length) state.phase = "BLOCKED_BY_SECURITY"
        else if (readyForTaskAudit.length) state.phase = "TASK_AUDIT"
        else if (readyForTaskMerge.length || waitingForTaskMerge.length) state.phase = "TASK_MERGE"
        if (blockedBySecurity.length || readyForTaskAudit.length || readyForTaskMerge.length || waitingForTaskMerge.length) {
          if (!(await writeStateIfUnchanged())) return { content: "State changed during worker-session readback; no stale write was made. Retry teamwork_next.", status: "RETRY_STATE_CHANGED" }
        }

        if (blockedBySecurity.length && allTasksPassed && !readyForTaskAudit.length && !readyForTaskMerge.length) {
          return { content: "BLOCKED_BY_SECURITY: task-scoped security audit failed for " + blockedBySecurity.map((x) => x.id).join(", ") + ". Other independent tasks may continue.", status: "BLOCKED_BY_SECURITY", blockedBySecurity, readyForWorker, readyForVerifier, workerCapacity, workerSessions, passedCount: passedTasks.length, totalTasks: taskDefs.size }
        }
        if (readyForTaskAudit.length) {
          return { content: "READY_FOR_TASK_AUDIT: dispatch the security auditor on each listed task branch at the exact commitSha before Sentinel merges it.", status: "READY_FOR_TASK_AUDIT", readyForTaskAudit, readyForTaskMerge, waitingForTaskMerge, blockedBySecurity, readyForWorker, readyForVerifier, workerCapacity, workerSessions, passedCount: passedTasks.length, totalTasks: taskDefs.size }
        }
        if (readyForTaskMerge.length) {
          return { content: "READY_FOR_TASK_MERGE: Sentinel may merge only the listed audited task branches. Dependencies must already have accepted merge receipts.", status: "READY_FOR_TASK_MERGE", readyForTaskMerge, waitingForTaskMerge, blockedBySecurity, readyForWorker, readyForVerifier, workerCapacity, workerSessions, passedCount: passedTasks.length, totalTasks: taskDefs.size }
        }
        if (allTasksPassed && waitingForTaskMerge.length) {
          return { content: "WAITING_FOR_TASK_MERGE: dependent tasks are verified and audited but cannot merge until their dependencies are merged: " + waitingForTaskMerge.map((x) => x.id + " waits for " + x.dependsOn.join(", ")).join("; "), status: "WAITING_FOR_TASK_MERGE", waitingForTaskMerge, blockedBySecurity, passedCount: passedTasks.length, totalTasks: taskDefs.size }
        }
        if (allTasksPassed) {
          const sentinelBranch = "teamwork/base-" + basename(run)
          let sentinelHead = ""
          try { sentinelHead = gitText(root, ["rev-parse", "--verify", sentinelBranch + "^{commit}"]).toLowerCase() } catch {}
          if (!sentinelHead) return { content: "WAITING_FOR_SENTINEL: all tasks passed and merged, but the Sentinel base branch is unavailable.", status: "WAITING_FOR_SENTINEL", passedCount: passedTasks.length, totalTasks: taskDefs.size }
          const runAuditFile = join(run, "verify", "security-audit.json")
          const runAudit = existsSync(runAuditFile) ? readJson<any>(runAuditFile, undefined) : undefined
          if (runAudit?.status === "FAIL") {
            const crit = Number(runAudit?.severityCounts?.critical) || 0
            const high = Number(runAudit?.severityCounts?.high) || 0
            state.phase = "BLOCKED_BY_SECURITY"
            if (!(await writeStateIfUnchanged())) return { content: "State changed during worker-session readback; no stale write was made. Retry teamwork_next.", status: "RETRY_STATE_CHANGED" }
            return { content: "BLOCKED_BY_SECURITY: run-scoped audit FAILED with " + crit + " Critical and " + high + " High findings.", status: "BLOCKED_BY_SECURITY", auditReport: runAuditFile, passedCount: passedTasks.length }
          }
          if (!auditReceiptValid(run, state, "run", undefined, sentinelBranch, sentinelHead)) {
            state.phase = "SECURITY_AUDIT"
            if (!(await writeStateIfUnchanged())) return { content: "State changed during worker-session readback; no stale write was made. Retry teamwork_next.", status: "RETRY_STATE_CHANGED" }
            return { content: "READY_FOR_SECURITY_AUDIT: all task merge receipts are accepted. Dispatch team/security-auditor on the clean Sentinel base at " + sentinelHead + ".", status: "READY_FOR_SECURITY_AUDIT", agent: "team/security-auditor", branch: sentinelBranch, commitSha: sentinelHead, passedCount: passedTasks.length }
          }
          const finalReceipt = state.finalMergeReceipt
          if (finalReceipt) {
            try {
              const rootBranch = gitText(root, ["branch", "--show-current"])
              const rootHead = gitText(root, ["rev-parse", "HEAD"]).toLowerCase()
              const rootDirty = externalGitStatus(root, basename(run))
              if (finalReceipt.status === "MERGED" && finalReceipt.originalBranch === state.originalBranch && finalReceipt.originalHead === state.originalHead && finalReceipt.sentinelBranch === sentinelBranch && finalReceipt.sentinelHead === sentinelHead && rootBranch === state.originalBranch && rootHead === String(finalReceipt.mergedHead || "").toLowerCase() && !rootDirty && gitIsAncestor(root, sentinelHead, rootHead)) {
                state.phase = "DONE"
                if (!(await writeStateIfUnchanged())) return { content: "State changed during worker-session readback; no stale write was made. Retry teamwork_next.", status: "RETRY_STATE_CHANGED" }
                return { content: "ALL_PASSED: task merges, run-scoped audit, and final merge are all verified; replay is idempotent.", status: "ALL_PASSED", passedCount: passedTasks.length, securityAuditPassed: true, finalMergeReceipt: finalReceipt }
              }
            } catch {}
            return { content: "FINAL_MERGE_RECEIPT_STALE: final merge receipt no longer matches the original branch/HEAD or integrated result.", status: "FINAL_MERGE_RECEIPT_STALE", finalMergeReceipt: finalReceipt }
          }
          if (!state.originalClean || !state.originalBranch || !state.originalHead) return { content: "FINAL_MERGE_BLOCKED: run was not planned from a clean Git branch; preserve the original checkout and re-plan from a clean state.", status: "FINAL_MERGE_BLOCKED" }
          try {
            const rootBranch = gitText(root, ["branch", "--show-current"])
            const rootHead = gitText(root, ["rev-parse", "HEAD"]).toLowerCase()
            const rootDirty = externalGitStatus(root, basename(run))
            if (rootBranch !== state.originalBranch || rootHead !== String(state.originalHead).toLowerCase() || rootDirty) return { content: "FINAL_MERGE_BLOCKED: original branch, HEAD, or clean working-tree baseline changed since planning.", status: "FINAL_MERGE_BLOCKED", originalBranch: state.originalBranch, originalHead: state.originalHead, currentBranch: rootBranch, currentHead: rootHead, dirty: rootDirty }
          } catch { return { content: "FINAL_MERGE_BLOCKED: unable to verify the original branch/HEAD baseline.", status: "FINAL_MERGE_BLOCKED" } }
          state.phase = "FINAL_MERGE"
          if (!(await writeStateIfUnchanged())) return { content: "State changed during worker-session readback; no stale write was made. Retry teamwork_next.", status: "RETRY_STATE_CHANGED" }
          return { content: "READY_FOR_FINAL_MERGE: all task merge receipts and the run-scoped audit are valid. Sentinel may now call teamwork_worktree with action=final_merge.", status: "READY_FOR_FINAL_MERGE", agent: "team/sentinel", branch: sentinelBranch, commitSha: sentinelHead, passedCount: passedTasks.length }
        }
        if (blockedBySecurity.length && !readyForWorker.length && !readyForVerifier.length && !inProgress.length && !readyForTaskAudit.length && !readyForTaskMerge.length) return { content: "BLOCKED_BY_SECURITY: " + blockedBySecurity.map((x) => x.id).join(", ") + " has a failing task audit; repair and re-audit before proceeding.", status: "BLOCKED_BY_SECURITY", blockedBySecurity, passedCount: passedTasks.length, totalTasks: taskDefs.size }
        if (!readyForWorker.length && !readyForVerifier.length && !inProgress.length && !readyForTaskAudit.length && !readyForTaskMerge.length && !waitingForTaskMerge.length) {
          return {
            content: `DEADLOCK_OR_BLOCKED: No tasks can proceed.\nBlocked tasks (${blockedTasks.length}):\n` +
              blockedTasks.map((t) => `  - ${t.id}: ${t.reason}`).join("\n"),
            status: "DEADLOCK",
            blocked: blockedTasks,
          }
        }

        const lines = [`DAG Status for run ${basename(run)}:`, `Worker capacity: ${workerCapacity.active}/${workerCapacity.limit} active; ${workerCapacity.available} slots available; ${workerCapacity.queued} queued; ${workerCapacity.live} live sessions confirmed.`]
        if (blockedBySecurity.length) lines.push("\nBLOCKED BY SECURITY AUDIT: " + blockedBySecurity.map((x) => x.id).join(", "))
        if (readyForTaskAudit.length) lines.push("\nREADY FOR TASK SECURITY AUDIT: " + readyForTaskAudit.map((x) => x.id + " @ " + x.commitSha).join("; "))
        if (readyForTaskMerge.length) lines.push("\nREADY FOR TASK MERGE: " + readyForTaskMerge.map((x) => x.id).join(", "))
        if (waitingForTaskMerge.length) lines.push("\nWAITING FOR DEPENDENCY MERGE: " + waitingForTaskMerge.map((x) => x.id + " waits for " + x.dependsOn.join(", ")).join("; "))
        if (readyForWorker.length) {
          lines.push(`\n▶ READY FOR WORKER (${readyForWorker.length}): Dispatch worker subagent for each in parallel:`)
          for (const t of readyForWorker) {
            lines.push(`  - Task: ${t.id} (Agent: ${t.agent}, Round: ${t.round}/${t.maxRounds})`)
            lines.push(`    Branch: ${t.branch}`)
            if (t.feedback) lines.push(`    Verifier Feedback: ${clean(t.feedback, 120)}`)
            if (t.avoidPitfalls?.length) {
              lines.push(`    ⚠ Avoid Known Pitfalls: ${t.avoidPitfalls.slice(0, 3).map((p: string) => clean(p, 80)).join("; ")}`)
            }
          }
        }
        if (readyForVerifier.length) {
          lines.push(`\n▶ READY FOR VERIFIER (${readyForVerifier.length}): Dispatch verifier subagent against worker branch:`)
          for (const t of readyForVerifier) {
            lines.push(`  - Task: ${t.id} (Verifier: ${t.agent}, Branch: ${t.branch})`)
          }
        }
        if (inProgress.length) {
          lines.push(`\n⏳ IN PROGRESS (${inProgress.length}):`)
          for (const t of inProgress) {
            lines.push(`  - ${t.id}: ${t.status} (round ${t.round})`)
          }
        }
        lines.push(`\nProgress: ${passedTasks.length}/${taskDefs.size} passed, ${blockedTasks.length} blocked.`)

        return {
          content: lines.join("\n"),
          readyForWorker,
          readyForVerifier,
          readyForTaskAudit,
          readyForTaskMerge,
          waitingForTaskMerge,
          blockedBySecurity,
          inProgress,
          workerCapacity,
          workerSessions,
          passedCount: passedTasks.length,
          totalTasks: taskDefs.size,
        }
      },
    })

    editor.add({
      name: "task_update",
      description:
        "Authoritative Teamwork lifecycle reducer. Worker and verifier agents update their own sessions; terminal states require structured execution/verification receipts. Enforces DAG dependencies, valid transitions, and idempotent replay.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          taskId: { type: "string", description: "The task ID defined in plan.dag.json." },
          status: { type: "string", description: "pending | worker_active | worker_done | verifier_active | verified_pass | verified_fail (pass/fail/running aliases accepted)" },
          agent: { type: "string", description: "Optional assertion only; must match the authenticated calling session agent." },
          round: { type: "number" },
          branch: { type: "string" },
          worktree: { type: "string" },
          summary: { type: "string" },
          feedback: { type: "string" },
          executionReceipt: {
            type: "object",
            properties: {
              branch: { type: "string" },
              commitSha: { type: "string" },
              summary: { type: "string" },
              checks: { type: "array", items: { type: "object", properties: { name: { type: "string" }, command: { type: "string" }, exitCode: { type: "number" } }, required: ["name", "command", "exitCode"] } },
              artifacts: { type: "array", items: { type: "string" } },
            },
            required: ["branch", "commitSha", "summary", "checks", "artifacts"],
          },
          verification: {
            type: "object",
            properties: {
              status: { type: "string", description: "PASS | FAIL" },
              passedChecks: { type: "number" },
              totalChecks: { type: "number" },
              fatalFindings: { type: "array", items: { type: "object" } },
              reportPath: { type: "string" },
              commitSha: { type: "string" },
              round: { type: "number" },
            },
            required: ["status", "passedChecks", "totalChecks", "fatalFindings", "reportPath", "commitSha", "round"],
          },
        },
        required: ["taskId", "status"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const stateFile = join(run, "state.json")
        const planFile = join(run, "plan.dag.json")
        const callSession = typeof context?.sessionID === "string" ? context.sessionID : undefined
        const rawTaskId = input?.taskId
        if (typeof rawTaskId !== "string" || !isSafeTaskId(rawTaskId)) {
          return { content: `Error: invalid taskId "${clean(rawTaskId, 32)}"` }
        }
        const taskId = rawTaskId

        return await withFileLock(stateFile, async () => {
          const state = readJson<any>(stateFile, undefined)
          const plan = readJson<any>(planFile, undefined)
          if (!state || typeof state.tasks !== "object" || !Array.isArray(plan?.tasks)) {
            return { content: `Error: missing valid plan/state for run ${basename(run)}.` }
          }
          state.tasks = nullMap(state.tasks)
          state.sessionAttribution = nullMap(state.sessionAttribution)
          const def = plan.tasks.find((t: any) => t?.id === taskId)
          if (!def) return { content: `Error: Task "${taskId}" not found in plan.` }
          const current = state.tasks[taskId] || { status: "pending", round: 0 }
          const currentStatus = typeof current.status === "string" ? current.status : "pending"
          const maxRounds = Number(def.maxRounds) > 0 ? Number(def.maxRounds) : 4
          let status = clean(input.status, 32)
          if (status === "pass") status = "verified_pass"
          else if (status === "fail") status = "verified_fail"
          else if (status === "running") status = "worker_active"
          const valid = new Set(["worker_active", "worker_done", "verifier_active", "verified_pass", "verified_fail"])
          if (!valid.has(status)) return { content: `Error: invalid externally-set status "${status}"; blocked is derived by the reducer.` }

          let callerInfo: any
          const callerAgent = await (async () => {
            if (!callSession || typeof ctx?.session?.get !== "function") return undefined
            try {
              const info: any = await withTimeout(Promise.resolve(ctx.session.get({ sessionID: callSession })), 2000)
              callerInfo = info
              const value = typeof info?.agent === "string" ? clean(info.agent, 64).trim() : ""
              return value || undefined
            } catch { return undefined }
          })()
          if (!callerAgent) return { content: "Error: authenticated calling session agent is unavailable; refusing lifecycle mutation." }
          if (input.agent !== undefined && clean(input.agent, 64).trim() !== callerAgent) {
            return { content: "Error: caller-supplied agent assertion does not match the authenticated session." }
          }

          const workerAgent = clean(def.agent || "team/worker", 64)
          const expectedBranch = clean(def.branch || ("teamwork/" + basename(run) + "-" + taskId), 120)
          const currentRound = Number(current.round) || 0
          const round = Number.isFinite(input.round)
            ? Number(input.round)
            : status === "worker_active"
              ? (currentStatus === "verified_fail" ? currentRound + 1 : currentStatus === "pending" ? 1 : currentRound)
              : currentRound
          if (!Number.isInteger(round) || round < 1) return { content: "Error: round must be a positive integer." }
          const fingerprint = (value: any) => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v)
          const idempotent = (message: string) => ({ content: message, taskId, status: currentStatus, round: currentRound, idempotent: true })

          if (status === "worker_active" && currentStatus === "worker_active" && current.workerSessionId === callSession && currentRound === round) {
            return idempotent(`Task ${taskId} worker_active replay accepted (same worker session and round).`)
          }
          if (status === "worker_done" && currentStatus === "worker_done" && current.workerSessionId === callSession && current.executionReceiptKey && current.executionReceiptKey === fingerprint(input.executionReceipt)) {
            return idempotent(`Task ${taskId} worker_done replay accepted (same execution receipt).`)
          }
          if (status === "verifier_active" && currentStatus === "verifier_active" && current.verifierSessionId === callSession && currentRound === round) {
            return idempotent(`Task ${taskId} verifier_active replay accepted (same verifier session and round).`)
          }
          if ((status === "verified_pass" || status === "verified_fail") && current.verificationReceiptKey && current.verificationReceiptKey === fingerprint(input.verification) && current.verifierSessionId === callSession && (currentStatus === status || (currentStatus === "blocked" && status === "verified_fail"))) {
            return idempotent(`Task ${taskId} verification replay accepted (same verification receipt).`)
          }

          const deps = Array.isArray(def.dependsOn) ? def.dependsOn as string[] : []
          if (status === "worker_active") {
            if (callerAgent !== workerAgent) return { content: `Error: ${callerAgent} cannot start task ${taskId}; expected ${workerAgent}.` }
            const expectedRound = currentStatus === "pending" ? 1 : currentStatus === "verified_fail" ? currentRound + 1 : -1
            if (round !== expectedRound) return { content: `Error: invalid worker round ${round}; expected ${expectedRound}.` }
            const blockedDep = deps.find((dep) => !["verified_pass", "pass"].includes(String(state.tasks[dep]?.status || "pending")))
            if (blockedDep) return { content: `Error: dependency ${blockedDep} has not passed verification; task ${taskId} cannot start.` }
            if (input.branch && clean(input.branch, 120) !== expectedBranch) return { content: `Error: branch mismatch (expected ${expectedBranch}; branch=${clean(input.branch, 120)}).` }
            const startedAt = new Date().toISOString()
            state.tasks[taskId] = { ...current, status, round, branch: expectedBranch, ...(input.worktree ? { worktree: clean(input.worktree, 200) } : {}), workerSessionId: callSession, workerAgent: callerAgent, workerStartedAt: startedAt, verifierSessionId: null, verifierAgent: null, executionReceipt: null, executionReceiptKey: null, verification: null, verificationReceipt: null, verificationReceiptKey: null, updatedAt: startedAt }
            state.sessionAttribution[callSession] = { taskId, round, role: "worker", agent: callerAgent, model: callerInfo?.model ?? null, parentId: callerInfo?.parentID ?? null, startedAt, status: "worker_active" }
          } else if (status === "worker_done") {
            if (callerAgent !== workerAgent) return { content: `Error: ${callerAgent} cannot complete task ${taskId}; expected ${workerAgent}.` }
            if (currentStatus !== "worker_active" || current.workerSessionId !== callSession || round !== currentRound) return { content: `Error: worker_done requires the active worker session for task ${taskId}, round ${currentRound} (callerSession=${callSession ?? "missing"}, recordedWorkerSession=${current.workerSessionId ?? "missing"}, callerAgent=${callerAgent ?? "missing"}, callerParent=${callerInfo?.parentID ?? "missing"}, recordedWorkerAgent=${current.workerAgent ?? "missing"}, requestedRound=${round}).` }
            const receipt = input.executionReceipt
            if (!receipt || clean(receipt.branch, 120) !== expectedBranch || !/^[a-f0-9]{40,64}$/i.test(String(receipt.commitSha || "")) || !clean(receipt.summary, 300).trim() || !Array.isArray(receipt.checks) || receipt.checks.length === 0 || receipt.checks.some((c: any) => !clean(c?.name, 80).trim() || !clean(c?.command, 240).trim() || !Number.isInteger(Number(c?.exitCode))) || !Array.isArray(receipt.artifacts) || receipt.artifacts.length === 0) {
              return { content: "Error: worker_done requires a valid executionReceipt (branch, commitSha, summary, checks, artifacts)." }
            }
            const commitSha = String(receipt.commitSha).toLowerCase()
            let isGit = false
            try {
              isGit = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() === "true"
            } catch {
              return { content: "Error: unable to verify the project Git root; refusing an unverifiable executionReceipt commitSha." }
            }
            if (!isGit) return { content: "Error: project root is not a Git repository; refusing an unverifiable executionReceipt commitSha." }
            try {
              const actual = execFileSync("git", ["rev-parse", "--verify", expectedBranch + "^{commit}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().toLowerCase()
              if (actual !== commitSha) return { content: "Error: executionReceipt commitSha does not match the task branch tip." }
            } catch { return { content: "Error: task branch " + expectedBranch + " has no verifiable commit." } }
            const executionReceipt = { branch: expectedBranch, commitSha, summary: clean(receipt.summary, 300), checks: receipt.checks.map((c: any) => ({ name: clean(c.name, 80), command: clean(c.command, 240), exitCode: Number(c.exitCode) })), artifacts: receipt.artifacts.map((a: any) => clean(a, 200)).filter(Boolean), sessionId: callSession, agent: callerAgent, round }
            if (!executionReceipt.artifacts.length) return { content: "Error: executionReceipt must include at least one artifact path." }
            const finishedAt = new Date().toISOString()
            const attribution = state.sessionAttribution[callSession] ?? { taskId, round, role: "worker", agent: callerAgent, startedAt: current.workerStartedAt ?? null }
            const elapsedMs = attribution.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(attribution.startedAt)) : null
            state.sessionAttribution[callSession] = { ...attribution, finishedAt, elapsedMs, status: "worker_done", commitSha }
            state.tasks[taskId] = { ...current, status, round, branch: expectedBranch, summary: executionReceipt.summary, executionReceipt, executionReceiptKey: fingerprint(input.executionReceipt), workerFinishedAt: finishedAt, workerElapsedMs: elapsedMs, updatedAt: finishedAt }
          } else if (status === "verifier_active") {
            if (callerAgent !== "team/verifier") return { content: `Error: ${callerAgent} cannot verify task ${taskId}; expected team/verifier.` }
            if (currentStatus !== "worker_done" || round !== currentRound) return { content: `Error: verifier_active requires worker_done for task ${taskId}, round ${currentRound}.` }
            const startedAt = new Date().toISOString()
            state.tasks[taskId] = { ...current, status, round, verifierSessionId: callSession, verifierAgent: callerAgent, verifierStartedAt: startedAt, updatedAt: startedAt }
            state.sessionAttribution[callSession] = { taskId, round, role: "verifier", agent: callerAgent, model: callerInfo?.model ?? null, parentId: callerInfo?.parentID ?? null, startedAt, status: "verifier_active", workerCommitSha: current.executionReceipt?.commitSha ?? null }
          } else {
            if (callerAgent !== "team/verifier") return { content: `Error: ${callerAgent} cannot submit verification for task ${taskId}; expected team/verifier.` }
            if (currentStatus !== "verifier_active" || current.verifierSessionId !== callSession || round !== currentRound) return { content: `Error: ${status} requires the active verifier session for task ${taskId}, round ${currentRound}.` }
            const verification = input.verification
            if (!verification || String(verification.status).toUpperCase() !== (status === "verified_pass" ? "PASS" : "FAIL") || Number(verification.round) !== round || String(verification.commitSha || "").toLowerCase() !== String(current.executionReceipt?.commitSha || "").toLowerCase()) {
              return { content: "Error: verification receipt must match status, round, and worker commitSha." }
            }
            const passedChecks = Number(verification.passedChecks)
            const totalChecks = Number(verification.totalChecks)
            const fatalFindings = Array.isArray(verification.fatalFindings) ? verification.fatalFindings : []
            if (!Number.isInteger(passedChecks) || !Number.isInteger(totalChecks) || totalChecks < 1 || passedChecks < 0 || passedChecks > totalChecks) return { content: "Error: verification receipt has invalid check counts." }
            if (status === "verified_pass" && (passedChecks !== totalChecks || fatalFindings.length > 0)) return { content: "Error: verified_pass requires every check to pass and no fatal findings." }
            if (status === "verified_fail" && passedChecks === totalChecks && fatalFindings.length === 0) return { content: "Error: verified_fail requires a failed check or fatal finding." }
            if (status === "verified_fail" && !clean(input.feedback, 500).trim()) return { content: "Error: verified_fail requires actionable feedback for the next round." }
            const expectedReportPath = `verify/report-${taskId}-round-${round}.json`
            if (verification.reportPath !== expectedReportPath) return { content: `Error: verification reportPath must be ${expectedReportPath}.` }
            const reportFile = join(run, expectedReportPath)
            try {
              refuseSymlink(reportFile)
              const st = lstatSync(reportFile)
              if (st.isSymbolicLink() || !st.isFile()) return { content: "Error: verification report must be a regular file, not a symlink." }
            } catch { return { content: `Error: verification report is missing: ${expectedReportPath}` } }
            const report = readJson<any>(reportFile, undefined)
            if (!report || report.taskId !== taskId || Number(report.round) !== round || String(report.status).toUpperCase() !== String(verification.status).toUpperCase() || String(report.commitSha || "").toLowerCase() !== String(current.executionReceipt?.commitSha || "").toLowerCase() || Number(report.passedChecks) !== passedChecks || Number(report.totalChecks) !== totalChecks || !Array.isArray(report.checks) || report.checks.length !== totalChecks || JSON.stringify(report.fatalFindings || []) !== JSON.stringify(fatalFindings)) {
              return { content: "Error: verification report does not match the submitted verification receipt." }
            }
            const actualPassed = report.checks.filter((c: any) => c?.passed === true).length
            if (actualPassed !== passedChecks) return { content: "Error: verification report passedChecks does not match its check results." }
            const verificationReceipt = { status: String(verification.status).toUpperCase(), passedChecks, totalChecks, fatalFindings, reportPath: expectedReportPath, commitSha: String(current.executionReceipt.commitSha).toLowerCase(), round, sessionId: callSession, agent: callerAgent }
            const storedStatus = status === "verified_fail" && round >= maxRounds ? "blocked" : status
            const finishedAt = new Date().toISOString()
            const attribution = state.sessionAttribution[callSession] ?? { taskId, round, role: "verifier", agent: callerAgent, startedAt: current.verifierStartedAt ?? null }
            const elapsedMs = attribution.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(attribution.startedAt)) : null
            state.sessionAttribution[callSession] = { ...attribution, finishedAt, elapsedMs, status: storedStatus, workerCommitSha: current.executionReceipt?.commitSha ?? null }
            state.tasks[taskId] = { ...current, status: storedStatus, round, verification: verificationReceipt, verificationReceipt, verificationReceiptKey: fingerprint(input.verification), feedback: status === "verified_fail" ? clean(input.feedback, 500) : null, verifierFinishedAt: finishedAt, verifierElapsedMs: elapsedMs, updatedAt: finishedAt }
            status = storedStatus
          }

          const taskStates = plan.tasks.map((t: any) => state.tasks[t.id] || { status: "pending" })
          const allPassed = taskStates.every((t: any) => t.status === "verified_pass" || t.status === "pass")
          if (allPassed) {
            state.phase = "TASK_AUDIT"
          } else if (taskStates.some((t: any) => t.status === "blocked") && taskStates.every((t: any) => ["verified_pass", "pass", "blocked"].includes(String(t.status)))) {
            state.phase = "PRESENT_PARTIAL"
          }
          state.updatedAt = new Date().toISOString()
          writeJson(stateFile, state)
          await appendEvent(run, { event: "task_transition", sessionId: basename(run), taskId, from: currentStatus, to: status, round, agent: callerAgent, model: callerInfo?.model ?? null, parentId: callerInfo?.parentID ?? null, childSessionId: callSession, elapsedMs: state.sessionAttribution[callSession]?.elapsedMs ?? null, branch: expectedBranch, worktree: input.worktree ?? current.worktree ?? null, phase: state.phase ?? null })
          return { content: `Task ${taskId} updated: status=${status}, round=${round}, actor=${callerAgent}`, taskId, status, round }
        })
      },
    })

    editor.add({
      name: "security_audit",
      description:
        "Record task-scoped or run-scoped findings from team/security-auditor. Bound merge-authorizing reports to the exact Git branch and commit SHA; unbound legacy reports cannot authorize a merge. Task audit precedes each task merge; run audit follows all task merges.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          scope: { type: "string", description: "task | run; omit only for an unbound legacy report that cannot authorize a merge." },
          taskId: { type: "string", description: "Required for scope=task." },
          branch: { type: "string", description: "Exact audited Git branch for task/run scope." },
          commitSha: { type: "string", description: "Exact 40-character audited commit SHA for task/run scope." },
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                severity: { type: "string", description: "Critical | High | Medium | Low" },
                location: { type: "string" },
                description: { type: "string" },
              },
              required: ["severity", "description"],
            },
          },
          checks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, status: { type: "string", description: "PASS | FAIL | UNSUPPORTED" }, required: { type: "boolean" }, evidence: { type: "object", properties: { path: { type: "string", description: "Relative path under verify/security-evidence/" }, sha256: { type: "string", description: "SHA-256 of the evidence artifact" } }, required: ["path", "sha256"], additionalProperties: false }, limitation: { type: "string" } }, required: ["id", "status", "evidence"], additionalProperties: false } },
          limitations: { type: "array", items: { type: "string" } },
          summary: { type: "string", description: "Summary of the security audit." },
        },
        required: ["checks"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const callerAgent = await deriveCallerAgent(ctx, run, context?.sessionID)
        if (callerAgent !== "team/security-auditor") return { content: "Error: security audit receipt requires an authenticated team/security-auditor session." }
        const callerInfo: any = await ctx.session.get({ sessionID: context.sessionID })
        const rawScope = input.scope === undefined ? "unbound" : clean(input.scope, 16)
        if (!["unbound", "task", "run"].includes(rawScope)) return { content: "Error: scope must be task or run; unbound is legacy-only." }
        const scope = rawScope as "unbound" | "task" | "run"
        const taskId = scope === "task" ? String(input.taskId || "") : undefined
        if (scope === "task" && !isSafeTaskId(taskId)) return { content: "Error: task scope requires a valid taskId." }
        const branch = typeof input.branch === "string" ? input.branch.trim() : ""
        const commitSha = typeof input.commitSha === "string" ? input.commitSha.trim().toLowerCase() : ""
        if (scope !== "unbound") {
          if (!/^[a-f0-9]{40}$/.test(commitSha)) return { content: "Error: task/run audit requires an exact 40-character commitSha." }
          const stateSnapshot = readJson<any>(join(run, "state.json"), undefined)
          const planSnapshot = readJson<any>(join(run, "plan.dag.json"), undefined)
          const taskDef = scope === "task" ? planSnapshot?.tasks?.find((t: any) => t?.id === taskId) : undefined
          const expectedBranch = scope === "task" ? clean(taskDef?.branch || ("teamwork/" + basename(run) + "-" + taskId), 120) : "teamwork/base-" + basename(run)
          if (branch !== expectedBranch) return { content: "Error: audit branch must be " + expectedBranch + "." }
          if (!stateSnapshot || stateSnapshot.mergeGateVersion !== 1) return { content: "Error: run lacks merge-gate baseline; this audit cannot authorize a merge." }
          if (scope === "task") {
            const taskState = stateSnapshot.tasks?.[taskId || ""]
            if (taskState?.status !== "verified_pass") return { content: "Error: task-scoped audit requires task status verified_pass." }
            if (taskState.executionReceipt?.branch !== branch || taskState.executionReceipt?.commitSha !== commitSha || taskState.verificationReceipt?.commitSha !== commitSha) return { content: "Error: task audit SHA/branch does not match the execution and verification receipts." }
          } else {
            if (!Array.isArray(planSnapshot?.tasks) || !planSnapshot.tasks.every((t: any) => { const taskState = stateSnapshot.tasks?.[t.id] || {}; const taskBranch = clean(t.branch || ("teamwork/" + basename(run) + "-" + t.id), 120); const taskSha = String(taskState.executionReceipt?.commitSha || "").toLowerCase(); return taskState.status === "verified_pass" && taskMergeReceiptValid(run, stateSnapshot, t.id, taskBranch, taskSha) })) return { content: "Error: run-scoped audit requires every verified task to have an accepted merge receipt." }
          }
          const worktreesBaseResult = resolveWorktreesBase(root, process.env.TEAMWORK_WORKTREES_DIR)
          if (worktreesBaseResult.error) return { content: "Error: " + worktreesBaseResult.error }
          // F-1: the plan may pin a task worktree at an existing absolute path
          // (plan.dag.json tasks[].worktree). Audit that exact worktree instead of
          // refusing because the default provisioned worktree does not exist.
          let auditWorktree = join(worktreesBaseResult.base as string, basename(run), scope === "task" ? taskId as string : "sentinel")
          if (scope === "task") {
            const pinnedWorktree = typeof taskDef?.worktree === "string" ? taskDef.worktree.trim() : ""
            if (pinnedWorktree) {
              if (!isAbsolute(pinnedWorktree)) return { content: "Error: plan-pinned task worktree must be an absolute path." }
              try {
                if (lstatSync(pinnedWorktree).isSymbolicLink()) return { content: "Error: plan-pinned task worktree path is a symlink/junction." }
              } catch { return { content: "Error: plan-pinned task worktree is missing." } }
              if (!existsSync(pinnedWorktree)) return { content: "Error: plan-pinned task worktree is missing." }
              auditWorktree = resolve(pinnedWorktree)
            }
          }
          if (!existsSync(auditWorktree)) return { content: "Error: audited " + scope + " worktree is missing." }
          try {
            const actualBranch = gitText(auditWorktree, ["branch", "--show-current"])
            const actualHead = gitText(auditWorktree, ["rev-parse", "HEAD"])
            const dirty = gitText(auditWorktree, ["status", "--porcelain", "--untracked-files=all"])
            if (actualBranch !== branch || actualHead !== commitSha) return { content: "Error: audited worktree branch/HEAD does not match the supplied branch and commitSha." }
            if (dirty) return { content: "Error: security audit requires a clean audited worktree." }
          } catch { return { content: "Error: unable to verify audited Git worktree." } }
        }
        const verifyDir = join(run, "verify")
        mkdirSync(verifyDir, { recursive: true })
        const auditFile = scope === "task" ? join(verifyDir, "security-audit-task-" + taskId + ".json") : join(verifyDir, "security-audit.json")

        const findings = Array.isArray(input.findings) ? input.findings : []
        const checks = Array.isArray(input.checks) ? input.checks : []
        const requiredCheckIds = ["filesystem-write-boundary", "shell-command-boundary", "network-boundary", "worktree-path-boundary", "permission-hook"]
        const ids = checks.map((c: any) => clean(c.id, 64))
        const checkIds = new Set(ids)
        const missingChecks = requiredCheckIds.filter((id) => !checkIds.has(id))
        const duplicateChecks = [...new Set(ids.filter((id: string, index: number) => ids.indexOf(id) !== index))]
        const unknownChecks = ids.filter((id: string) => !requiredCheckIds.includes(id))
        const evidenceDir = join(verifyDir, "security-evidence")
        const invalidEvidence: string[] = []
        for (const c of checks) {
          const id = clean(c.id, 64)
          const statusValue = String(c.status).toUpperCase()
          const evidence = c.evidence
          if (!evidence || typeof evidence !== "object" || typeof evidence.path !== "string" || !/^[a-f0-9]{64}$/i.test(String(evidence.sha256 || ""))) {
            invalidEvidence.push(id || "<missing-id>")
            continue
          }
          const rel = String(evidence.path).replace(/\\/g, "/")
          if (!rel.startsWith("verify/security-evidence/") || rel.split("/").some((part: string) => part === ".." || part === "")) {
            invalidEvidence.push(id || "<missing-id>")
            continue
          }
          const artifact = resolve(run, rel)
          const contained = relative(evidenceDir, artifact)
          if (!contained || contained.startsWith("..") || isAbsolute(contained)) {
            invalidEvidence.push(id || "<missing-id>")
            continue
          }
          try {
            const st = lstatSync(artifact)
            if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file")
            const realEvidenceDir = realpathSync(evidenceDir)
            const realArtifact = realpathSync(artifact)
            const realRel = relative(realEvidenceDir, realArtifact)
            if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) throw new Error("artifact escapes evidence dir")
            const bytes = readFileSync(artifact)
            const digest = createHash("sha256").update(bytes).digest("hex")
            if (digest.toLowerCase() !== String(evidence.sha256).toLowerCase()) throw new Error("SHA-256 mismatch")
            const proof = JSON.parse(bytes.toString("utf8"))
            if (proof.checkId !== id || String(proof.status).toUpperCase() !== statusValue || !proof.method || !proof.result) throw new Error("evidence metadata mismatch")
            if (statusValue === "PASS" && proof.result !== "PASS") throw new Error("PASS lacks a passing evidence result")
            if (statusValue === "FAIL" && proof.result !== "FAIL") throw new Error("FAIL lacks a failing evidence result")
            if (statusValue === "UNSUPPORTED" && proof.result !== "UNSUPPORTED") throw new Error("unsupported status lacks matching evidence")
          } catch { invalidEvidence.push(id || "<missing-id>") }
        }
        const invalidChecks = checks.filter((c: any) => !["PASS", "FAIL", "UNSUPPORTED"].includes(String(c.status).toUpperCase()) || !c.evidence || typeof c.evidence !== "object")
        const counts = {
          critical: findings.filter((f: any) => String(f.severity).toLowerCase() === "critical").length,
          high: findings.filter((f: any) => String(f.severity).toLowerCase() === "high").length,
          medium: findings.filter((f: any) => String(f.severity).toLowerCase() === "medium").length,
          low: findings.filter((f: any) => String(f.severity).toLowerCase() === "low").length,
        }
        const failedChecks = checks.filter((c: any) => String(c.status).toUpperCase() === "FAIL")
        const requiredUnsupported = checks.filter((c: any) => requiredCheckIds.includes(clean(c.id, 64)) && String(c.status).toUpperCase() !== "PASS")
        const invalidFindings = findings.filter((f: any) => !["critical", "high", "medium", "low"].includes(String(f.severity).toLowerCase()) || !String(f.description || "").trim())
        const status = counts.critical > 0 || counts.high > 0 || failedChecks.length > 0 || requiredUnsupported.length > 0 || missingChecks.length > 0 || duplicateChecks.length > 0 || unknownChecks.length > 0 || invalidChecks.length > 0 || invalidEvidence.length > 0 || invalidFindings.length > 0 ? "FAIL" : "PASS"

        const report = {
          sessionId: basename(run),
          scope,
          taskId: taskId ?? null,
          branch: scope === "unbound" ? null : branch,
          commitSha: scope === "unbound" ? null : commitSha,
          status,
          timestamp: new Date().toISOString(),
          checkedBy: { agent: callerAgent, sessionId: context.sessionID, model: callerInfo?.model ?? null, parentId: callerInfo?.parentID ?? null },
          severityCounts: counts,
          checkSummary: { total: checks.length, failed: failedChecks.length, missing: missingChecks, duplicate: duplicateChecks, unknown: unknownChecks, invalidEvidence, invalidFindings: invalidFindings.length, requiredUnsupported: requiredUnsupported.map((c: any) => clean(c.id, 64)) },
          checks: checks.map((c: any) => ({ id: clean(c.id, 64), status: String(c.status).toUpperCase(), required: requiredCheckIds.includes(clean(c.id, 64)) || c.required !== false, evidence: { path: clean(c.evidence?.path, 240), sha256: clean(c.evidence?.sha256, 64) }, limitation: c.limitation ? clean(c.limitation, 300) : null })),
          limitations: Array.isArray(input.limitations) ? input.limitations.map((x: any) => clean(x, 300)).slice(0, 40) : [],
          summary: input.summary ? clean(input.summary, 500) : "",
          findings: findings.map((f: any) => ({ id: clean(f.id || "", 32), severity: clean(f.severity, 16), location: clean(f.location || "", 120), description: clean(f.description, 300) })),
        }
        writeJson(auditFile, report)

        const stateFile = join(run, "state.json")
        let state = readJson<any>(stateFile, undefined)
        if (state) {
          if (status === "PASS" && scope !== "unbound") {
            const reportHash = fileSha256(auditFile)
            await withFileLock(stateFile, async () => {
              const latest = readJson<any>(stateFile, undefined)
              if (!latest || latest.mergeGateVersion !== 1) return
              const receipt = {
                scope,
                taskId: taskId ?? null,
                branch,
                commitSha,
                status: "PASS",
                path: relative(run, auditFile).replace(/\\\\/g, "/"),
                sha256: reportHash,
                checkedBy: callerAgent,
                actorSessionId: context.sessionID,
                timestamp: report.timestamp,
              }
              if (scope === "task") {
                latest.taskAuditReceipts = nullMap(latest.taskAuditReceipts)
                latest.taskAuditReceipts[taskId as string] = receipt
                latest.phase = "TASK_MERGE"
              } else {
                latest.runAuditReceipt = receipt
                latest.phase = "FINAL_MERGE"
              }
              latest.updatedAt = new Date().toISOString()
              writeJson(stateFile, latest)
              Object.assign(state, latest)
            })
          } else if (status === "FAIL") {
            for (const f of findings) {
              if (["critical", "high"].includes(String(f.severity).toLowerCase())) {
                const line = "- [security] " + clean(f.severity, 16).toUpperCase() + ": " + clean(f.description, 160) + (f.location ? " at " + clean(f.location, 64) : "") + "\n"
                appendFileSync(join(run, "pitfalls.md"), line)
              }
            }
            await withFileLock(stateFile, async () => {
              const latest = readJson<any>(stateFile, undefined)
              if (!latest) return
              latest.phase = "BLOCKED_BY_SECURITY"
              latest.updatedAt = new Date().toISOString()
              writeJson(stateFile, latest)
              Object.assign(state, latest)
            })
          } else if (scope === "unbound" && status === "PASS") {
            // Legacy unbound PASS is informational only; it cannot change phase or authorize a merge.
          }
        }

        await appendEvent(run, {
          event: "security_audit",
          sessionId: basename(run),
          to: status,
          agent: callerAgent,
          model: callerInfo?.model ?? null,
          parentId: callerInfo?.parentID ?? null,
          childSessionId: context.sessionID,
          phase: state?.phase ?? null,
        })

        if (status === "FAIL") {
          return {
            content: "SECURITY AUDIT FAILED (" + scope + "): " + counts.critical + " Critical, " + counts.high + " High, " + counts.medium + " Medium findings. Merge remains BLOCKED until remediated.\nReport saved to: " + auditFile,
            status: "FAIL",
            reportPath: auditFile,
          }
        }

        return {
          content: (scope === "task" ? "TASK SECURITY AUDIT PASSED for " + taskId + "; task is ready for Sentinel merge." : scope === "run" ? "RUN SECURITY AUDIT PASSED; Sentinel base is ready for final merge." : "UNBOUND SECURITY AUDIT PASSED; this legacy report does not authorize a merge.") + "\nReport saved to: " + auditFile,
          status: "PASS",
          reportPath: auditFile,
        }
      },
    })

    editor.add({
      name: "worktree",
      description: "Secure Teamwork worktree manager. Task merge requires authenticated Sentinel, verified_pass receipts, task-scoped audit bound to branch SHA, and merged dependencies. final_merge requires all task merge receipts, a run-scoped audit bound to Sentinel HEAD, and an unchanged clean original branch. Replays are idempotent.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          action: { type: "string", enum: ["setup", "diff", "merge", "resolve", "final_merge", "cleanup"] },
          role: { type: "string", enum: ["sentinel", "worker", "verifier"] },
          taskId: { type: "string" },
          commitMessage: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const resolved = resolveRun(root, input?.sessionId)
        if (resolved.error) return { content: resolved.error }
        const run = resolved.run as string
        const runId = basename(run)
        const action = clean(input.action, 24)
        const rawTaskId = input.taskId === undefined ? undefined : String(input.taskId)
        if (rawTaskId !== undefined && !isSafeTaskId(rawTaskId)) return { content: "refused: invalid task id " + clean(rawTaskId, 32) }
        const taskId = rawTaskId
        const mutating = ["setup", "merge", "resolve", "final_merge", "cleanup"].includes(action)
        const callerAgent = await deriveCallerAgent(ctx, run, context?.sessionID)
        if (mutating && callerAgent !== "team/sentinel") return { content: "Error: only the authenticated Sentinel session may perform worktree mutations." }
        const worktreesBaseResult = resolveWorktreesBase(root, process.env.TEAMWORK_WORKTREES_DIR)
        if (worktreesBaseResult.error) return { content: worktreesBaseResult.error }
        const worktreesBase = worktreesBaseResult.base as string
        const runWorktreesDir = join(worktreesBase, runId)
        const baseBranch = "teamwork/base-" + runId
        const sentinelDir = join(runWorktreesDir, "sentinel")
        const stateFile = join(run, "state.json")
        const planFile = join(run, "plan.dag.json")
        const execGit = (args: string[], cwd = root) => {
          try { return { stdout: execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }).trim(), code: 0, stderr: "" } }
          catch (e: any) { return { stdout: String(e.stdout ?? "").trim(), stderr: String(e.stderr ?? e.message ?? "").trim(), code: typeof e.status === "number" ? e.status : 1 } }
        }
        const isGit = execGit(["rev-parse", "--is-inside-work-tree"])
        if (isGit.code !== 0) return { content: "Skipped worktree operation: current directory is not a git repository." }
        const loadRun = () => ({ state: readJson<any>(stateFile, undefined), plan: readJson<any>(planFile, undefined) })
        const checkOriginalBaseline = (state: any) => {
          if (!state || state.mergeGateVersion !== 1) return "run lacks secure merge-gate metadata; create a new run before using merge actions."
          if (!state.originalClean || !state.originalBranch || !state.originalHead) return "run was not planned from a clean Git branch; final merge is disabled."
          try {
            const branch = gitText(root, ["branch", "--show-current"])
            const head = gitText(root, ["rev-parse", "HEAD"]).toLowerCase()
            const dirty = externalGitStatus(root, runId)
            if (branch !== state.originalBranch || head !== String(state.originalHead).toLowerCase() || dirty) return "original branch, HEAD, or clean working-tree baseline changed since planning."
          } catch { return "unable to verify original branch/HEAD baseline." }
          return null
        }
        const getTaskDef = (plan: any, id: string) => Array.isArray(plan?.tasks) ? plan.tasks.find((t: any) => t?.id === id) : undefined
        const getTaskBranch = (def: any, id: string) => clean(def?.branch || ("teamwork/" + runId + "-" + id), 120)
        const taskWorktreeDir = (id: string) => join(runWorktreesDir, id)

        if (action === "setup") {
          return await withFileLock(stateFile, async () => {
            const loaded = loadRun()
            const state = loaded.state
            const plan = loaded.plan
            if (!state || !Array.isArray(plan?.tasks)) return { content: "Error: missing valid plan/state for run." }
            const baselineError = checkOriginalBaseline(state)
            if (baselineError) return { content: "Error: " + baselineError }
            const role = clean(input.role || "worker", 16)
            if (!["sentinel", "worker", "verifier"].includes(role)) return { content: "Error: role must be sentinel, worker, or verifier." }
            if (role === "sentinel") {
              const escape = containmentError(runWorktreesDir, sentinelDir)
              if (escape) return { content: escape }
              const branchExists = execGit(["rev-parse", "--verify", baseBranch]).code === 0
              mkdirSync(dirname(sentinelDir), { recursive: true })
              if (existsSync(sentinelDir)) {
                const check = execGit(["rev-parse", "--is-inside-work-tree"], sentinelDir)
                if (check.code === 0) {
                  const actualBranch = execGit(["branch", "--show-current"], sentinelDir).stdout
                  if (actualBranch !== baseBranch) return { content: "Error: existing Sentinel worktree is on unexpected branch " + actualBranch }
                } else {
                  if (containmentError(runWorktreesDir, sentinelDir)) return { content: "Error: refusing unsafe Sentinel worktree cleanup." }
                  try { rmSync(sentinelDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
                  execGit(["worktree", "prune"])
                }
              }
              if (!existsSync(sentinelDir)) {
                const res = branchExists ? execGit(["worktree", "add", sentinelDir, baseBranch]) : execGit(["worktree", "add", "-b", baseBranch, sentinelDir, String(state.originalHead)])
                if (res.code !== 0) return { content: "Error creating Sentinel worktree: " + (res.stderr || res.stdout) }
              }
              return { content: "Sentinel worktree ready at " + sentinelDir + "\nBranch: " + baseBranch, worktreePath: sentinelDir, branch: baseBranch, baseBranch }
            }
            if (!taskId) return { content: "Error: taskId is required for worker/verifier setup." }
            const def = getTaskDef(plan, taskId)
            if (!def) return { content: "Error: task " + taskId + " is not in the run plan." }
            if (!existsSync(sentinelDir)) return { content: "Error: set up the Sentinel worktree before worker worktrees." }
            const sentinelActualBranch = execGit(["branch", "--show-current"], sentinelDir).stdout
            if (sentinelActualBranch !== baseBranch) return { content: "Error: Sentinel worktree is not on " + baseBranch }
            const deps = Array.isArray(def.dependsOn) ? def.dependsOn : []
            for (const dep of deps) {
              const depDef = getTaskDef(plan, dep)
              const depState = state.tasks?.[dep] || {}
              const depBranch = getTaskBranch(depDef, dep)
              const depSha = String(depState.executionReceipt?.commitSha || "").toLowerCase()
              if (depState.status !== "verified_pass" || !taskMergeReceiptValid(run, state, dep, depBranch, depSha)) return { content: "Error: dependency " + dep + " must be verified and merged before setting up " + taskId + "." }
            }
            const branch = getTaskBranch(def, taskId)
            const targetDir = taskWorktreeDir(taskId)
            if (role === "verifier") {
              if (!existsSync(targetDir) || execGit(["rev-parse", "--is-inside-work-tree"], targetDir).code !== 0) return { content: "Error: verifier must inspect the existing worker worktree; no worker worktree exists for " + taskId }
              return { content: "Verifier reuses the worker worktree at " + targetDir + "\nBranch: " + branch, worktreePath: targetDir, branch, baseBranch }
            }
            const escape = containmentError(runWorktreesDir, targetDir)
            if (escape) return { content: escape }
            mkdirSync(dirname(targetDir), { recursive: true })
            if (existsSync(targetDir)) {
              const check = execGit(["rev-parse", "--is-inside-work-tree"], targetDir)
              if (check.code === 0) {
                const actualBranch = execGit(["branch", "--show-current"], targetDir).stdout
                if (actualBranch !== branch) return { content: "Error: existing task worktree is on unexpected branch " + actualBranch }
                return { content: "Worker worktree already exists at " + targetDir + "\nBranch: " + branch, worktreePath: targetDir, branch, baseBranch }
              }
              if (containmentError(runWorktreesDir, targetDir)) return { content: "Error: refusing unsafe task worktree cleanup." }
              try { rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
              execGit(["worktree", "prune"])
            }
            const startPoint = execGit(["rev-parse", "HEAD"], sentinelDir).stdout
            const branchExists = execGit(["rev-parse", "--verify", branch]).code === 0
            const res = branchExists ? execGit(["worktree", "add", targetDir, branch]) : execGit(["worktree", "add", "-b", branch, targetDir, startPoint])
            if (res.code !== 0) return { content: "Error creating worker worktree: " + (res.stderr || res.stdout) }
            return { content: "Worker worktree ready at " + targetDir + "\nBranch: " + branch + "\nBase: " + startPoint, worktreePath: targetDir, branch, baseBranch: startPoint }
          })
        }

        if (action === "diff") {
          if (!taskId) return { content: "Error: taskId is required for diff." }
          const loaded = loadRun()
          const def = getTaskDef(loaded.plan, taskId)
          if (!def) return { content: "Error: task " + taskId + " is not in the run plan." }
          const branch = getTaskBranch(def, taskId)
          if (execGit(["rev-parse", "--verify", branch]).code !== 0) return { content: "Error: branch " + branch + " not found." }
          if (execGit(["rev-parse", "--verify", baseBranch]).code !== 0) return { content: "Error: Sentinel base branch " + baseBranch + " not found." }
          const diffRes = execGit(["diff", baseBranch + ".." + branch])
          const statRes = execGit(["diff", "--stat", baseBranch + ".." + branch])
          return { content: "Diff for " + taskId + " (" + baseBranch + ".." + branch + "):\n" + (statRes.stdout || "No changes.") + "\n\n" + diffRes.stdout, hasChanges: diffRes.stdout.length > 0, stat: statRes.stdout }
        }

        if (action === "merge") {
          if (!taskId) return { content: "Error: taskId is required for merge." }
          return await withFileLock(stateFile, async () => {
            const loaded = loadRun()
            const state = loaded.state
            const plan = loaded.plan
            if (!state || !Array.isArray(plan?.tasks) || state.mergeGateVersion !== 1) return { content: "Error: secure merge requires a new run with merge-gate metadata." }
            const def = getTaskDef(plan, taskId)
            if (!def) return { content: "Error: task " + taskId + " is not in the run plan." }
            const taskState = state.tasks?.[taskId] || {}
            if (taskState.status !== "verified_pass") return { content: "Error: task merge requires status verified_pass; current status is " + String(taskState.status || "pending") + "." }
            const branch = getTaskBranch(def, taskId)
            const execution = taskState.executionReceipt
            const verification = taskState.verificationReceipt
            const commitSha = String(execution?.commitSha || "").toLowerCase()
            if (execution?.branch !== branch || !/^[a-f0-9]{40,64}$/.test(commitSha) || verification?.commitSha !== commitSha || verification?.status !== "PASS") return { content: "Error: execution and verification receipts must agree on the task branch and commit SHA." }
            let branchHead = ""
            try { branchHead = gitText(root, ["rev-parse", "--verify", branch + "^{commit}"]).toLowerCase() } catch {}
            if (branchHead !== commitSha) return { content: "Error: task branch tip changed after verification; re-verify and re-audit the new SHA." }
            if (!auditReceiptValid(run, state, "task", taskId, branch, commitSha)) return { content: "Error: task-scoped security audit is missing, stale, or not bound to this exact branch SHA." }
            const deps = Array.isArray(def.dependsOn) ? def.dependsOn : []
            for (const dep of deps) {
              const depDef = getTaskDef(plan, dep)
              const depState = state.tasks?.[dep] || {}
              const depBranch = getTaskBranch(depDef, dep)
              const depSha = String(depState.executionReceipt?.commitSha || "").toLowerCase()
              if (depState.status !== "verified_pass" || !taskMergeReceiptValid(run, state, dep, depBranch, depSha)) return { content: "Error: dependency " + dep + " must have an accepted merge receipt before " + taskId + " can merge." }
            }
            if (!existsSync(sentinelDir)) return { content: "Error: Sentinel worktree is missing; setup must complete before task merge." }
            if (execGit(["branch", "--show-current"], sentinelDir).stdout !== baseBranch) return { content: "Error: Sentinel worktree is not on the expected base branch." }
            const sentinelDirty = execGit(["status", "--porcelain", "--untracked-files=all"], sentinelDir).stdout
            if (sentinelDirty) return { content: "Error: Sentinel worktree must be clean before merging a task." }
            const sentinelHeadBefore = execGit(["rev-parse", "HEAD"], sentinelDir).stdout.toLowerCase()
            const mergeBase = execGit(["merge-base", branch, baseBranch]).stdout.toLowerCase()
            if (!mergeBase || !gitIsAncestor(root, mergeBase, sentinelHeadBefore)) return { content: "Error: task branch does not descend from the current Sentinel history; rebase and re-verify before merge." }
            state.taskMergeReceipts = nullMap(state.taskMergeReceipts)
            const existingReceipt = state.taskMergeReceipts[taskId]
            if (existingReceipt) {
              if (taskMergeReceiptValid(run, state, taskId, branch, commitSha)) return { content: "Task " + taskId + " merge replay accepted; existing receipt is valid.", merged: true, idempotent: true, receipt: existingReceipt }
              return { content: "Error: existing task merge receipt is stale or mismatched; refusing a second terminal effect." }
            }
            if (gitIsAncestor(root, commitSha, sentinelHeadBefore)) {
              const recovered = { status: "MERGED", taskId, branch, commitSha, sentinelBranch: baseBranch, sentinelHeadBefore, sentinelHeadAfter: sentinelHeadBefore, auditSha256: state.taskAuditReceipts[taskId].sha256, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString(), recoveredAfterCrash: true }
              state.taskMergeReceipts[taskId] = recovered
              state.phase = "TASK_MERGE"
              state.updatedAt = new Date().toISOString()
              writeJson(stateFile, state)
              await appendEvent(run, { event: "task_merged", sessionId: runId, taskId, branch, commitSha, sentinelHead: sentinelHeadBefore, recoveredAfterCrash: true, agent: callerAgent, childSessionId: context?.sessionID ?? null })
              return { content: "Recovered task merge receipt after replay; task commit was already present in Sentinel base.", merged: true, idempotent: true, receipt: recovered }
            }
            const mergeRes = execGit(["merge", "--no-ff", branch, "-m", "Merge task " + taskId + " (" + branch + ")"], sentinelDir)
            if (mergeRes.code !== 0) {
              const output = (mergeRes.stdout || "") + "\n" + (mergeRes.stderr || "")
              const conflictingFiles = output.split("\n").filter((line) => line.includes("CONFLICT")).map((line) => clean(line.replace(/CONFLICT\s*\([^)]*\):\s*/, ""), 120))
              const oursDiff = execGit(["diff", baseBranch + "..." + branch], sentinelDir).stdout
              const theirsDiff = execGit(["diff", branch + "..." + baseBranch], sentinelDir).stdout
              execGit(["merge", "--abort"], sentinelDir)
              const synDir = join(run, "synthesis")
              mkdirSync(synDir, { recursive: true })
              const conflictFile = join(synDir, "conflict-" + taskId + ".json")
              const conflictArtifact = { taskId, sessionId: runId, baseBranch, incomingBranch: branch, commitSha, auditSha256: state.taskAuditReceipts[taskId].sha256, sentinelHeadBefore, conflictingFiles, diffOurs: oursDiff.slice(0, 10000), diffTheirs: theirsDiff.slice(0, 10000), timestamp: new Date().toISOString() }
              writeJson(conflictFile, conflictArtifact)
              return { content: "MERGE CONFLICT for task " + taskId + ": " + (conflictingFiles.join("\n") || output) + "\nConflict evidence: " + conflictFile + ". Sentinel must resolve this exact audited task before calling action=resolve.", conflict: true, conflictArtifact: conflictFile, conflictingFiles, output }
            }
            const sentinelHeadAfter = execGit(["rev-parse", "HEAD"], sentinelDir).stdout.toLowerCase()
            if (!gitIsAncestor(root, commitSha, sentinelHeadAfter)) return { content: "Error: Git merge returned success but the audited task commit is not an ancestor of Sentinel HEAD; no receipt written." }
            const receipt = { status: "MERGED", taskId, branch, commitSha, sentinelBranch: baseBranch, sentinelHeadBefore, sentinelHeadAfter, auditSha256: state.taskAuditReceipts[taskId].sha256, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString() }
            state.taskMergeReceipts[taskId] = receipt
            state.phase = "TASK_MERGE"
            state.updatedAt = new Date().toISOString()
            writeJson(stateFile, state)
            await appendEvent(run, { event: "task_merged", sessionId: runId, taskId, branch, commitSha, sentinelHead: sentinelHeadAfter, agent: callerAgent, childSessionId: context?.sessionID ?? null })
            return { content: "Successfully merged audited task " + taskId + " into Sentinel base.", conflict: false, merged: true, receipt }
          })
        }

        if (action === "resolve") {
          if (!taskId) return { content: "Error: taskId is required for resolve." }
          return await withFileLock(stateFile, async () => {
            const loaded = loadRun()
            const state = loaded.state
            const plan = loaded.plan
            if (!state || !Array.isArray(plan?.tasks) || state.mergeGateVersion !== 1) return { content: "Error: secure conflict resolution requires merge-gate metadata." }
            const def = getTaskDef(plan, taskId)
            const taskState = state.tasks?.[taskId] || {}
            const branch = getTaskBranch(def, taskId)
            const commitSha = String(taskState.executionReceipt?.commitSha || "").toLowerCase()
            if (!def || taskState.status !== "verified_pass" || !auditReceiptValid(run, state, "task", taskId, branch, commitSha)) return { content: "Error: conflict resolution requires a verified task and current task-scoped audit receipt." }
            const currentReceipt = state.taskMergeReceipts?.[taskId]
            if (currentReceipt && taskMergeReceiptValid(run, state, taskId, branch, commitSha)) return { content: "Conflict resolution replay accepted; task already has a valid merge receipt.", merged: true, idempotent: true, receipt: currentReceipt }
            if (currentReceipt) return { content: "Error: existing task merge receipt is stale; refusing another terminal effect." }
            let currentTaskHead = ""
            try { currentTaskHead = gitText(root, ["rev-parse", "--verify", branch + "^{commit}"]).toLowerCase() } catch {}
            if (currentTaskHead !== commitSha) return { content: "Error: task branch changed after audit; re-verify and re-audit before conflict resolution." }
            const conflictFile = join(run, "synthesis", "conflict-" + taskId + ".json")
            try { refuseSymlink(conflictFile) } catch { return { content: "Error: conflict artifact path is unsafe." } }
            const conflict = readJson<any>(conflictFile, undefined)
            if (!conflict || conflict.taskId !== taskId || conflict.incomingBranch !== branch || conflict.commitSha !== commitSha || conflict.auditSha256 !== state.taskAuditReceipts?.[taskId]?.sha256) return { content: "Error: no matching conflict artifact for the current audited task attempt." }
            if (!existsSync(sentinelDir) || execGit(["branch", "--show-current"], sentinelDir).stdout !== baseBranch) return { content: "Error: Sentinel worktree is missing or on the wrong branch." }
            const currentSentinelHead = execGit(["rev-parse", "HEAD"], sentinelDir).stdout.toLowerCase()
            if (currentSentinelHead !== String(conflict.sentinelHeadBefore).toLowerCase()) return { content: "Error: Sentinel base changed since conflict capture; regenerate conflict evidence before resolving." }
            const statusRes = execGit(["status", "--porcelain", "--untracked-files=all"], sentinelDir)
            if (!statusRes.stdout) return { content: "Error: no conflict-resolution changes are present in Sentinel worktree." }
            execGit(["add", "-A"], sentinelDir)
            const commitMsg = clean(input.commitMessage || ("Resolve merge conflict for task " + taskId), 200)
            const commitRes = execGit(["commit", "-m", commitMsg], sentinelDir)
            if (commitRes.code !== 0) return { content: "Error committing conflict resolution: " + (commitRes.stderr || commitRes.stdout) }
            const resolutionCommitSha = execGit(["rev-parse", "HEAD"], sentinelDir).stdout.toLowerCase()
            const receipt = { status: "MERGED", taskId, branch, commitSha, sentinelBranch: baseBranch, sentinelHeadBefore: conflict.sentinelHeadBefore, sentinelHeadAfter: resolutionCommitSha, resolutionCommitSha, auditSha256: state.taskAuditReceipts[taskId].sha256, conflictArtifact: conflictFile, resolved: true, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString() }
            state.taskMergeReceipts = nullMap(state.taskMergeReceipts)
            state.taskMergeReceipts[taskId] = receipt
            state.phase = "TASK_MERGE"
            state.updatedAt = new Date().toISOString()
            writeJson(stateFile, state)
            await appendEvent(run, { event: "task_merged", sessionId: runId, taskId, branch, commitSha, resolutionCommitSha, sentinelHead: resolutionCommitSha, resolved: true, agent: callerAgent, childSessionId: context?.sessionID ?? null })
            return { content: "Accepted Sentinel conflict resolution for audited task " + taskId + ".", resolved: true, merged: true, receipt }
          })
        }

        if (action === "final_merge") {
          return await withFileLock(stateFile, async () => {
            const loaded = loadRun()
            const state = loaded.state
            const plan = loaded.plan
            if (!state || !Array.isArray(plan?.tasks) || state.mergeGateVersion !== 1) return { content: "Error: final merge requires a new run with merge-gate metadata." }
            if (!state.originalClean || !state.originalBranch || !state.originalHead) return { content: "FINAL_MERGE_BLOCKED: run was not planned from a clean Git branch." }
            if (!existsSync(sentinelDir) || execGit(["branch", "--show-current"], sentinelDir).stdout !== baseBranch) return { content: "Error: Sentinel worktree is missing or on the wrong branch." }
            const sentinelDirty = execGit(["status", "--porcelain", "--untracked-files=all"], sentinelDir).stdout
            if (sentinelDirty) return { content: "Error: Sentinel worktree must be clean before final merge." }
            const sentinelHead = execGit(["rev-parse", "HEAD"], sentinelDir).stdout.toLowerCase()
            for (const def of plan.tasks) {
              const taskState = state.tasks?.[def.id] || {}
              const branch = getTaskBranch(def, def.id)
              const commitSha = String(taskState.executionReceipt?.commitSha || "").toLowerCase()
              if (taskState.status !== "verified_pass" || !taskMergeReceiptValid(run, state, def.id, branch, commitSha)) return { content: "Error: final merge requires an accepted task merge receipt for " + def.id + "." }
            }
            if (!auditReceiptValid(run, state, "run", undefined, baseBranch, sentinelHead)) return { content: "Error: final merge requires a PASS run-scoped security audit bound to the current Sentinel HEAD." }
            const rootBranch = execGit(["branch", "--show-current"]).stdout
            const rootHead = execGit(["rev-parse", "HEAD"]).stdout.toLowerCase()
            const rootDirty = externalGitStatus(root, runId)
            const finalReceipt = state.finalMergeReceipt
            if (finalReceipt) {
              if (finalReceipt.status === "MERGED" && finalReceipt.originalBranch === state.originalBranch && finalReceipt.originalHead === state.originalHead && finalReceipt.sentinelBranch === baseBranch && finalReceipt.sentinelHead === sentinelHead && rootBranch === state.originalBranch && rootHead === String(finalReceipt.mergedHead || "").toLowerCase() && !rootDirty && gitIsAncestor(root, sentinelHead, rootHead)) return { content: "Final merge replay accepted; original branch already contains the audited Sentinel result.", merged: true, idempotent: true, receipt: finalReceipt }
              return { content: "Error: existing final merge receipt is stale or the original branch changed; refusing another terminal effect." }
            }
            if (rootHead !== String(state.originalHead).toLowerCase()) {
              const parents = execGit(["rev-list", "--parents", "-n", "1", rootHead]).stdout.split(/\s+/).slice(1)
              const subject = execGit(["log", "-1", "--format=%s", rootHead]).stdout
              if (rootBranch === state.originalBranch && !rootDirty && subject === ("Merge Teamwork run " + runId) && parents.includes(String(state.originalHead).toLowerCase()) && parents.includes(sentinelHead)) {
                const recovered = { status: "MERGED", originalBranch: state.originalBranch, originalHead: state.originalHead, sentinelBranch: baseBranch, sentinelHead, mergedHead: rootHead, auditSha256: state.runAuditReceipt.sha256, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString(), recoveredAfterCrash: true }
                state.finalMergeReceipt = recovered
                state.phase = "DONE"
                state.updatedAt = new Date().toISOString()
                writeJson(stateFile, state)
                await appendEvent(run, { event: "run_final_merged", sessionId: runId, sentinelHead, mergedHead: rootHead, recoveredAfterCrash: true, agent: callerAgent, childSessionId: context?.sessionID ?? null })
                return { content: "Recovered final merge receipt after replay; the exact Teamwork merge commit is already HEAD.", merged: true, idempotent: true, receipt: recovered }
              }
              return { content: "Error: original branch HEAD changed since planning; refusing final merge." }
            }
            if (rootBranch !== state.originalBranch || rootDirty) return { content: "Error: original branch must remain unchanged and clean before final merge." }
            if (sentinelHead === String(state.originalHead).toLowerCase()) {
              const noOpReceipt = { status: "MERGED", originalBranch: state.originalBranch, originalHead: state.originalHead, sentinelBranch: baseBranch, sentinelHead, mergedHead: rootHead, auditSha256: state.runAuditReceipt.sha256, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString(), noOp: true }
              state.finalMergeReceipt = noOpReceipt
              state.phase = "DONE"
              state.updatedAt = new Date().toISOString()
              writeJson(stateFile, state)
              await appendEvent(run, { event: "run_final_merged", sessionId: runId, sentinelHead, mergedHead: rootHead, noOp: true, agent: callerAgent, childSessionId: context?.sessionID ?? null })
              return { content: "Final merge accepted as a no-op; Sentinel base matches the unchanged original HEAD.", merged: true, receipt: noOpReceipt }
            }
            const mergeRes = execGit(["merge", "--no-ff", baseBranch, "-m", "Merge Teamwork run " + runId], root)
            if (mergeRes.code !== 0) {
              const output = (mergeRes.stdout || "") + "\n" + (mergeRes.stderr || "")
              const conflictingFiles = output.split("\n").filter((line) => line.includes("CONFLICT")).map((line) => clean(line.replace(/CONFLICT\s*\([^)]*\):\s*/, ""), 120))
              execGit(["merge", "--abort"], root)
              const synDir = join(run, "synthesis")
              mkdirSync(synDir, { recursive: true })
              const conflictFile = join(synDir, "final-merge-conflict.json")
              writeJson(conflictFile, { sessionId: runId, originalBranch: state.originalBranch, originalHead: state.originalHead, sentinelBranch: baseBranch, sentinelHead, conflictingFiles, output: output.slice(0, 10000), timestamp: new Date().toISOString() })
              return { content: "FINAL MERGE CONFLICT: " + (conflictingFiles.join("\n") || output) + "\nConflict evidence: " + conflictFile, conflict: true, conflictArtifact: conflictFile, conflictingFiles }
            }
            const mergedHead = execGit(["rev-parse", "HEAD"], root).stdout.toLowerCase()
            if (!gitIsAncestor(root, sentinelHead, mergedHead)) return { content: "Error: final merge command succeeded but Sentinel HEAD is not an ancestor of the result; no receipt written." }
            const receipt = { status: "MERGED", originalBranch: state.originalBranch, originalHead: state.originalHead, sentinelBranch: baseBranch, sentinelHead, mergedHead, auditSha256: state.runAuditReceipt.sha256, actorSessionId: context?.sessionID ?? null, mergedAt: new Date().toISOString() }
            state.finalMergeReceipt = receipt
            state.phase = "DONE"
            state.updatedAt = new Date().toISOString()
            writeJson(stateFile, state)
            await appendEvent(run, { event: "run_final_merged", sessionId: runId, sentinelHead, mergedHead, agent: callerAgent, childSessionId: context?.sessionID ?? null })
            return { content: "Successfully merged the audited Sentinel base into the unchanged original branch.", merged: true, receipt }
          })
        }

        if (action === "cleanup") {
          return await withFileLock(stateFile, async () => {
            const state = readJson<any>(stateFile, undefined)
            if (!state?.finalMergeReceipt || state.finalMergeReceipt.status !== "MERGED") return { content: "Error: cleanup is blocked until final_merge has an accepted receipt." }
            const currentBranch = execGit(["branch", "--show-current"]).stdout
            const currentHead = execGit(["rev-parse", "HEAD"]).stdout.toLowerCase()
            if (currentBranch !== state.originalBranch || currentHead !== String(state.finalMergeReceipt.mergedHead || "").toLowerCase() || gitText(root, ["rev-parse", "--verify", baseBranch + "^{commit}"]).toLowerCase() !== String(state.finalMergeReceipt.sentinelHead || "").toLowerCase() || externalGitStatus(root, runId)) return { content: "Error: cleanup requires the original branch and Sentinel base to remain at the accepted clean final merge." }
            if (existsSync(runWorktreesDir)) {
              const escape = containmentError(worktreesBase, runWorktreesDir)
              if (escape) return { content: escape }
              for (const entry of readdirSync(runWorktreesDir)) {
                const target = join(runWorktreesDir, entry)
                const targetEscape = containmentError(runWorktreesDir, target)
                if (targetEscape) return { content: targetEscape }
                if (execGit(["rev-parse", "--is-inside-work-tree"], target).code === 0) execGit(["worktree", "remove", "--force", target])
                else { try { rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {} }
              }
              execGit(["worktree", "prune"])
            }
            return { content: "Cleaned up worktrees for accepted run " + runId + "; run receipts and audit evidence were preserved.", cleaned: true }
          })
        }

        return { content: "Error: unknown action " + action + ". Allowed: setup | diff | merge | resolve | final_merge | cleanup" }
      },
    })
  })
}

export async function registerTeamworkHooks(ctx: any, root: string) {
  // Fail-closed: if the permission API is unavailable we refuse to load rather
  // than silently dropping the read-only guardrail.
  if (typeof ctx?.permission?.hook !== "function") {
    throw new Error("teamwork: permission API unavailable — refusing to load without the read-only guardrail")
  }

  // Read-only guarantee for critic/verifier/security-auditor agents, enforced in code.
  await ctx.permission.hook("evaluate", (event: any) => {
    const deny = READ_ONLY_ACTIONS[event.agent]
    if (deny && deny.has(event.action)) {
      event.effect = "deny"
      event.message = `${event.agent} is restricted during a Teamwork run (${event.action} denied).`
      return
    }

    // Network constraint enforcement for worker/verifier
    if (event.action === "webfetch" && (event.agent === "team/worker" || event.agent === "team/verifier")) {
      const { run } = resolveRun(root)
      if (run) {
        try {
          const specPath = join(run, "prompt_draft.md")
          if (existsSync(specPath)) {
            const specText = readFileSync(specPath, "utf8")
            if (/network:\s*["']?denied["']?/i.test(specText)) {
              event.effect = "deny"
              event.message = "Network access is denied by run spec constraints."
            }
          }
        } catch {}
      }
    }
  })

  // Inject the active run's (sanitised) state into every team agent's context.
  await ctx.session?.hook?.("context", (event: any) => {
    if (typeof event.agent === "string" && event.agent.startsWith("team/")) {
      const text = describeRun(root)
      if (text) event.system.push({ type: "text", text })
    }
  })
}
