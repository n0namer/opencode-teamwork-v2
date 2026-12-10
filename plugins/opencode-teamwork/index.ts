// opencode-teamwork — V2 port
//
// Original package: opencode-teamwork@0.2.1 (V1 plugin API)
// Ported to the OpenCode V2 plugin API (see https://opencode.ai/v2/docs/build/plugins).
//
// What changed vs the V1 plugin:
//   * Default export is now an object definition `{ id, setup }` instead of the
//     V1 async plugin function returning a `config` hook.
//   * Agent registration moved OUT of the plugin. The V2 AgentEditor has no
//     `add`, so plugins cannot create agents. The 10 `team/*` agents are
//     installed as markdown files under ~/.config/opencode/agents/team/.
//   * Commands are still registered by the plugin, via ctx.command.transform,
//     which is the V2 replacement for the V1 `config` hook's command injection.
//   * Command templates no longer use `{{ ... }}` handlebars (unsupported in V2)
//     and rely on `$ARGUMENTS` substitution.
//
// Deliberately dependency-free at runtime: no import of @opencode/plugin so the
// loader never has to resolve node_modules for this file. The object shape below
// is exactly what Plugin.define({ id, setup }) produces.

import { registerTeamworkTools, registerTeamworkHooks } from "./tools.ts"

type CommandSpec = {
  name: string
  description: string
  agent: string
  template: string
}

const COMMANDS: CommandSpec[] = [
  {
    name: "teamwork",
    description:
      "Sentinel — main dispatcher. Loads the spec, creates secure merge-gated worktrees, builds the DAG, dispatches workers and verifiers, reconciles, runs task/run security audits, and integrates only through receipt-checked final_merge.",
    agent: "team/sentinel",
    template: `$ARGUMENTS

Look in \`.opencode/teamwork/\` for a recent \`prompt_draft.md\`. If you find one, ask the user to confirm the session ID. If not, ask 1-2 short questions to pick the topology, then either run the crafter (via /teamwork-craft) or inline the answers and proceed.

Then:

0. Budget preflight: call \`teamwork_budget\`. If console-credit budgeting applies (opencode/ models + opencode_console connected), read usage and ask the user whether to use the full or partial amount; pass only that explicit amount to \`teamwork_plan\` with \`budgetSource: "credits"\`. Otherwise omit \`budgetUsd\` unless the user or approved project policy supplied a numeric budget. There is no default numeric budget cap.
1. Load the spec and call \`teamwork_plan\` to create the run and obtain the canonical \`SESSION_ID\`. Never use a session id read from a file. Then call \`teamwork_worktree\` with action=setup, role=sentinel. Do not run \`git worktree\` manually. If the root is not a Git repo or was not clean at planning time, stop before dispatch and report that integration is blocked.
2. Build the task DAG with \`teamwork_plan\`, setting \`maxConcurrentWorkers: 5\` initially. The plan is the dependency source of truth; \`teamwork_next\` enforces the available worker slots.
3. Dispatch up to \`workerCapacity.available\` ready workers in parallel. Before each launch, Sentinel calls \`teamwork_worktree\` with action=setup, role=worker, taskId=<id>; pass the returned exact branch and worktree path to that worker. Each worker gets its own scoped \`spec.json\` with canonical run ID, task ID, round, branch, worktree path, base branch, acceptance criteria, local checks, and \`runDir\`. The worker records \`worker_active\` and \`worker_done\` with its execution receipt.
4. Reconcile and refill immediately after each worker completion: call \`teamwork_cost\`, then \`teamwork_next\`; dispatch the newly returned ready task(s) without waiting for the rest of the batch. After each launch, call \`teamwork_next\` for live \`workerSessions\` readback. Count only distinct live child session IDs with the expected agent role.
5. Keep \`maxConcurrentWorkers\` at the active project cap (Vacancy Radar currently 5). Do not request a higher cap unless the user explicitly authorizes it and project policy is updated.
6. Dispatch verifiers against each worker diff in the existing worker worktree (read-only; no second checkout). The verifier calls \`teamwork_task_update\` for \`verifier_active\`, writes \`runDir/verify/<taskId>-round-<round>.json\` with taskId, round, commitSha, status, passedChecks, totalChecks, fatalFindings, and checks, then submits \`verified_pass\` or \`verified_fail\` with the matching verification receipt and feedback.
7. If FAIL, send the verifier's \`feedback_for_worker.md\` back to the worker for the next round. Loop until PASS, maxRounds, or budget exhausted.
8. After each \`verified_pass\`, call \`teamwork_next\`. For every \`readyForTaskAudit\` item, dispatch \`@team/security-auditor\` with scope=task, taskId, exact branch, and exact commitSha. Only after a PASS receipt bound to that SHA may Sentinel call \`teamwork_worktree\` with action=merge. Never use shell/manual \`git merge\`. Dependent tasks are dispatchable only after their dependency merge receipts are accepted.
9. After every task has an accepted merge receipt, dispatch \`@team/security-auditor\` with scope=run, branch=\`teamwork/base-$SESSION_ID\`, and the exact current Sentinel HEAD as commitSha. On PASS, Sentinel calls \`teamwork_worktree\` with action=final_merge. This is the only supported path into the original branch. Do not clean up worktrees before the final merge receipt is accepted.
10. Only after final_merge succeeds, spawn a \`team/verifier\` agent to independently verify the integrated result against the spec acceptance criteria; write its report to \`.opencode/teamwork/$SESSION_ID/verify/final.json\`.

Hard caps (override in the spec if the user asks):
- 4 rounds per task (6 for proof, 1 for small-focused, 24h for massive-proof)
- Budget: use only explicitly approved values or user-approved console credits. If no numeric budget is supplied, leave the cap unset and track actual spend; do not invent a default USD cap.

When done, write \`.opencode/teamwork/<session-id>/final.md\` and present. Tell the user:
- Which topology you chose
- How many rounds each task took
- Total cost (estimated)
- Path to the final artifact
- Any unresolved verification reports`,
  },
  {
    name: "teamwork-craft",
    description:
      "Phase-1 prompt crafter. Runs the 9-step elicitation flow before a Teamwork run, produces prompt_draft.md. Use for any hard problem where you want a falsifiable spec before dispatching agents.",
    agent: "team/crafter",
    template: `$ARGUMENTS

The user wants to run a Teamwork session. Before dispatching agents, you need a spec.

Run the 9-step elicitation flow:

1. Elicit project idea (1-2 declarative sentences)
2. Identify ambiguity + scale (small-focused / iterative-coding / distributed-coding / proof / massive-proof / document-review)
3. Determine integrity mode (development / demo / benchmark)
4. Draft requirements $R_1 \\dots R_N$ (2-5 behavior-focused)
5. Design verification (forcing function — what makes the verifier say PASS)
6. Set acceptance criteria (markdown checkboxes for each $R_i$)
7. Configure model allocation (preset: anthropic/team/google/openai/free — or \`custom\` for per-role)
8. Set working directory
9. Assemble + validate (run the anti-pattern checks)

Save the spec to \`.opencode/teamwork/<session-id>/prompt_draft.md\`.

When the spec is approved by the user, they can run \`/teamwork <session-id>\` to dispatch the Sentinel.

If the user just wants speed, tell them: "Run \`/teamwork\` with your prompt. The Sentinel will ask the same 9 questions in compressed form. The wizard is the right tool for multi-hour / multi-day problems."`,
  },

]

