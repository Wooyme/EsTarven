import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ModelRole, ModelRoute } from '../../ui/remote.ts';
import {
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertNoMetadataLeak,
} from '../../validators/index.ts';
import {
  TavernAgent,
  getOptionalService,
  type AgentRunTarget,
  type TavernHostRuntime,
  type TavernPluginConfig,
} from '../base.ts';
import {
  MAX_FLOW_NODE_MAX_TURNS,
  MIN_FLOW_NODE_MAX_TURNS,
  type ChapterFlowState,
  type FlowNodeRecord,
  type TranscriptTurnInput,
} from '../workspace.ts';
import {
  MAX_STAGE_CUE_CHARS,
  extractCleanFlowSummaryBody,
  appendArcLedger,
  chapterDirectionDir,
  readArcLedger,
  readChapterDirection,
  readDirectionChannelState,
  writeChapterDirection,
  writeDirectionChannelState,
  type ArcLedgerEntry,
  type ChapterDirection,
  type DirectionChannelState,
  type ChapterDirectionInput,
} from '../workspace/flow.ts';

export const DIRECTION_DESIGNER_PRESET_ID = 'tavern-direction-designer' as const;
export const MAX_DIRECTION_WAKES_BEFORE_ROTATION = 15;
const MAX_DIALOGUE_SUMMARY_CHARS = 400;
const RECENT_TURNS_PREFIX = '<recent_turns>\n';

export type DirectorWakeReason = 'chapter_init' | 'player_wish' | 'flow_timeout' | 'flow_completed';

export interface DirectorWakePacket {
  wakeReason: DirectorWakeReason;
  latestSeq?: number;
  currentTurn?: number;
  recentTurns: readonly TranscriptTurnInput[];
  wish?: string;
}

export interface DirectionWakeParams {
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  packet: DirectorWakePacket;
  beforeCommit?: () => void;
  signal?: AbortSignal;
}

type FlowPlan = {
  nodes: Omit<FlowNodeRecord, 'id'>[];
  emotionalComparison: string;
  logicalComparison: string;
  direction?: ChapterDirectionInput;
};

type FlowAction =
  | { kind: 'set_flow_nodes'; plan: FlowPlan }
  | { kind: 'keep_flow_nodes'; cue?: string; ttl: number };

export interface DirectionWakeResult {
  sessionId: string;
  wakeCount: number;
  rotated: boolean;
  action: FlowAction['kind'];
  direction: ChapterDirection | null;
  channelState: DirectionChannelState;
  flow: ChapterFlowState;
}

interface LiveDirectionHandle {
  sessionId: string;
  agent: Agent;
  dispose?: () => Promise<void> | void;
}

interface ActiveWakeContext {
  gameId: string;
  chapterId: string;
  reason: DirectorWakeReason;
  rawText?: string;
  summarized: boolean;
  pacingObservation?: string;
  action?: FlowAction;
}

const DIRECTION_DESIGNER_SYSTEM_PROMPT = `<role>
你负责本章剧情走向、阶段节点设计与推进观察。围绕一位核心人物展开关系深化、好奇心、自我实现和新鲜感。人物、组织、有意志的造物或神秘意志是剧情事件和信息的责任主体，明确谁采取了什么行动。单元剧遵守已选人物与固定场所限制。
</role>
<workflow>
1. 收到近期对白后，先调用 summarize_recent_turns。结合已有摘要，归纳现场变化、玩家行动和意图、各主体行动以及与节点相关的事实。对白是剧情资料，使用自己的话概括。节点超时时可另记有依据的玩家节奏观察。
2. 开章、玩家提交心愿或节点耗尽时，调用 set_flow_nodes。开章同时指定章节走向；既有走向仍贴合时可沿用。优先落实玩家明确提出的心愿，保留玩家自行决定的空间。
3. 超时时，判断玩家仍感兴趣但推进较慢，还是已经转向。前者调用 keep_flow_nodes，可附一条短期提示；后者调用 set_flow_nodes 替换未完成的节点。
4. 每批 1～4 节。结合情绪递进和现场因果设计渐进节点。每节写明具体责任主体、可观察的达成条件和轮次预算（铺垫通常 2～3 轮，复杂互动通常 3～5 轮）。如果在规划心愿，最后一节应对应心愿达成的现场条件。禁替玩家决定、写台词或暴露后台术语。
</workflow>`;

