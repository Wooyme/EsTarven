import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
  TarvenAgent,
  getOptionalService,
  type AgentRunTarget,
  type TarvenHostRuntime,
  type TarvenPluginConfig,
} from '../base.ts';
import type { ChapterFlowState, TranscriptTurnInput } from '../workspace.ts';
import {
  MAX_STAGE_CUE_CHARS,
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
  type DirectionLeadAction,
} from '../workspace/flow.ts';

export const DIRECTION_DESIGNER_PRESET_ID = 'tarven-direction-designer' as const;
export const MAX_DIRECTION_WAKES_BEFORE_ROTATION = 15;
const MAX_DELTA_TURNS_IN_PACKET = 6;
const MAX_DELTA_TURN_TEXT_CHARS = 420;

export type DirectorWakeReason =
  | 'chapter_init'
  | 'lead_shift_signal'
  | 'arc_stale_or_pivoted'
  | 'flow_completed'
  | 'periodic_checkin';

export interface DirectorDecisionSignals {
  leadShift?: {
    target: string;
    prob: number;
    confidence: number;
  };
  arcStaleProb?: number;
  recentPaddingAvg?: number;
}

export interface DirectorFlowSnapshot {
  status: 'none' | 'active' | 'completed';
  currentNodeSummary?: string;
  currentNodeOwners?: string[];
  turnCounter?: number;
  maxTurns?: number;
  completedNodesCount?: number;
  totalNodesCount?: number;
}

export interface DirectorNewCharacterBrief {
  name: string;
  gender?: string;
  brief: string;
}

export interface DirectorWakePacket {
  wakeReason: DirectorWakeReason;
  latestSeq?: number;
  currentTurn?: number;
  deltaTurns: readonly TranscriptTurnInput[];
  decisionSignals?: DirectorDecisionSignals;
  newCharacters?: readonly DirectorNewCharacterBrief[];
  flowSnapshot?: DirectorFlowSnapshot;
}

export type DirectionReplanFlowCallback = (
  direction: ChapterDirection,
  meta: {
    gameId: string;
    chapterId: string;
    packet: DirectorWakePacket;
  },
) => Promise<ChapterFlowState | void> | ChapterFlowState | void;

export interface DirectionWakeParams {
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  packet: DirectorWakePacket;
  onReplanFlow?: DirectionReplanFlowCallback;
  signal?: AbortSignal;
}

export interface DirectionWakeResult {
  sessionId: string;
  wakeCount: number;
  rotated: boolean;
  action: 'set_chapter_direction' | 'set_stage_cue' | 'keep_direction' | 'none';
  direction: ChapterDirection | null;
  channelState: DirectionChannelState;
  replanTriggered: boolean;
  replanResult?: ChapterFlowState;
  note?: string;
}

interface LiveDirectionHandle {
  sessionId: string;
  agent: Agent;
  dispose?: () => Promise<void> | void;
}

interface ActiveWakeContext {
  gameId: string;
  chapterId: string;
  packet: DirectorWakePacket;
  onReplanFlow?: DirectionReplanFlowCallback;
  action: DirectionWakeResult['action'];
  direction: ChapterDirection | null;
  replanTriggered: boolean;
  replanResult?: ChapterFlowState;
  note?: string;
}

const DIRECTION_DESIGNER_SYSTEM_PROMPT = `<role>
你是单章后台剧情走向设计师。你在本章持续驻留，依据增量对话、玩家画像与外部转向信号，确定本章核心人物与方向，通过通道工具下发指令。禁写台词、禁替玩家决定，禁暴露内部文件名、机器编号、置信度或后台术语。
</role>

<principles>
1. 单线聚焦：每章仅聚焦 1 位本章主角（顺应玩家性别与倾心选出女主角或男主角），禁多线并推。
2. 四大人物锚点（落到具体「人」身上）：
   - 关系深化：明确拉近、试探、对抗或爱恨拉扯的目标。
   - 好奇心挂在人身上：借此人反常、隐瞒或过往驱动探索，禁告示牌式灌输。
   - 自我实现舞台：让玩家借行动证明「我是/想成为什么样的人」。
   - 跨角色新鲜感：对照历章手账避开重复桥段与套路。
3. 反固执：采信外部转向与失鲜信号；玩家转向他人或当前线乏味时果断换主角。
</principles>

<channel_tools>
按成本从低到高择一调用：
1. keep_direction：方向仍贴合，零开销维持（首选）。
2. set_stage_cue：大方向不变，下发 ≤50 字临时微调（1～2 轮过期）。
3. set_chapter_direction：建章定调、换主角、节点耗尽或偏轨时调用；需重排节点设 replanFlow=true。
</channel_tools>`;

