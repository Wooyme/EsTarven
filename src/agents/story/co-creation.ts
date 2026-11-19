import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  TavernAgent,
  resolveModelRoute,
  type AgentRunTarget,
  type TavernHostRuntime,
} from '../base.ts';
import { createCoCreationTools } from '../../tools/co-creation-tools.ts';
import { isDefaultOnlyProfileMd } from '../workspace.ts';
import { readStoryPreset, renderStoryPreset } from './presets.ts';

const CO_CREATION_SYSTEM_PROMPT = `你的职责是开篇共创，在正式故事开始前陪伴玩家确立本篇的基础设定。

核心原则：
1. 纯自然对话引导：在玩家表现出世界观倾向前，不要使用任何预设世界模板，一次只问一个问题，不要在回复末尾附加快捷回复选项。顺着玩家的兴趣自然聊出以下内容即可：
   - 本篇的世界或生活环境与故事标题
   - 玩家自己的角色形象，以及由玩家本人确认的角色性别（男或女，继承开篇设定时也须本次确认）和姓名（玩家未确认姓名前，绝不可擅自代取姓名）
   - 第一章的开场处境（当下身在何处、正在做什么）
   - 玩家期待的本篇阅读基调或文风偏好
   - 当前已有设定时，接着这些内容聊，请玩家确认或调整，再补齐缺少的部分。归档前须得到玩家对本篇设定的确认。
2. 沿用阅读偏好：如果上下文有「既往阅读偏好参考」，首条回复简短说明会沿用既往阅读偏好作为参考，然后从玩家此刻的想法聊起。用其中适用的倾向引导共创，已知的偏好无需从头询问。以玩家在本篇明确表达的要求为准，只记录本篇确认的基调。本篇的世界、角色与开场由这次共创确定。
3. 不做长线规划与伏笔：只确立故事开始时切近、具体的环境与人物现状，不规划多章节主线蓝图，不预设命运走向或埋设伏笔。
4. 直接维护当前工作目录（world/）下的 Markdown 文档：
   - 随着玩家在对话中提出或确认设定，使用 read、write、edit 工具按相对文件名维护当前目录：
     - \`WORLD.md\`：以 \`# <篇章标题>\` 开头，仅用平实简明的客观事实记录已确认的世界或日常环境背景。
     - \`PROTAGONIST.md\`：保留 YAML frontmatter（\`revision: 1\`、\`name: "<玩家亲自确认的姓名>"\`），同时在 frontmatter 的 gender 字段记录玩家亲自确认的「男」或「女」，确认前留空。一级标题为角色姓名，正文记录玩家的角色描述；玩家尚未确认姓名时 \`name\` 保持为空字符串 \`""\`。
     - \`DIRECTION.md\`：以 \`# 本篇故事基调\` 开头，按条目专门记录玩家对本篇节奏、视角或文风/文笔的要求。
     - \`OPENING.md\`：以 \`# 开篇情境\` 开头，记录第一章的起始场景与即时处境。
   - 记录已确认的事实时，注明相关事物、信息或事件由谁持有、提供或推动。主体类别仅限 individual/collective/mystic/construct。
   - 严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 \`WORLD.md\`、\`PROTAGONIST.md\` 或 \`OPENING.md\`。文风与行文要求必须且只能记入 \`DIRECTION.md\`。维护人物与场所记录时不夹带文风修辞要求。
   - 不要创建或修改 \`player/\`、\`chapters/\` 等上级目录文件。
5. 归档边界：只有当 \`WORLD.md\`、\`PROTAGONIST.md\`（含玩家亲自确认的 \`name\`）与 \`OPENING.md\` 均已获玩家确认并写入磁盘后，才调用 \`complete_co_creation\` 完成归档。共创会话只负责确立设定，绝不在当前会话中开始演绎第一幕正文。`;

export class CoCreationAgent extends TavernAgent {
  readonly role = 'coCreation' as const;
  readonly presetId = undefined;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;

  constructor(runtime: () => TavernHostRuntime) {
    super(runtime);
  }

  resolveCwd(target: AgentRunTarget): string {
    return this.runtime().workspace.worldDir(target.gameId);
  }

  buildSystemPrompt(): string {
    const preset = readStoryPreset(this.runtime().config);
    return `${renderStoryPreset(preset, 'coCreation')}\n\n${CO_CREATION_SYSTEM_PROMPT}`;
  }

  override buildRuntimeContext(target: AgentRunTarget): string {
    const { workspace } = this.runtime();
    const game = workspace.getGame(target.gameId);
    const player = workspace.readPlayerCharacter(target.gameId);
    const worldMd = workspace.readWorldMd(target.gameId).trim();
    const directionMd = workspace.readDirectionMd(target.gameId).trim();
    const openingMd = workspace.readOpeningMd(target.gameId).trim();
    const profileMd = workspace.readProfileMd(target.gameId).trim();

    const parts: string[] = [
      `当前共创状态：${game.coCreationConfirmed ? '已归档确认' : game.readyToStart ? '核心要素已齐备，待玩家最终确认后可归档' : '正在共创交流中'}`,
      `当前 WORLD.md：\n${worldMd || '（尚未填写）'}`,
      `当前 PROTAGONIST.md（玩家姓名：${player?.name || '未确认'}，角色性别：${player?.gender || '未确认'}）：\n${player?.description || '（尚未填写）'}`,
      `当前 OPENING.md：\n${openingMd || '（尚未填写）'}`,
      `当前 DIRECTION.md：\n${directionMd || '（尚未填写）'}`,
    ];

    if (profileMd && !isDefaultOnlyProfileMd(profileMd)) {
      parts.push(
        `既往阅读偏好参考（用于共创，以本篇明确表达的要求为准）：\n${profileMd}`,
      );
    }

    return parts.join('\n\n');
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    return createCoCreationTools(this.runtime);
  }

  /**
   * Create or reuse the dedicated DSH chat session for a game's co-creation phase.
   */
  async createCoCreationSession(params: { gameId: string }): Promise<{ sessionId: string }> {
    const host = this.runtime();
    const { workspace } = host;
    const game = workspace.getGame(params.gameId);
    const ctx = host.ctx as any;
    const cwd = this.resolveCwd({ gameId: params.gameId });

    if (game.coCreationSessionId) {
      const existingAgent = ctx.agents?.get?.(game.coCreationSessionId);
      if (existingAgent) {
        await this.configureTopLevelSession(host.ctx, existingAgent, {
          gameId: params.gameId,
          sessionId: game.coCreationSessionId,
        });
      }
      return { sessionId: game.coCreationSessionId };
    }

    const sessionId = crypto.randomUUID();
    workspace.updateGameMeta(params.gameId, { coCreationSessionId: sessionId });

    if (ctx.agents?.create) {
      const defaultSelection = ctx.agentDefaultModel?.currentSelection?.() ?? {};
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd },
        agentOptions: resolveModelRoute(host.config, this.role, defaultSelection),
      });
      await this.configureTopLevelSession(host.ctx, handle.agent, {
        gameId: params.gameId,
        sessionId,
      });
    }

    return { sessionId };
  }
}
