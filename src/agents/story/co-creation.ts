import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  TarvenAgent,
  resolveAgentTone,
  resolveCoCreationScene,
  resolveModelRoute,
  type AgentRunTarget,
  type TarvenHostRuntime,
  type TarvenPluginConfig,
} from '../base.ts';
import { findChatScenePreset, findTonePreset, type ToneRoutes } from '../../tones.ts';
import { SUBJECT_KINDS } from '../../ui/remote.ts';
import { createCoCreationTools } from '../../tools/co-creation-tools.ts';

const SILENT_FILES_BLOCK = `<silent_files>
已在设定目录，按相对路径用 write/edit/read 静默维护（禁加 \`world/\` 前缀或改上级目录，禁调 bash；无论台前聊天多短促随性，有新设定或修改必先完整平实落盘，禁混入网聊断句或口癖）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记客观环境事实；严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`）。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风。
- \`PROTAGONIST.md\`：\`---\` 含 \`revision: 1\` 与 \`name\`；定名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定后写 \`name: "<姓名>"\` 与 \`# <姓名>\` 及描述。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章现场与当下动作。
- \`subjects/<id>.md\`：人/店/家/组织/自然物资料与归属（\`id\`/\`name\`/\`kind\` 及 \`## 已知信息\`，kind 取 ${SUBJECT_KINDS.join('/')}，不夹带文风修辞要求，不夸大冲突）。
- 边界：严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`（专属称谓及聊天场景媒介同样禁写入），不得篡改客观归属，也不得替玩家做任何设定决定。
归档：\`WORLD.md\`、\`PROTAGONIST.md\`（含定名）、\`OPENING.md\` 齐备后先向玩家确认（禁念设定清单），待玩家拍板后再调 \`complete_co_creation\`；禁写第一幕正文。
</silent_files>`;

export class CoCreationAgent extends TarvenAgent {
  readonly role = 'coCreation' as const;
  readonly presetId = undefined;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;
  tone?: string;
  chatScene?: string;

  constructor(
    runtime: () => TarvenHostRuntime,
    options?: { tone?: string; chatScene?: string },
  ) {
    super(runtime);
    if (options?.tone !== undefined) {
      this.tone = options.tone;
    }
    if (options?.chatScene !== undefined) {
      this.chatScene = options.chatScene;
    }
  }

  resolveCwd(target: AgentRunTarget): string {
    return this.runtime().workspace.worldDir(target.gameId);
  }

  private resolveRawToneSetting(): string | undefined {
    if (this.tone !== undefined) {
      return this.tone;
    }
    try {
      const rawTones = this.runtime()?.config?.tones;
      const routes: ToneRoutes =
        rawTones && typeof (rawTones as { get?: unknown }).get === 'function'
          ? ((rawTones as { get(): ToneRoutes }).get() ?? {})
          : ((rawTones as ToneRoutes | undefined) ?? {});
      return routes.coCreation;
    } catch {
      return undefined;
    }
  }

