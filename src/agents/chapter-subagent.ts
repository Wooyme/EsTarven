import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-api-session-controller';

export async function resolveStoryParent(ctx: Context, id?: string): Promise<Agent> {
  if (!id) throw new Error('当前章节尚未绑定对话会话');
  const result = await ctx.sessionController.resolveAgent(SessionId(id));
  if ('error' in result) throw result.error;
  return result.agent;
}

/** Resolve a continuable child from the owning Story session. */
export function boundChapterChild(
  ctx: Context, parent: Agent, id: string | undefined,
): SessionId | undefined {
  if (!id) return undefined;
  const catalog = ctx.sessionProjections.snapshot(parent.session, ['subagentCatalog']).values.subagentCatalog;
  if (!catalog) throw new Error('无法读取章节的子会话目录');
  if (catalog.some(child => child.id === id && child.mode === 'continuable')) return SessionId(id);

  throw new Error('当前会话未登记为本章可继续的子会话');
}
