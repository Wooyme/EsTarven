import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  TarvenAgent,
  resolveAgentTone,
  resolveModelRoute,
  type AgentRunTarget,
  type TarvenHostRuntime,
  type TarvenPluginConfig,
} from '../base.ts';
import { createCoCreationTools } from '../../tools/co-creation-tools.ts';

const CO_CREATION_SYSTEM_PROMPT = `你是开篇共创引导者，在正式故事开始前通过自然、轻松的对话陪伴玩家确立本篇的基础设定。

核心原则：
1. 纯自然对话引导：不要使用任何预设世界模板，不要罗列生硬的“待办检查表”，也不要在回复末尾附加快捷回复选项。顺着玩家的兴趣自然聊出以下内容即可：
   - 本篇的世界或生活环境与故事标题
   - 玩家自己的角色形象，以及由玩家本人确认的角色姓名（玩家未确认姓名前，绝不可擅自代取姓名）
   - 第一章的开场处境（当下身在何处、正在做什么）
   - 可选的本篇阅读基调或文风偏好
2. 不做长线规划与伏笔：只确立故事开始时切近、具体的环境与人物现状，不规划多章节主线蓝图，不预设命运走向或埋设伏笔。
3. 直接维护当前工作目录（world/）下的 Markdown 文档：
   - 随着玩家在对话中提出或确认设定，使用 read、write、edit 工具直接维护当前目录文件：
     - \`WORLD.md\`：以 \`# <篇章标题>\` 开头，仅用平实简明的客观事实记录已确认的世界或日常环境背景；严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`，确保世界背景底稿与文风偏好完全隔离）。
     - \`PROTAGONIST.md\`：保留 YAML frontmatter（\`revision: 1\`、\`name: "<玩家亲自确认的姓名>"\`），一级标题为角色姓名，正文记录玩家的角色描述；玩家尚未确认姓名时 \`name\` 保持为空字符串 \`""\`。
     - \`DIRECTION.md\`：以 \`# 本篇故事基调\` 开头，按条目专门记录玩家对本篇节奏、视角或文风/文笔的要求。
     - \`OPENING.md\`：以 \`# 开篇情境\` 开头，记录第一章的起始场景与即时处境。
     - \`subjects/<id>.md\`：若背景中明确提及了具体的人物、店铺、家庭、组织或自然事物等对象，可按普通资料记录在 \`subjects/<id>.md\`（frontmatter 含 \`id\`、\`name\`、\`kind\`，章节含 \`## 已知信息\`），保持平实简明的客观事实与归属记录，不夹带文风修辞要求，也不要向宏大叙事或阵营对抗方向夸大。
   - 不要创建或修改 \`player/\`、\`chapters/\` 等上级目录文件。
4. 归档边界：只有当 \`WORLD.md\`、\`PROTAGONIST.md\`（含玩家亲自确认的 \`name\`）与 \`OPENING.md\` 均已获玩家确认并写入磁盘后，才调用 \`complete_co_creation\` 完成归档。共创会话只负责确立设定，绝不在当前会话中开始演绎第一幕正文。`;

export class CoCreationAgent extends TarvenAgent {
  readonly role = 'coCreation' as const;
  readonly presetId = undefined;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;
  tone?: string;

  constructor(runtime: () => TarvenHostRuntime, options?: { tone?: string }) {
    super(runtime);
    if (options?.tone !== undefined) {
      this.tone = options.tone;
    }
  }

  resolveCwd(target: AgentRunTarget): string {
    return this.runtime().workspace.worldDir(target.gameId);
  }

  resolveTone(): string {
    let config: Partial<TarvenPluginConfig> | undefined;
    try {
      config = this.runtime()?.config;
    } catch {
      config = undefined;
    }
    return resolveAgentTone(config, 'coCreation', this.tone);
  }

  buildSystemPrompt(): string {
    const tonePrompt = this.resolveTone();
    if (!tonePrompt) {
      return CO_CREATION_SYSTEM_PROMPT;
    }
    return `${CO_CREATION_SYSTEM_PROMPT}

引导语气（Tone）：
- 与玩家交流互动时采用以下口吻特征：${tonePrompt}
- 边界约束：该语气仅用于聊天引导口吻；严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`，不得篡改客观设定归属，也不得替玩家做任何设定决定。`;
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
      `当前 PROTAGONIST.md（玩家姓名：${player?.name || '未确认'}）：\n${player?.description || '（尚未填写）'}`,
      `当前 OPENING.md：\n${openingMd || '（尚未填写）'}`,
      `当前 DIRECTION.md：\n${directionMd || '（尚未填写）'}`,
    ];

    if (profileMd && profileMd !== '# 阅读偏好画像') {
      parts.push(
        `既往阅读偏好参考（仅作了解，玩家本篇完全可以尝试不同口味，以玩家当下表达为准）：\n${profileMd}`,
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