// Best-effort self-heal: when this file is loaded from the published npm
// package (rather than a hand-vendored copy) make sure the `team/*` agent
// markdown files exist in the OpenCode config directory. Only files that are
// completely missing are created; existing agents are never rewritten, so a
// user's model choices from `opencode-teamwork init` are preserved. When the
// plugin is vendored without the new package layout the import fails and this
// quietly does nothing.
async function ensureAgentsInstalled() {
  try {
    const lib = await import("../../lib/team.mjs")
    const { fileURLToPath } = await import("node:url")
    lib.ensureAgents({ packageRoot: fileURLToPath(new URL("../../", import.meta.url)) })
  } catch {
    // Vendored copy without lib/, or filesystem not writable. Not fatal.
  }
}

export default {
  id: "opencode-teamwork",
  async setup(ctx: any) {
    await ensureAgentsInstalled()
    const root = (ctx?.location?.directory as string) || process.cwd()
    await registerTeamworkTools(ctx, root)
    await registerTeamworkHooks(ctx, root)
    await ctx.command.transform((editor: any) => {
      for (const cmd of COMMANDS) {
        editor.add({
          name: cmd.name,
          description: cmd.description,
          execute: async ({ sessionID, prompt, delivery }: any) => {
            // V1 commands selected an agent via frontmatter; V2 plugin commands
            // must switch the session agent explicitly.
            await ctx.session.switchAgent({ sessionID, agent: cmd.agent })
            const args = typeof prompt?.text === "string" ? prompt.text : ""
            const text = cmd.template.split("$ARGUMENTS").join(args)
            await ctx.session.prompt({ ...prompt, sessionID, text, delivery })
          },
        })
      }
    })
  },
}