function resolveDirectionModelRoute(
  config: Partial<TarvenPluginConfig> | undefined,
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

function formatDeltaTurns(turns: readonly TranscriptTurnInput[]): string {
  const recent = turns.slice(-MAX_DELTA_TURNS_IN_PACKET);
  if (recent.length === 0) {
    return '（本轮无新增对话，处于开章定调或节点衔接时刻）';
  }
  return recent
    .map((t) => `${t.role === 'user' ? '【玩家】' : '【叙述】'}${clipText(t.text, MAX_DELTA_TURN_TEXT_CHARS)}`)
    .join('\n');
}

function formatDecisionSignals(signals?: DirectorDecisionSignals): string {
  if (!signals) return '无明显异常转向信号';
  const lines: string[] = [];
  if (signals.leadShift) {
    lines.push(
      `- 兴趣焦点转向：target=${signals.leadShift.target}（prob=${signals.leadShift.prob.toFixed(2)}, conf=${signals.leadShift.confidence.toFixed(2)}）`,
    );
  }
  if (typeof signals.arcStaleProb === 'number') {
    lines.push(`- 当前走向失鲜/偏离信号：prob=${signals.arcStaleProb.toFixed(2)}`);
  }
  if (typeof signals.recentPaddingAvg === 'number') {
    lines.push(`- 近期注水度均值：${signals.recentPaddingAvg.toFixed(2)} / 3`);
  }
  return lines.length > 0 ? lines.join('\n') : '无明显异常转向信号';
}

function formatFlowSnapshot(snapshot?: DirectorFlowSnapshot): string {
  if (!snapshot || snapshot.status === 'none') {
    return '当前无进行中的阶段节点';
  }
  if (snapshot.status === 'completed') {
    return `上一组阶段节点已全部完成（已完成 ${snapshot.completedNodesCount ?? snapshot.totalNodesCount ?? 0} 节）`;
  }
  const owners = snapshot.currentNodeOwners?.length ? `｜关联：${snapshot.currentNodeOwners.join('、')}` : '';
  const turns =
    snapshot.turnCounter !== undefined && snapshot.maxTurns !== undefined
      ? `｜已用 ${snapshot.turnCounter}/${snapshot.maxTurns} 轮`
      : '';
  return `进行中节点：${snapshot.currentNodeSummary ?? '未提供'}${owners}${turns}`;
}

function resolveDirectionTargetFromAgent(
  host: TarvenHostRuntime,
  agent: Agent | undefined,
  activeBySession: ReadonlyMap<string, ActiveWakeContext>,
  activeByChapter?: ReadonlyMap<string, ActiveWakeContext>,
): { gameId: string; chapterId: string; wakeCtx?: ActiveWakeContext } {
  if (agent?.id) {
    const active = activeBySession.get(agent.id);
    if (active) {
      return { gameId: active.gameId, chapterId: active.chapterId, wakeCtx: active };
    }
  }
  if (!agent) {
    throw new Error('DirectionDesigner 通道工具必须在有效的章节走向会话中调用');
  }
  const wd = getOptionalService(host.ctx, 'workingDirectory');
  const cwd: string | undefined = wd?.get?.(agent.session) ?? (agent.session as any).header?.cwd;
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const rel = path.relative(host.workspace.gamesRoot(), resolvedCwd);
    const parts = rel.split(path.sep).filter(Boolean);
    if (
      parts.length >= 4 &&
      parts[0] !== '..' &&
      parts[1] === 'chapters' &&
      parts[3] === 'direction' &&
      host.workspace.hasGame(parts[0]!)
    ) {
      const gameId = parts[0]!;
      const chapterId = parts[2]!;
      const wakeCtx = activeByChapter?.get(`${gameId}:${chapterId}`);
      return { gameId, chapterId, ...(wakeCtx ? { wakeCtx } : {}) };
    }
  }
  throw new Error('无法解析当前章节走向会话所属的篇章与章节');
}

