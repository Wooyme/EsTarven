import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { TarvenHostRuntime } from '../agents/base.ts';

/**
 * Create the single workflow tool exposed to `CoCreationAgent`.
 *
 * Per User Decision A3, `CoCreationAgent` directly maintains `WORLD.md`, `PROTAGONIST.md`,
 * `DIRECTION.md`, `OPENING.md`, and initial `subjects/*.md` in its `cwd` (`games/<gameId>/world/`)
 * using DSH built-in file tools, and invokes `complete_co_creation` only after the player confirms.
 */
export function createCompleteCoCreationTool(runtime: () => TarvenHostRuntime): ToolDefinition {
  return defineTool({
    name: 'complete_co_creation',
    description:
      '在玩家已明确确认世界环境（WORLD.md）、玩家角色姓名与设定（PROTAGONIST.md）以及开篇情境（OPENING.md）后调用，归档共创设定并创建第一章。共创会话内不得直接开始演绎第一幕正文。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute(_args: Record<string, never>, exec: any) {
      const host = runtime();
      const sessionId: string | undefined = exec?.agent?.session?.id ?? exec?.agent?.id;
      if (!sessionId) {
        throw new Error('缺少当前共创会话标识');
      }
      const binding = host.resolveSession(sessionId);
      if (binding.isSummarySession || binding.isWishAssistant) {
        throw new Error('请在开篇共创会话中完成设定');
      }
      const { game, chapter } = host.workspace.confirmCoCreation(binding.gameId);
      return JSON.stringify({
        ok: true,
        gameId: game.gameId,
        title: game.title,
        phase: game.phase,
        firstChapterId: chapter.id,
        firstChapterTitle: chapter.title,
        notice: '共创设定已归档完成。请简短告知玩家点击下方「开启第一幕」进入正式故事会话，不要在当前共创会话中生成第一幕正文。',
      });
    },
  });
}

export function createCoCreationTools(runtime: () => TarvenHostRuntime): ToolDefinition[] {
  return [createCompleteCoCreationTool(runtime)];
}