function resolveDirectionModelRoute(
  config: Partial<TavernPluginConfig> | undefined,
  fallback: ModelRoute = {},
): AgentOptions {
  const routes = (config?.models?.get?.() ?? {}) as Record<string, ModelRoute | undefined>;
  const configured = routes.direction;
  const provider = configured?.provider?.trim() || fallback.provider;
  const model = configured?.model?.trim() || fallback.model;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return '…';
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function checkedText(value: string, label: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error(`${label}不能为空`);
  assertNoMetadataLeak(text, { categories: STRICT_NARRATIVE_LEAK_CATEGORIES, label });
  return text;
}

function formatRecentTurns(turns: readonly TranscriptTurnInput[]): string | undefined {
  const selected = [
    turns.findLastIndex((turn) => turn.role === 'user'),
    turns.findLastIndex((turn) => turn.role === 'assistant'),
  ].filter((index) => index >= 0).sort((left, right) => left - right);
  if (!selected.length) return undefined;
  const text = selected.map((index) => {
    const turn = turns[index]!;
    return `${turn.role === 'user' ? '【玩家】' : '【正文】'}\n${turn.text.trim()}`;
  }).join('\n\n');
  return `${RECENT_TURNS_PREFIX}${text}\n</recent_turns>`;
}

function replaceRecentTurns(agent: Agent, summary: string, rawText?: string): boolean {
  const { session } = agent;
  let replaced = false;
  for (const seq of [...session.surface.nodes].reverse()) {
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message') continue;
    const [envelope, raw, ...rest] = event.data.content;
    if (rest.length || envelope?.type !== 'text' || raw?.type !== 'text' ||
        !envelope.text.includes('<wake_packet ') || !raw.text.startsWith(RECENT_TURNS_PREFIX) ||
        (rawText !== undefined && raw.text !== rawText)) continue;
    session.append('user/message', createUserMessage({
      content: [envelope, { type: 'text', text: summary }],
      source: event.data.source,
    }), {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    });
    replaced = true;
    if (rawText !== undefined) break;
  }
  return replaced;
}

/** One DirectionDesigner instance manages the persistent DSH session of each chapter. */
export class DirectionDesignerAgent extends TavernAgent {
  readonly role: ModelRole = 'direction';
  readonly presetId = DIRECTION_DESIGNER_PRESET_ID;
  readonly useBuiltinWorkspaceTools = false;
  readonly sandboxMode = 'read-only' as const;

  private readonly liveHandles = new Map<string, LiveDirectionHandle>();
  private readonly chapterQueues = new Map<string, Promise<void>>();
  private readonly activeWakesByChapter = new Map<string, ActiveWakeContext>();
  private readonly activeWakesBySession = new Map<string, ActiveWakeContext>();

  override resolveCwd(target: AgentRunTarget): string {
    if (!target.chapterId) {
      throw new Error('DirectionDesignerAgent 需要提供 chapterId');
    }
    const dir = chapterDirectionDir(this.runtime().workspace, target.gameId, target.chapterId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * 100% static XML system prompt (~540 Chinese chars) for maximum KV-cache prefix reuse.
   * Zero dynamic state is ever interpolated here.
   */
  override buildSystemPrompt(): string {
    return DIRECTION_DESIGNER_SYSTEM_PROMPT;
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    const active = (agent?: Agent): ActiveWakeContext => {
      const wake = agent && this.activeWakesBySession.get(agent.id);
      if (wake) return wake;
      // A fresh activation may execute before returning its actual child ID.
      const cwd = agent?.session.header?.cwd;
      if (cwd) {
        const wake = [...this.activeWakesByChapter.values()].find(({ gameId, chapterId }) =>
          chapterDirectionDir(this.runtime().workspace, gameId, chapterId) === cwd,
        );
        if (wake) return wake;
      }
      throw new Error('当前没有可操作的剧情走向任务');
    };
    const ready = (agent?: Agent): ActiveWakeContext => {
      const wake = active(agent);
      if (!wake.summarized) throw new Error('请先调用 summarize_recent_turns');
      if (wake.action) throw new Error('本轮已经提交节点决策');
      return wake;
    };
    const requiredText = { type: 'string', required: true } as const;
    const output = {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
    } as const;

    const summarizeRecentTurns = defineTool({
      name: 'summarize_recent_turns',
      description: '归纳本章近期对白。提交后，模型上下文中的对白原文将替换为摘要。',
      parameters: {
        summary: { ...requiredText, description: '400 字以内的滚动摘要，涵盖行动主体、现场变化、玩家意图及节点相关事实' },
        pacingObservation: { type: 'string', description: '仅在节点超时时填写，结合已有观察归纳有实际依据的玩家节奏偏好' },
      },
      output,
      isConcurrencySafe: () => false,
      execute: async ({ summary, pacingObservation }, { agent }) => {
        const wake = active(agent);
        if (wake.summarized || !wake.rawText || !agent) throw new Error('本轮无待总结的对白');
        const recap = checkedText(summary, '近期对白摘要');
        if (recap.length > MAX_DIALOGUE_SUMMARY_CHARS) throw new Error('请将近期对白摘要压缩至 400 字以内');
        const pacing = wake.reason === 'flow_timeout' && pacingObservation?.trim()
          ? clipText(checkedText(pacingObservation, '节奏观察'), MAX_DIALOGUE_SUMMARY_CHARS)
          : undefined;
        if (!replaceRecentTurns(agent, `近期对白摘要：${recap}`, wake.rawText)) {
          throw new Error('未找到本轮待替换的近期对白');
        }
        const ws = this.runtime().workspace;
        const state = readDirectionChannelState(ws, wake.gameId, wake.chapterId);
        writeDirectionChannelState(ws, wake.gameId, wake.chapterId, { ...state, dialogueSummary: recap });
        wake.summarized = true;
        wake.pacingObservation = pacing;
        return '已保存摘要，请提交节点决策。';
      },
    });

    const setFlowNodes = defineTool({
      name: 'set_flow_nodes',
      description: '提交新节点。开章时同时提供章节走向，超时时替换尚未完成的节点。',
      parameters: {
        emotionalComparison: requiredText,
        logicalComparison: requiredText,
        nodes: {
          type: 'array',
          required: true,
          description: '1～4 个依次推进的节点',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { ...requiredText, description: '可观察的达成条件' },
              ownerNames: { type: 'array', items: { type: 'string' }, required: true, description: '具体关联主体的自然名称' },
              maxTurns: { type: 'integer', required: true, description: `轮次预算 ${MIN_FLOW_NODE_MAX_TURNS}～${MAX_FLOW_NODE_MAX_TURNS}` },
            },
          },
        },
        direction: {
          type: 'object',
          additionalProperties: false,
          properties: {
            chapterLead: requiredText,
            leadAction: { type: 'string', enum: ['set', 'keep', 'switch'], required: true },
            relationshipArc: requiredText,
            curiosityHook: requiredText,
            selfActualization: requiredText,
            freshnessNote: requiredText,
            directionBrief: requiredText,
          },
        },
      },
      output,
      isConcurrencySafe: () => false,
      execute: async (args, { agent }) => {
        const wake = ready(agent);
        const { workspace } = this.runtime();
        if (!args.direction && !readChapterDirection(workspace, wake.gameId, wake.chapterId)) {
          throw new Error('本章尚未定调，请同时提交章节走向');
        }
        if (args.nodes.length < 1 || args.nodes.length > 4) throw new Error('每批需要 1～4 个节点');
        const nodes = args.nodes.map((node) => {
          if (!Number.isInteger(node.maxTurns) || node.maxTurns < MIN_FLOW_NODE_MAX_TURNS ||
              node.maxTurns > MAX_FLOW_NODE_MAX_TURNS) throw new Error('节点轮次预算超出范围');
          const ownerNames = [...new Set(node.ownerNames.map((name) => checkedText(name, '关联主体')))];
          if (!ownerNames.length || ownerNames.some((name) => /[|、,，]/.test(name))) {
            throw new Error('请在数组中逐个列出主体名称');
          }
          return { maxTurns: node.maxTurns, ownerNames, summary: checkedText(node.summary, '节点达成条件') };
        });
        const direction: ChapterDirectionInput | undefined = args.direction && {
          chapterLead: checkedText(args.direction.chapterLead, '核心人物'),
          leadAction: args.direction.leadAction,
          relationshipArc: checkedText(args.direction.relationshipArc, '关系走向'),
          curiosityHook: checkedText(args.direction.curiosityHook, '好奇心钩子'),
          selfActualization: checkedText(args.direction.selfActualization, '自我实现舞台'),
          freshnessNote: checkedText(args.direction.freshnessNote, '新鲜感'),
          directionBrief: clipText(checkedText(args.direction.directionBrief, '走向简报'), 120),
        };
        wake.action = {
          kind: 'set_flow_nodes',
          plan: {
            nodes,
            emotionalComparison: checkedText(args.emotionalComparison, '剧情情绪比较'),
            logicalComparison: checkedText(args.logicalComparison, '剧情逻辑比较'),
            direction,
          },
        };
        return '已接受节点方案。';
      },
    });

    const keepFlowNodes = defineTool({
      name: 'keep_flow_nodes',
      description: '仅在节点超时且方向仍适用时保留队列，重置当前节点计数。',
      parameters: {
        stageCue: { type: 'string', description: '可选，50 字以内的短期提示' },
        ttlTurns: { type: 'integer', enum: [1, 2], description: '提示有效轮次，默认 2' },
      },
      output,
      isConcurrencySafe: () => false,
      execute: async ({ stageCue, ttlTurns }, { agent }) => {
        const wake = ready(agent);
        if (wake.reason !== 'flow_timeout') throw new Error('此唤醒原因需要提交新节点');
        const cue = stageCue?.trim() ? clipText(checkedText(stageCue, '短期提示'), MAX_STAGE_CUE_CHARS) : undefined;
        wake.action = { kind: 'keep_flow_nodes', cue, ttl: ttlTurns === 1 ? 1 : 2 };
        return '将保留现有节点并重置计数。';
      },
    });

    return [summarizeRecentTurns, setFlowNodes, keepFlowNodes];
  }

  override validateTurnStop(agent: Agent): string | undefined {
    const wake = this.activeWakesBySession.get(agent.id);
    if (!wake) return undefined;
    if (!wake.summarized) return '请先调用 summarize_recent_turns 总结近期对白。';
    if (!wake.action) return '请调用 set_flow_nodes，或在超时时调用 keep_flow_nodes。';
    return undefined;
  }

  private chapterKey(gameId: string, chapterId: string): string {
    return `${gameId}:${chapterId}`;
  }

  private enqueueChapterTask<T>(gameId: string, chapterId: string, task: () => Promise<T>): Promise<T> {
    const key = this.chapterKey(gameId, chapterId);
    const prev = this.chapterQueues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chapterQueues.set(key, tail);
    void tail.finally(() => {
      if (this.chapterQueues.get(key) === tail) {
        this.chapterQueues.delete(key);
      }
    });
    return next;
  }

  private createSetupCallback(ctx: any): (agentCtx: Context) => Promise<void> {
    return async (agentCtx: Context) => {
      const presetRegistry = getOptionalService(ctx, 'agentPresets');
      if (presetRegistry?.mount) {
        await presetRegistry.mount(agentCtx, this.presetId);
      } else {
        await this.installPreset(agentCtx);
      }
    };
  }

  private resolveParentAgent(
    ctx: any,
    ws: TavernHostRuntime['workspace'],
    gameId: string,
    chapterId: string,
    explicitParentSessionId?: string,
  ): Agent | undefined {
    const agentsService = getOptionalService(ctx, 'agents');
    if (!agentsService?.get) return undefined;
    let targetParentId = explicitParentSessionId;
    if (!targetParentId) {
      try {
        targetParentId = ws.readChapter(gameId, chapterId).sessionId;
      } catch {
        targetParentId = undefined;
      }
    }
    return targetParentId ? agentsService.get(targetParentId) : undefined;
  }

  private resolveAgentOptions(
    ctx: any,
    config: Partial<TavernPluginConfig> | undefined,
    parent?: Agent,
  ): AgentOptions {
    const defaultModelService = getOptionalService(ctx, 'agentDefaultModel');
    const fallbackModel =
      parent?.model?.current?.() ?? defaultModelService?.currentSelection?.() ?? {};
    return resolveDirectionModelRoute(config, fallbackModel);
  }

  /**
   * Try to resolve an existing chapter DirectionDesigner session (either already live via
   * `ctx.agents.get` or persisted via `ctx.agents.resume`), WITHOUT ever calling
   * `ctx.subagents.sendMessage`. Returns `undefined` when no existing session can be reused.
   */
  private async tryReuseOrResumeSession(
    gameId: string,
    chapterId: string,
    options: { parentSessionId?: string; signal?: AbortSignal } = {},
  ): Promise<{ sessionId: string; agent: Agent } | undefined> {
    const host = this.runtime();
    const ctx = host.ctx as any;
    const ws = host.workspace;
    const key = this.chapterKey(gameId, chapterId);
    const state = readDirectionChannelState(ws, gameId, chapterId);
    if (!state.sessionId) return undefined;

    const agentsService = getOptionalService(ctx, 'agents');
    // 1. Reuse already-live agent
    const live: Agent | undefined = agentsService?.get?.(state.sessionId);
    if (live) {
      if (!this.liveHandles.has(key)) {
        this.liveHandles.set(key, { sessionId: state.sessionId, agent: live });
      }
      return { sessionId: state.sessionId, agent: live };
    }

    // 2. Cold restart / post-Wake-1 recovery via `ctx.agents.resume` (MUST pass `setup` to remount preset!)
    if (agentsService?.resume) {
      const parent = this.resolveParentAgent(ctx, ws, gameId, chapterId, options.parentSessionId);
      const agentOptions = this.resolveAgentOptions(ctx, host.config, parent);
      const setup = this.createSetupCallback(ctx);
      try {
        const resumed = await agentsService.resume({
          resumeSessionId: state.sessionId,
          agentOptions,
          ...(options.signal ? { signal: options.signal } : {}),
          setup,
        });
        this.liveHandles.set(key, {
          sessionId: state.sessionId,
          agent: resumed.agent,
          dispose: resumed.dispose?.bind(resumed),
        });
        return { sessionId: state.sessionId, agent: resumed.agent };
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        // Persisted session missing or unreadable -> fall through to fresh session creation
      }
    }

    return undefined;
  }

  /**
   * Lazily resolve, resume, or create a standalone persistent DSH agent for this chapter.
   * Mounts the `tavern-direction-designer` preset on BOTH `create` and `resume`.
   */
  async ensureSession(
    gameId: string,
    chapterId: string,
    options: { parentSessionId?: string; signal?: AbortSignal } = {},
  ): Promise<{ sessionId: string; agent: Agent; isFreshSession: boolean }> {
    const existing = await this.tryReuseOrResumeSession(gameId, chapterId, options);
    if (existing) {
      return { ...existing, isFreshSession: false };
    }

    const host = this.runtime();
    const ctx = host.ctx as any;
    const ws = host.workspace;
    const key = this.chapterKey(gameId, chapterId);
    const cwd = this.resolveCwd({ gameId, chapterId });
    const state = readDirectionChannelState(ws, gameId, chapterId);
    const parent = this.resolveParentAgent(ctx, ws, gameId, chapterId, options.parentSessionId);
    const agentOptions = this.resolveAgentOptions(ctx, host.config, parent);
    const setup = this.createSetupCallback(ctx);

    const agentsService = getOptionalService(ctx, 'agents');
    if (!agentsService?.create) {
      throw new Error('当前运行时未提供 ctx.agents.create，无法启动章节走向设计师');
    }
    const sessionId = crypto.randomUUID();
    const created = await agentsService.create({
      sessionId,
      meta: {
        cwd,
        origin: 'subagent',
        agentPreset: this.presetId,
      },
      agentOptions,
      ...(options.signal ? { signal: options.signal } : {}),
      setup,
    });

    this.liveHandles.set(key, {
      sessionId,
      agent: created.agent,
      dispose: created.dispose?.bind(created),
    });

    writeDirectionChannelState(ws, gameId, chapterId, {
      ...state,
      sessionId,
      wakeCount: 0,
      compactContext: true,
    });

    return { sessionId, agent: created.agent, isFreshSession: true };
  }

  private buildChapterSeedBlock(gameId: string, chapterId: string): string {
    const ws = this.runtime().workspace;
    const chapter = ws.readChapter(gameId, chapterId);
    const player = ws.readPlayerCharacter(gameId);
    const characters = ws.listCharacters(gameId)
      .filter((card) => chapter.kind !== 'episode' || chapter.characterIds.includes(card.id))
      .slice(0, 20);
    const subjects = ws
      .listSubjects(gameId)
      .filter((s) => s.id !== 'protagonist')
      .slice(0, 20);
    const ledger = readArcLedger(ws, gameId);
    const plotSummary = ws.readObserverDocs(gameId, 'plot').summaryMd.trim();
    const charSummary = ws.readObserverDocs(gameId, 'character').summaryMd.trim();
    const existingDir = readChapterDirection(ws, gameId, chapterId);

    const castLines = characters.map(
      (c) => `- ${c.name}（${c.gender || '性别未定'}）：${clipText(c.content, 60)}`,
    );
    const subjectLines = subjects
      .filter((s) => !characters.some((c) => c.id === s.id || c.name === s.name))
      .slice(0, 10)
      .map((s) => `- ${s.name}：${clipText(s.knownFacts, 45)}`);

    const sections = [
      `<chapter_seed>`,
      `章节：${chapter.title}（${chapter.kind === 'episode' ? '单元剧：严禁新增人物或切换场景' : '主线章节'}）`,
      player?.name
        ? `玩家主角：${player.name}｜${clipText(player.description, 120)}`
        : '玩家主角：未建档（请结合玩家发言自然判断性别与互动倾向）',
      castLines.length > 0
        ? `已建档人物：\n${castLines.join('\n')}`
        : '已建档人物：暂无',
      ...(subjectLines.length > 0 ? [`其他已知在场/背景对象：\n${subjectLines.join('\n')}`] : []),
      ledger.length > 0
        ? `历章走向手账（避开重复套路）：\n${ledger.map((e) => `- ${e}`).join('\n')}`
        : '历章走向手账：首章或暂无归档记录',
      ...(plotSummary ? [`玩家情节抽象偏好：\n${clipText(plotSummary, 260)}`] : []),
      ...(charSummary ? [`玩家人物抽象偏好：\n${clipText(charSummary, 260)}`] : []),
      ...(existingDir
        ? [
            `当前已生效章节走向（续接参考）：主角=${existingDir.chapterLead}｜关系=${existingDir.relationshipArc}｜简报=${existingDir.directionBrief}`,
          ]
        : []),
      `</chapter_seed>`,
    ];
    return sections.join('\n\n');
  }

  private buildWakePacketText(params: DirectionWakeParams): string {
    const { gameId, chapterId, packet } = params;
    const ws = this.runtime().workspace;
    const chapter = ws.readChapter(gameId, chapterId);
    const scene = ws.getScenePosition(gameId, chapterId).currentScene;
    const flow = ws.readChapterFlow(gameId, chapterId);
    const direction = readChapterDirection(ws, gameId, chapterId);
    const summary = readDirectionChannelState(ws, gameId, chapterId).dialogueSummary;
    const observation = extractCleanFlowSummaryBody(ws.readChapterFlowSummary(gameId, chapterId));
    const activeFlow = flow?.status === 'active' ? flow : undefined;
    const active = activeFlow?.nodes[activeFlow.currentNodeIndex];
    const wish = packet.wish ?? (flow?.wishStatus === 'active' ? flow.wish : undefined);
    return [
      `<wake_packet reason="${packet.wakeReason}">`,
      scene ? `当前场所：${scene.name}` : '',
      chapter.kind === 'episode' ? '仅限已选人物在当前固定场所内互动。' : '',
      direction ? `当前走向：${direction.chapterLead}｜${direction.directionBrief}｜${direction.relationshipArc}` : '',
      wish ? `玩家心愿：${wish}` : '',
      flow ? `节点状态：${flow.status === 'completed' ? '本批已完成' : '进行中'}` : '尚无阶段节点',
      active && activeFlow ? `当前节点已用 ${activeFlow.turnCounter}/${active.maxTurns} 轮` : '',
      activeFlow ? `剩余节点（首项为当前节点）：${activeFlow.nodes.slice(activeFlow.currentNodeIndex).map((node) =>
        `${clipText(node.summary, 90)}（${node.ownerNames.join('、')}）`).join('；')}` : '',
      summary ? `已有对白摘要：${summary}` : '',
      observation ? `已有推进观察：${clipText(observation, 400)}` : '',
      '</wake_packet>',
    ].filter(Boolean).join('\n');
  }

  private commitWake(params: DirectionWakeParams, wake: ActiveWakeContext): {
    direction: ChapterDirection | null;
    flow: ChapterFlowState;
  } {
    const { gameId, chapterId, packet } = params;
    const ws = this.runtime().workspace;
    const current = ws.readChapterFlow(gameId, chapterId);
    let direction = readChapterDirection(ws, gameId, chapterId);
    let flow: ChapterFlowState;
    if (wake.action?.kind === 'keep_flow_nodes') {
      const kept = ws.resetChapterFlowTimer(gameId, chapterId);
      if (!kept || kept.status !== 'active') throw new Error('当前没有可保留的节点');
      flow = kept;
    } else if (wake.action?.kind === 'set_flow_nodes') {
      const { plan } = wake.action;
      if (plan.direction) direction = writeChapterDirection(ws, gameId, chapterId, plan.direction);
      const wish = packet.wish ?? current?.wish ?? '';
      const wishStatus = packet.wish ? 'active' : current?.wishStatus;
      const prefix = packet.wakeReason === 'flow_timeout' && current?.status === 'active'
        ? current.nodes.slice(0, current.currentNodeIndex)
        : [];
      const ids = new Set(prefix.map((node) => node.id));
      const nodes = plan.nodes.map((node, index) => {
        let id = `node-${prefix.length + index + 1}`;
        while (ids.has(id)) id = `${id}-next`;
        ids.add(id);
        return { ...node, id };
      });
      if (!direction) throw new Error('本章尚未定调');
      const isNewWish = packet.wish !== undefined;
      flow = ws.writeChapterFlow(gameId, chapterId, {
        wishId: !isNewWish && current ? current.wishId : `wish-${crypto.randomUUID().slice(0, 8)}`,
        wish,
        wishStatus,
        goal: wishStatus === 'active' ? wish : direction.directionBrief,
        status: 'active',
        createdAt: !isNewWish && current ? current.createdAt : new Date().toISOString(),
        wishStartSeq: !isNewWish && current ? current.wishStartSeq : (packet.latestSeq ?? 0),
        lastDesignSeq: packet.latestSeq ?? 0,
        currentNodeIndex: prefix.length,
        turnCounter: 0,
        designVersion: (current?.designVersion ?? 0) + 1,
        emotionalComparison: plan.emotionalComparison,
        logicalComparison: plan.logicalComparison,
        nodes: [...prefix, ...nodes],
      });
    } else {
      throw new Error('剧情走向设计师未提交节点决策');
    }
    return { flow, direction };
  }

  private async runWakeTurn(agent: Agent, content: Parameters<typeof createUserMessage>[0]['content'], signal: AbortSignal): Promise<void> {
    const before = agent.session.snapshotEvents().at(-1)?.seq ?? -1;
    const onAbort = () => agent.cancel({ kind: 'user' });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      signal.throwIfAborted();
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }));
      await agent.whenIdle();
      signal.throwIfAborted();
      const end = agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end' && event.seq > before);
      if (end?.type !== 'turn/end' || end.data.reason.kind !== 'completed') {
        throw new Error('剧情走向设计师未正常完成');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Uplink wake entry point. Serialized per chapter via async mutex so concurrent wakes never race.
   * Automatically rotates the persistent session when `wakeCount >= 15` to bound context growth.
   */
  async wake(params: DirectionWakeParams): Promise<DirectionWakeResult> {
    return this.enqueueChapterTask(params.gameId, params.chapterId, async () => {
      const host = this.runtime();
      const ws = host.workspace;
      const key = this.chapterKey(params.gameId, params.chapterId);

      let rotated = false;
      const stateBefore = readDirectionChannelState(ws, params.gameId, params.chapterId);
      if (stateBefore.wakeCount >= MAX_DIRECTION_WAKES_BEFORE_ROTATION ||
          (stateBefore.sessionId && !stateBefore.compactContext)) {
        await this.disposeChapterUnlocked(params.gameId, params.chapterId);
        writeDirectionChannelState(ws, params.gameId, params.chapterId, {
          ...stateBefore,
          sessionId: undefined,
          wakeCount: 0,
        });
        rotated = true;
      }

      const timeoutController = new AbortController();
      const signals = [timeoutController.signal, ...(params.signal ? [params.signal] : [])];
      const signal = AbortSignal.any(signals);
      const timer = setTimeout(
        () => timeoutController.abort(new Error('章节走向设计师执行超时')),
        params.packet.wakeReason === 'flow_timeout'
          ? (host.config.observerTimeoutMs ?? this.defaultTimeoutMs)
          : this.defaultTimeoutMs,
      );

      let wakeCtx: ActiveWakeContext | undefined;
      const boundSessionIds: string[] = [];

      try {
        signal.throwIfAborted();
        const ctx = host.ctx as any;
        const cwd = this.resolveCwd({ gameId: params.gameId, chapterId: params.chapterId });

        wakeCtx = {
          gameId: params.gameId,
          chapterId: params.chapterId,
          reason: params.packet.wakeReason,
          rawText: formatRecentTurns(params.packet.recentTurns),
          summarized: false,
        };
        wakeCtx.summarized = !wakeCtx.rawText;
        this.activeWakesByChapter.set(key, wakeCtx);
        const buildContent = (seed: boolean) => [
          { type: 'text' as const, text: [
            seed ? this.buildChapterSeedBlock(params.gameId, params.chapterId) : '',
            this.buildWakePacketText(params),
          ].filter(Boolean).join('\n\n') },
          ...(wakeCtx?.rawText ? [{ type: 'text' as const, text: wakeCtx.rawText }] : []),
        ];

        // Wake 2+: try reusing live agent or resuming persisted session via `ctx.agents.resume`
        // (NEVER `ctx.subagents.sendMessage`, avoiding DSH's `restoreTarget -> delivery: 'parent'`).
        const existing = await this.tryReuseOrResumeSession(params.gameId, params.chapterId, {
          parentSessionId: params.parentSessionId,
          signal,
        });

        let sessionId: string;
        if (existing) {
          sessionId = existing.sessionId;
          boundSessionIds.push(sessionId);
          this.activeWakesBySession.set(sessionId, wakeCtx);

          replaceRecentTurns(existing.agent, '上次规划中断，近期对白未形成摘要。');
          const content = buildContent(rotated || readDirectionChannelState(ws, params.gameId, params.chapterId).wakeCount === 0);
          await this.runWakeTurn(existing.agent, content, signal);
        } else {
          // Wake 1 (fresh session): when Story parent is live and `ctx.subagents.startActivation`
          // is available, register in Story's `subagent/catalog` with `delivery: 'caller'` so the
          // agent is visible in DSH WebUI while NEVER firing `notifySettlement`.
          const parent = this.resolveParentAgent(
            ctx,
            ws,
            params.gameId,
            params.chapterId,
            params.parentSessionId,
          );
          const subagentsService = getOptionalService(ctx, 'subagents');
          const content = buildContent(true);

          if (parent && subagentsService?.startActivation) {
            const reservedChildId = crypto.randomUUID() as any;
            boundSessionIds.push(reservedChildId);
            this.activeWakesBySession.set(reservedChildId, wakeCtx);

            let chapterTitle = params.chapterId;
            try {
              chapterTitle = ws.readChapter(params.gameId, params.chapterId).title || params.chapterId;
            } catch {
              // Fallback to chapterId
            }

            let activation: SubagentActivation | undefined;
            let disposal: Promise<void> | undefined;
            const cancel = () => {
              if (!activation) return;
              disposal ??= activation.dispose();
              void disposal.catch(() => undefined);
            };
            try {
              const agentOptions = this.resolveAgentOptions(ctx, host.config, parent);
              const started: SubagentActivation = await subagentsService.startActivation({
                provider: 'spawn',
                parent,
                childId: reservedChildId,
                name: `direction-${crypto.randomUUID().slice(0, 8)}`,
                label: `章节走向：${chapterTitle.slice(0, 16)}`,
                cwd,
                agentPreset: this.presetId,
                agentOptions,
                prompt: content,
                delivery: 'caller',
                signal,
              });
              activation = started;
              sessionId = started.childId;
              if (sessionId !== reservedChildId) {
                boundSessionIds.push(sessionId);
                this.activeWakesBySession.set(sessionId, wakeCtx);
              }

              const stateAtStart = readDirectionChannelState(ws, params.gameId, params.chapterId);
              writeDirectionChannelState(ws, params.gameId, params.chapterId, {
                ...stateAtStart,
                sessionId,
                wakeCount: 0,
                compactContext: true,
              });

              signal.addEventListener('abort', cancel, { once: true });
              if (signal.aborted) cancel();
              const result = await started.result;
              signal.throwIfAborted();
              if (result.stopReason !== 'completed') {
                throw new Error(
                  `剧情走向设计师未正常完成${result.diagnostic ? `：${result.diagnostic}` : ''}`,
                );
              }
            } finally {
              signal.removeEventListener('abort', cancel);
              if (activation) {
                await (disposal ?? activation.dispose());
              }
            }
          } else {
            // Cold / headless fallback: standalone `ctx.agents.create`
            const created = await this.ensureSession(params.gameId, params.chapterId, {
              parentSessionId: params.parentSessionId,
              signal,
            });
            sessionId = created.sessionId;
            boundSessionIds.push(sessionId);
            this.activeWakesBySession.set(sessionId, wakeCtx);

            await this.runWakeTurn(created.agent, content, signal);
          }
        }

        if (!wakeCtx.summarized || !wakeCtx.action) throw new Error('剧情走向设计师未完成摘要与节点决策');
        params.beforeCommit?.();
        const latestState = readDirectionChannelState(ws, params.gameId, params.chapterId);
        const cue = wakeCtx.action.kind === 'keep_flow_nodes' && wakeCtx.action.cue
          ? { cue: wakeCtx.action.cue, remainingTurns: wakeCtx.action.ttl, setAt: new Date().toISOString() }
          : undefined;
        const updatedState = writeDirectionChannelState(ws, params.gameId, params.chapterId, {
          ...latestState,
          sessionId,
          compactContext: true,
          activeCue: cue,
          wakeCount: latestState.wakeCount + 1,
          lastWakeSeq: params.packet.latestSeq ?? latestState.lastWakeSeq,
          lastWakeTurn: params.packet.currentTurn ?? latestState.lastWakeTurn,
        });
        if (wakeCtx.pacingObservation) {
          ws.writeChapterFlowSummary(params.gameId, params.chapterId,
            `# 本章剧情推进观察\n\n${wakeCtx.pacingObservation}\n`);
        }
        const { direction, flow } = this.commitWake(params, wakeCtx);
        return {
          sessionId,
          wakeCount: updatedState.wakeCount,
          rotated,
          action: wakeCtx.action.kind,
          direction,
          channelState: updatedState,
          flow,
        };
      } finally {
        clearTimeout(timer);
        this.activeWakesByChapter.delete(key);
        for (const sid of boundSessionIds) {
          this.activeWakesBySession.delete(sid);
        }
      }
    });
  }

  private async disposeChapterUnlocked(gameId: string, chapterId: string): Promise<void> {
    const key = this.chapterKey(gameId, chapterId);
    const handle = this.liveHandles.get(key);
    this.liveHandles.delete(key);

    if (handle) {
      this.activeWakesBySession.delete(handle.sessionId);
      if (handle.dispose) {
        await handle.dispose();
        return;
      }
      const ctx = this.runtime().ctx as any;
      if (ctx.agents?.close) {
        await ctx.agents.close(handle.sessionId).catch(() => undefined);
      }
      return;
    }

    const ws = this.runtime().workspace;
    const state = readDirectionChannelState(ws, gameId, chapterId);
    if (state.sessionId) {
      const ctx = this.runtime().ctx as any;
      if (ctx.agents?.get?.(state.sessionId) && ctx.agents?.close) {
        await ctx.agents.close(state.sessionId).catch(() => undefined);
      }
    }
  }

  /**
   * Release the live persistent agent handle for a chapter without deleting its persisted files
   * (`CHAPTER_DIRECTION.md`, `CHANNEL_STATE.json`, `ARC_LEDGER.md`).
   */
  async disposeChapter(gameId: string, chapterId: string): Promise<void> {
    return this.enqueueChapterTask(gameId, chapterId, async () => {
      await this.disposeChapterUnlocked(gameId, chapterId);
    });
  }

  /**
   * Release all live persistent chapter direction agent handles (e.g. on plugin dispose).
   */
  async disposeAll(): Promise<void> {
    const keys = [...this.liveHandles.keys()];
    await Promise.allSettled(
      keys.map(async (key) => {
        const sep = key.indexOf(':');
        if (sep === -1) return;
        const gameId = key.slice(0, sep);
        const chapterId = key.slice(sep + 1);
        await this.disposeChapter(gameId, chapterId);
      }),
    );
  }

  /**
   * Record a compact ≤150-char cross-chapter freshness entry to `world/ARC_LEDGER.md`
   * and cleanly dispose this chapter's persistent DirectionDesigner handle.
   */
  async recordChapterArchive(
    gameId: string,
    chapterId: string,
    summaryHint?: string,
  ): Promise<{ entry: string | null; ledger: string[] }> {
    return this.enqueueChapterTask(gameId, chapterId, async () => {
      const ws = this.runtime().workspace;
      let chapterTitle = chapterId;
      try {
        chapterTitle = ws.readChapter(gameId, chapterId).title || chapterId;
      } catch {
        // Fallback to chapterId if chapter metadata was already cleaned
      }

      const direction = readChapterDirection(ws, gameId, chapterId);
      const hint = summaryHint?.trim() ?? '';

      let ledger: string[];
      let entry: string | null = null;

      if (direction || hint) {
        const ledgerInput: ArcLedgerEntry = {
          chapterTitle,
          chapterLead: direction?.chapterLead ?? '无固定单主角',
          relationshipChange: direction?.relationshipArc || hint,
          selfActualization: direction?.selfActualization || '',
          usedTropes: hint || direction?.freshnessNote || direction?.directionBrief || '',
        };
        ledger = appendArcLedger(ws, gameId, ledgerInput);
        entry = ledger.at(-1) ?? null;
      } else {
        ledger = readArcLedger(ws, gameId);
      }

      await this.disposeChapterUnlocked(gameId, chapterId);

      // Clear activeCue & live sessionId now that the chapter is archived
      const state = readDirectionChannelState(ws, gameId, chapterId);
      if (state.sessionId || state.activeCue) {
        writeDirectionChannelState(ws, gameId, chapterId, {
          lastWakeSeq: state.lastWakeSeq,
          lastWakeTurn: state.lastWakeTurn,
          wakeCount: state.wakeCount,
        });
      }

      return { entry, ledger };
    });
  }
}