/**
 * Tier-1 Per-Chapter Persistent `DirectionDesignerAgent` (`tarven-direction-designer`).
 *
 * Visibility + Isolation hybrid lifecycle:
 * - Wake 1 (fresh chapter session, when Story parent is live): starts via
 *   `ctx.subagents.startActivation(parent, ..., { delivery: 'caller' })` so its `childSessionId`
 *   enters Story's `subagent/catalog` (visible in DSH WebUI) with ZERO `notifySettlement`.
 * - Wake 2+ (continuing chapter session): reuses `ctx.agents.get(sessionId)` or resumes directly
 *   via `ctx.agents.resume({ resumeSessionId, setup })` — NEVER calling `ctx.subagents.sendMessage`
 *   (avoiding DSH's `restoreTarget -> delivery: 'parent'` settlement bug) while all turns stay
 *   visible under the exact same UI-cataloged `sessionId`.
 * - Cold / headless fallback: uses standalone `ctx.agents.create` when no live Story parent exists.
 *
 * Communicates exclusively through the host-owned Duplex Isolated Channel:
 * - Uplink: trimmed delta `DirectorWakePacket` via `wake()` (or silent `injectDelta()`).
 * - Downlink: 3 lean tools (`set_chapter_direction`, `set_stage_cue`, `keep_direction`).
 */
export class DirectionDesignerAgent extends TarvenAgent {
  readonly role: ModelRole = 'direction' as unknown as ModelRole;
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
    const self = this;

