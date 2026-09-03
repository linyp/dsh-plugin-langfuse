/**
 * Minimal package-level Loader fixture, replacing the removed agent-spine
 * demo. Adapters, the shell executor, persistence, and telemetry remain
 * explicit rows in the fixture YAML. No workspace instructions or skills
 * are loaded into the deterministic mock model's context.
 */

import type { Context } from '@deepseek-ai/cordis'
import AgentLoop, { type Config as AgentLoopConfig } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'

export const name = 'langfuse-test-agent-loop'

/** Fixture-owned inputs forwarded to the real Harness services. */
export interface Config {
  agents: AgentLoopConfig['agents']
  persona?: string
}

/** Mount the core loop and foreground bash tool under the Loader-owned context. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await ctx.plugin(SessionProjectionRegistry)
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { persona: config.persona ?? '' },
  })
  await ctx.plugin(SessionTitleService, {
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
    maxTitleBytes: 80,
  })
  await ctx.plugin(ShellEnv)
  await ctx.plugin(ToolBash, { enableRunInBackground: false })
  await ctx.plugin(AgentLoop, { agents: config.agents })
}