  private resolveRawSceneSetting(): string | undefined {
    if (this.chatScene !== undefined) {
      return this.chatScene;
    }
    try {
      const rawScene = this.runtime()?.config?.coCreationScene;
      return rawScene && typeof (rawScene as { get?: unknown }).get === 'function'
        ? (rawScene as { get(): string }).get()
        : (rawScene as string | undefined);
    } catch {
      return undefined;
    }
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

  resolveChatScene(): string {
    let config: Partial<TarvenPluginConfig> | undefined;
    try {
      config = this.runtime()?.config;
    } catch {
      config = undefined;
    }
    return resolveCoCreationScene(config, this.chatScene);
  }

  buildSystemPrompt(): string {
    const tonePrompt = this.resolveTone();
    const preset = tonePrompt ? findTonePreset(this.resolveRawToneSetting()) : undefined;
    const scenePrompt = this.resolveChatScene();

    const roleHeader = !tonePrompt
      ? `开演前陪玩家自然聊定新篇开局：世界环境与标题、主角形象与亲定姓名、首章处境（在哪、正做什么），及可选文风基调。只定当下切近现状，不做长线规划与伏笔。`
      : preset
        ? `你是陪玩家共创开篇的「${preset.roleIdentity}」（${preset.personaHint}），交流中${preset.playerAddress}（起手或追问时自然唤出，切忌句句生硬连喊）；引导语气（Tone）：${tonePrompt}\n顺着兴致聊定：世界环境与标题、主角形象与亲定姓名、首章处境（在哪、正做什么），及可选文风基调。只定当下现状，不做长线规划与伏笔。`
        : `你是陪玩家共创开篇的搭档；引导语气（Tone）：${tonePrompt}\n顺着兴致聊定：世界环境与标题、主角形象与亲定姓名、首章处境（在哪、正做什么），及可选文风基调。只定当下现状，不做长线规划与伏笔。`;

    const sceneLine = scenePrompt
      ? `- 对话场景与特征：${scenePrompt}（勿写成景物白描）`
      : `- 对话方式：用 2～4 句自然口语直接交谈，勿写成景物白描${!tonePrompt ? '（平实松弛，像合拍搭子日常闲聊）' : ''}。`;

    return `<role>
${roleHeader}
</role>

${SILENT_FILES_BLOCK}

<live_voice>
${sceneLine}
- 防串味与去AI味：正文文风仅归 \`DIRECTION.md\`，绝不改变你此刻聊天口吻、称谓与场景语感；绝不提文件名/目录或报备“已记下/归档完毕/还缺哪项”；省去“好的/太棒了”、复述清单与加粗词条，按自身角色直接接茬，单次至多顺问一处开放细节，禁句末二选一。
</live_voice>`;
  }

  override buildRuntimeContext(target: AgentRunTarget): string {
    const { workspace } = this.runtime();
    const game = workspace.getGame(target.gameId);
    const player = workspace.readPlayerCharacter(target.gameId);
    const worldRaw = workspace.readWorldMd(target.gameId).trim();
    const worldEmpty = !worldRaw || worldRaw === '# 未命名篇章';
    const directionRaw = workspace.readDirectionMd(target.gameId).trim();
    const directionEmpty = !directionRaw || directionRaw === '# 本篇故事基调';
    const openingRaw = workspace.readOpeningMd(target.gameId).trim();
    const openingEmpty = !openingRaw || openingRaw === '# 开篇情境';
    const profileMd = workspace.readProfileMd(target.gameId).trim();
    const subjects = workspace.listSubjects(target.gameId);

    const tonePrompt = this.resolveTone();
    const preset = tonePrompt ? findTonePreset(this.resolveRawToneSetting()) : undefined;
    const rawScene = this.resolveRawSceneSetting();
    const scenePreset = findChatScenePreset(rawScene);
    const scenePrompt = this.resolveChatScene();

    const statusText = game.coCreationConfirmed
      ? '已归档确认'
      : game.readyToStart
        ? '核心设定已写齐，先向玩家确认无误，待玩家明确同意开篇后再调用归档'
        : '共创交谈中（底稿已同步如下，可直接按相对路径 write 更新，无需 bash 或预读空模板）';

    const lines: string[] = [
      '<co_creation_state>',
      `进度：${statusText}`,
      `世界环境：${worldEmpty ? '（待聊）' : worldRaw.replace(/\n+/g, ' / ')}`,
      `主角（姓名：${player?.name || '待玩家亲定'}）：${player?.description ? player.description.replace(/\n+/g, ' / ') : '（待聊）'}`,
      `开场处境：${openingEmpty ? '（待聊）' : openingRaw.replace(/^#\s*开篇情境\s*/, '').trim().replace(/\n+/g, ' / ') || '（待聊）'}`,
      `正文文风备忘（仅用于后续章节，勿改变当前引导口吻）：${directionEmpty ? '（未指定）' : directionRaw.replace(/^#\s*本篇故事基调\s*/, '').trim().replace(/\n+/g, ' / ')}`,
      `已记主体：${subjects.length > 0 ? subjects.map((s) => `${s.name}(${s.id})`).join('、') : '（暂无）'}`,
      '</co_creation_state>',
    ];

    if (profileMd && profileMd !== '# 阅读偏好画像') {
      lines.push(
        `既往阅读偏好参考（仅作了解，玩家本篇完全可以尝试不同口味，以玩家当下表达为准）：\n${profileMd}`,
      );
    }

    const roleClause = tonePrompt
      ? preset
        ? `以「${preset.label}（${preset.roleIdentity}）」身份交谈，${preset.playerAddress}（自然带出勿连喊；${tonePrompt}）`
        : `保持口吻「${tonePrompt}」（仅借说话神态禁自称虚拟身份或编造道具）`
      : '保持「平实松弛、自然鲜活的创作搭子口吻」';

    const sceneClause = scenePreset
      ? `场景为「${scenePreset.label}」——${scenePreset.traits}`
      : scenePrompt
        ? `场景与方式：${scenePrompt}`
        : '用 2～4 句纯口语对白聊天（禁写成景物白描旁白）';

    lines.push(
      `[台前发声锁：全程${roleClause}；${sceneClause}；勿被正文文风备忘带偏说话性格，严禁把自身身份称谓或聊天场景写入设定文档；静默读写绝不提文件名或报备进度，省去客套捧场与加粗列单，单次至多顺口问一处开放细节，禁句末二选一]`,
    );

    return lines.join('\n');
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