    const setChapterDirectionTool = defineTool({
      name: 'set_chapter_direction',
      description:
        '写入或更新本章剧情走向（单主角与四大人物锚点）。仅在建章定调、切换主角、节点耗尽或明显偏轨且需要重排阶段节点时将 replanFlow 设为 true。',
      isConcurrencySafe: () => false,
      parameters: {
        chapterLead: {
          type: 'string',
          description: '本章唯一核心主角的自然姓名（女主角或男主角）',
          required: true,
        },
        leadAction: {
          type: 'string',
          enum: ['set', 'keep', 'switch'],
          description: '主角动作：set（建章设定）、keep（维持原主角）、switch（切换新主角）',
          required: true,
        },
        relationshipArc: {
          type: 'string',
          description: '与本章主角的关系演进与拉扯方向（自然语言简述）',
          required: true,
        },
        curiosityHook: {
          type: 'string',
          description: '挂在此人身上的好奇心钩子（反常、隐瞒或过往，禁告示牌式灌输）',
          required: true,
        },
        selfActualization: {
          type: 'string',
          description: '让玩家借行动展现自我的具体对手戏舞台',
          required: true,
        },
        freshnessNote: {
          type: 'string',
          description: '对照历章手账与其他角色的新鲜感校验说明',
          required: true,
        },
        directionBrief: {
          type: 'string',
          description: '给中层流向设计器执行的紧凑走向简报（≤120字，去文风、无内部术语）',
          required: true,
        },
        replanFlow: {
          type: 'boolean',
          description: '是否触发中层 FlowDesigner 重新规划 1～4 个盲盒节点',
          required: true,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(
        args: {
          chapterLead: string;
          leadAction: DirectionLeadAction;
          relationshipArc: string;
          curiosityHook: string;
          selfActualization: string;
          freshnessNote: string;
          directionBrief: string;
          replanFlow: boolean;
        },
        exec: any,
      ) {
        const host = self.runtime();
        const { gameId, chapterId, wakeCtx } = resolveDirectionTargetFromAgent(
          host,
          exec?.agent,
          self.activeWakesBySession,
          self.activeWakesByChapter,
        );

        const leadAction = args.leadAction;
        if (leadAction !== 'set' && leadAction !== 'keep' && leadAction !== 'switch') {
          throw new Error(`无效的 leadAction：${String(leadAction)}，仅支持 set / keep / switch`);
        }

        const fieldsToCheck: [string, string][] = [
          ['chapterLead', args.chapterLead ?? ''],
          ['relationshipArc', args.relationshipArc ?? ''],
          ['curiosityHook', args.curiosityHook ?? ''],
          ['selfActualization', args.selfActualization ?? ''],
          ['freshnessNote', args.freshnessNote ?? ''],
          ['directionBrief', args.directionBrief ?? ''],
        ];
        for (const [label, value] of fieldsToCheck) {
          if (!value.trim()) {
            throw new Error(`set_chapter_direction 缺少必填字段：${label}`);
          }
          assertNoMetadataLeak(value, {
            categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
            label,
          });
        }

        const saved = writeChapterDirection(host.workspace, gameId, chapterId, {
          chapterLead: args.chapterLead.trim(),
          leadAction,
          relationshipArc: args.relationshipArc.trim(),
          curiosityHook: args.curiosityHook.trim(),
          selfActualization: args.selfActualization.trim(),
          freshnessNote: args.freshnessNote.trim(),
          directionBrief: clipText(args.directionBrief.trim(), 120),
        });

        let replanTriggered = false;
        let replanResult: ChapterFlowState | undefined;
        if (args.replanFlow === true && wakeCtx?.onReplanFlow) {
          replanTriggered = true;
          const res = await wakeCtx.onReplanFlow(saved, {
            gameId,
            chapterId,
            packet: wakeCtx.packet,
          });
          if (res) {
            replanResult = res;
          }
        }

        if (wakeCtx) {
          wakeCtx.action = 'set_chapter_direction';
          wakeCtx.direction = saved;
          wakeCtx.replanTriggered = replanTriggered;
          if (replanResult) {
            wakeCtx.replanResult = replanResult;
          }
        }

        return JSON.stringify({
          ok: true,
          version: saved.version,
          chapterLead: saved.chapterLead,
          leadAction: saved.leadAction,
          replanTriggered,
        });
      },
    });

    const setStageCueTool = defineTool({
      name: 'set_stage_cue',
      description:
        '大方向与主角不变时，下发一条 ≤50 字的临时本轮微调提示（被动拉取，1～2 轮自动过期，绝不主动唤醒正文）。',
      isConcurrencySafe: () => false,
      parameters: {
        cue: {
          type: 'string',
          description: '≤50 字的紧凑微调提示（去文风、无内部术语）',
          required: true,
        },
        ttlTurns: {
          type: 'number',
          description: '有效轮次（1 或 2，默认 2）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args: { cue: string; ttlTurns?: number }, exec: any) {
        const host = self.runtime();
        const { gameId, chapterId, wakeCtx } = resolveDirectionTargetFromAgent(
          host,
          exec?.agent,
          self.activeWakesBySession,
          self.activeWakesByChapter,
        );
        const rawCue = (args.cue ?? '').trim();
        if (!rawCue) {
          throw new Error('set_stage_cue 的 cue 不能为空');
        }
        assertNoMetadataLeak(rawCue, {
          categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
          label: 'stageCue',
        });

        const normalizedCue = clipText(rawCue, MAX_STAGE_CUE_CHARS);
        const ttl = args.ttlTurns === 1 ? 1 : 2;
        const current = readDirectionChannelState(host.workspace, gameId, chapterId);
        writeDirectionChannelState(host.workspace, gameId, chapterId, {
          ...current,
          activeCue: {
            cue: normalizedCue,
            remainingTurns: ttl,
            setAt: new Date().toISOString(),
          },
        });

        if (wakeCtx) {
          wakeCtx.action = 'set_stage_cue';
        }

        return JSON.stringify({
          ok: true,
          cue: normalizedCue,
          remainingTurns: ttl,
        });
      },
    });

    const keepDirectionTool = defineTool({
      name: 'keep_direction',
      description: '维持当前章节主角、走向与节点不变（零下游开销快速通道）。',
      isConcurrencySafe: () => true,
      parameters: {
        note: {
          type: 'string',
          description: '可选简短导演备忘（仅留在当前后台会话内）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args: { note?: string }, exec: any) {
        const host = self.runtime();
        const { wakeCtx } = resolveDirectionTargetFromAgent(
          host,
          exec?.agent,
          self.activeWakesBySession,
          self.activeWakesByChapter,
        );
        const note = args?.note?.trim() || undefined;
        if (wakeCtx) {
          wakeCtx.action = 'keep_direction';
          if (note) wakeCtx.note = note;
        }
        return JSON.stringify({ ok: true, kept: true });
      },
    });

    return [setChapterDirectionTool, setStageCueTool, keepDirectionTool];
  }

  override validateTurnStop(agent: Agent): string | undefined {
    const active = agent?.id ? this.activeWakesBySession.get(agent.id) : undefined;
    if (!active) return undefined;
    if (active.action === 'none') {
      return '本轮尚未调用任何通道工具，请按成本从低到高调用 keep_direction、set_stage_cue 或 set_chapter_direction 之一后再结束本轮。';
    }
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
    ws: TarvenHostRuntime['workspace'],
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
    config: Partial<TarvenPluginConfig> | undefined,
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
   * Mounts the `tarven-direction-designer` preset on BOTH `create` and `resume`.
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
    });

    return { sessionId, agent: created.agent, isFreshSession: true };
  }

  private buildChapterSeedBlock(gameId: string, chapterId: string): string {
    const ws = this.runtime().workspace;
    const chapter = ws.readChapter(gameId, chapterId);
    const player = ws.readPlayerCharacter(gameId);
    const characters = ws.listCharacters(gameId).slice(0, 20);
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

  private buildWakePacketText(packet: DirectorWakePacket): string {
    const newCharBlock =
      packet.newCharacters && packet.newCharacters.length > 0
        ? `新登场人物：\n${packet.newCharacters
            .map((c) => `- ${c.name}${c.gender ? `（${c.gender}）` : ''}：${clipText(c.brief, 50)}`)
            .join('\n')}`
        : '';

    return [
      `<wake_packet reason="${packet.wakeReason}">`,
      `外部客观分流信号：\n${formatDecisionSignals(packet.decisionSignals)}`,
      `中层节点状态：${formatFlowSnapshot(packet.flowSnapshot)}`,
      ...(newCharBlock ? [newCharBlock] : []),
      `增量对话：\n${formatDeltaTurns(packet.deltaTurns)}`,
      `请基于以上增量信息，择一调用 keep_direction / set_stage_cue / set_chapter_direction。`,
      `</wake_packet>`,
    ].join('\n\n');
  }

  /**
   * Optionally buffer incremental turn context into a live resident DirectionDesigner session
   * without waking the LLM (`agent.inject`). No-op if the session is not currently resident.
   */
  injectDelta(params: {
    gameId: string;
    chapterId: string;
    deltaTurns: readonly TranscriptTurnInput[];
    note?: string;
  }): boolean {
    const host = this.runtime();
    const state = readDirectionChannelState(host.workspace, params.gameId, params.chapterId);
    if (!state.sessionId) return false;
    const live: Agent | undefined = (host.ctx as any).agents?.get?.(state.sessionId);
    if (!live || typeof live.inject !== 'function') return false;
    const text = [
      '<delta_note>',
      ...(params.note?.trim() ? [params.note.trim()] : []),
      formatDeltaTurns(params.deltaTurns),
      '</delta_note>',
    ].join('\n');
    live.inject(
      createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'tarven-direction-delta' } as any,
      }),
    );
    return true;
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
      if (stateBefore.wakeCount >= MAX_DIRECTION_WAKES_BEFORE_ROTATION) {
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
        this.defaultTimeoutMs,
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
          packet: params.packet,
          onReplanFlow: params.onReplanFlow,
          action: 'none',
          direction: readChapterDirection(ws, params.gameId, params.chapterId),
          replanTriggered: false,
        };
        this.activeWakesByChapter.set(key, wakeCtx);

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

          const stateNow = readDirectionChannelState(ws, params.gameId, params.chapterId);
          const needsSeed = rotated || stateNow.wakeCount === 0;
          const messageText = needsSeed
            ? `${this.buildChapterSeedBlock(params.gameId, params.chapterId)}\n\n${this.buildWakePacketText(params.packet)}`
            : this.buildWakePacketText(params.packet);

          const onAbort = () => existing.agent.cancel?.({ kind: 'user' });
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            existing.agent.followup(
              createUserMessage({
                content: [{ type: 'text', text: messageText }],
                source: { kind: 'user' } as any,
              }),
            );
            await existing.agent.whenIdle();
            signal.throwIfAborted();
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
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
          const messageText = `${this.buildChapterSeedBlock(params.gameId, params.chapterId)}\n\n${this.buildWakePacketText(params.packet)}`;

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
                prompt: [{ type: 'text', text: messageText }],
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

            const onAbort = () => created.agent.cancel?.({ kind: 'user' });
            signal.addEventListener('abort', onAbort, { once: true });
            try {
              created.agent.followup(
                createUserMessage({
                  content: [{ type: 'text', text: messageText }],
                  source: { kind: 'user' } as any,
                }),
              );
              await created.agent.whenIdle();
              signal.throwIfAborted();
            } finally {
              signal.removeEventListener('abort', onAbort);
            }
          }
        }

        const latestState = readDirectionChannelState(ws, params.gameId, params.chapterId);
        const updatedState = writeDirectionChannelState(ws, params.gameId, params.chapterId, {
          ...latestState,
          sessionId,
          wakeCount: latestState.wakeCount + 1,
          lastWakeSeq: params.packet.latestSeq ?? latestState.lastWakeSeq,
          lastWakeTurn: params.packet.currentTurn ?? latestState.lastWakeTurn,
        });

        return {
          sessionId,
          wakeCount: updatedState.wakeCount,
          rotated,
          action: wakeCtx.action,
          direction: wakeCtx.direction ?? readChapterDirection(ws, params.gameId, params.chapterId),
          channelState: updatedState,
          replanTriggered: wakeCtx.replanTriggered,
          ...(wakeCtx.replanResult ? { replanResult: wakeCtx.replanResult } : {}),
          ...(wakeCtx.note ? { note: wakeCtx.note } : {}),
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
