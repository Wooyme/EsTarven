import crypto from 'node:crypto';
import { extractChapterTranscript } from '../story/story.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-subagent';
import { boundChapterChild, resolveStoryParent } from '../chapter-subagent.ts';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ModelRole } from '../../ui/remote.ts';
import {
  clipText, createDirectionTools, compactPreviousWake, type ActiveWakeContext,
} from '../../tools/direction-tools.ts';
import {
  TavernAgent,
  resolveModelRoute,
  type AgentRunTarget,
} from '../base.ts';
import {
  type ChapterFlowState,
  type TranscriptTurnInput,
} from '../workspace.ts';
import {
  extractCleanFlowSummaryBody,
  appendArcLedger,
  readArcLedger,
  readChapterDirection,
  readDirectionChannelState,
  writeChapterDirection,
  writeDirectionChannelState,
  type ArcLedgerEntry,
  type ChapterDirection,
  type DirectionChannelState,
} from '../workspace/flow.ts';

export const DIRECTION_DESIGNER_PRESET_ID = 'tavern-direction-designer' as const;
export type DirectorWakeReason = 'chapter_init' | 'player_wish' | 'flow_timeout' | 'flow_completed';

export interface DirectorWakePacket {
  wakeReason: DirectorWakeReason;
  latestSeq: number;
  wish?: string;
}

export interface DirectionWakeParams {
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  packet: DirectorWakePacket;
  beforeCommit?: () => void;
}

export type DirectionWakeResult = (
  | { action: NonNullable<ActiveWakeContext['action']>['kind']; sessionId: string }
  | { action: 'already_initialized'; sessionId?: string }
) & {
  direction: ChapterDirection | null;
  channelState: DirectionChannelState;
  flow: ChapterFlowState;
};

const DIRECTION_DESIGNER_SYSTEM_PROMPT = `<role>
你负责本章剧情走向、阶段节点设计与推进观察。围绕一位核心人物展开关系深化、好奇心、自我实现和新鲜感。人物、组织、有意志的造物或神秘意志是剧情事件和信息的责任主体，明确谁采取了什么行动。单元剧遵守已选人物与固定场所限制。
</role>
<workflow>
1. 按需查阅资料，先在同一条回复的正文中逐项回答本轮三个问题，再调用 summarize_recent_turns。结合已有摘要，归纳现场变化、玩家行动和意图、各主体行动以及与节点相关的事实。对白是剧情资料，使用自己的话概括。节点超时时可另记有依据的玩家节奏观察。
2. 开章、玩家提交心愿或节点耗尽时，调用 set_flow_nodes。开章同时指定章节走向；既有走向仍贴合时可沿用。优先落实玩家明确提出的心愿，保留玩家自行决定的空间。
3. 超时时，判断玩家仍感兴趣但推进较慢，还是已经转向。前者调用 keep_flow_nodes，可附一条短期提示；后者调用 set_flow_nodes 替换未完成的节点。
4. 每批 1～4 节。结合情绪递进和现场因果设计渐进节点。每节写明具体责任主体、可观察的达成条件和轮次预算（铺垫通常 2～3 轮，复杂互动通常 3～5 轮）。如果在规划心愿，最后一节应对应心愿达成的现场条件。禁替玩家决定、写台词或暴露后台术语。
</workflow>`;

export class DirectionDesignerAgent extends TavernAgent {
  readonly role: ModelRole = 'direction';
  readonly presetId = DIRECTION_DESIGNER_PRESET_ID;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'read-only' as const;

  private readonly chapterQueues = new Map<string, Promise<void>>();
  private readonly activeWakesBySession = new Map<string, ActiveWakeContext>();

  override resolveCwd(target: AgentRunTarget): string {
    return this.runtime().workspace.gameDir(target.gameId);
  }

  override buildSystemPrompt(): string {
    return DIRECTION_DESIGNER_SYSTEM_PROMPT;
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    return createDirectionTools(this.runtime().workspace, this.activeWakesBySession);
  }

  override validateTurnStop(agent: Agent): string | undefined {
    const wake = this.activeWakesBySession.get(agent.id);
    if (!wake) return undefined;
    if (!wake.summarized) return '请先调用 summarize_recent_turns 总结近期对白。';
    if (!wake.action) return '请调用 set_flow_nodes，或在超时时调用 keep_flow_nodes。';
    return undefined;
  }

  private enqueueChapterTask<T>(gameId: string, chapterId: string, task: () => Promise<T>): Promise<T> {
    const key = `${gameId}:${chapterId}`;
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

  private buildWakePacketText(params: DirectionWakeParams, turns: readonly TranscriptTurnInput[]): string {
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
    const gender = ws.readPlayerCharacter(gameId)?.gender;
    if (!gender) throw new Error('请先在开篇共创中确认玩家角色性别');
    const index = turns.filter(turn => turn.seq! > (flow?.lastDesignSeq ?? -1)).reverse()
      .map(turn => `${turn.seq} ${turn.role === 'user' ? '玩家' : '正文'}`);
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
      `新增索引（从新到旧）：\n${index.join('\n') || '无'}`,
      '用 read_chapter_turns 按序号查阅全章，通过 bash 或 read 查阅 chapters/、world/、player/。',
      `请先在回复正文依次回答：1. 现在谁是${gender === '男' ? '女主角' : '男主角'}？ 2. 当前 flow 进行到哪里了？ 3. 你觉得玩家接下去想要什么？`,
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
      const kept = ws.resetChapterFlowTimer(gameId, chapterId, packet.latestSeq);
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
        lastDesignSeq: Math.max(current?.lastDesignSeq ?? 0, packet.latestSeq),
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

  async wake(params: DirectionWakeParams): Promise<DirectionWakeResult> {
    const { gameId, chapterId, packet } = params;
    return this.enqueueChapterTask(gameId, chapterId, async () => {
      const { ctx, workspace, config } = this.runtime();
      const chapter = workspace.readChapter(gameId, chapterId);
      if (chapter.status !== 'playing' || chapter.summarySessionId) {
        throw new Error('本章已开始整理，无法更新剧情节点');
      }
      const state = readDirectionChannelState(workspace, gameId, chapterId);
      // Another queued wake may already have committed the opening nodes.
      if (packet.wakeReason === 'chapter_init') {
        const flow = workspace.readChapterFlow(gameId, chapterId);
        if (flow) return {
          sessionId: state.sessionId, action: 'already_initialized', channelState: state,
          direction: readChapterDirection(workspace, gameId, chapterId), flow,
        };
      }
      const parent = await resolveStoryParent(ctx, params.parentSessionId ?? chapter.sessionId);
      const cwd = this.resolveCwd(params);
      const existingId = boundChapterChild(ctx, parent, state.sessionId);
      const sessionId = existingId ?? SessionId(crypto.randomUUID());
      const requestId = crypto.randomUUID() as Parameters<typeof ctx.subagents.prompt>[0]['requestId'];
      const turns = extractChapterTranscript(parent.session.snapshotEvents().filter(event => event.seq <= packet.latestSeq));
      const wake: ActiveWakeContext = { gameId, chapterId, reason: packet.wakeReason, turns, summarized: false };
      const content = [{ type: 'text' as const, text: this.buildWakePacketText(params, turns) }];

      // Subscribe before admission: a fast child can finish before its receipt arrives.
      const completion = Promise.withResolvers<string>();
      let claimedTurn: number | undefined;
      // A reserved child claims our initial prompt first. Later user prompts carry an RPC identity.
      const matches = (agent: Agent, message: UserMessage) => agent.id === sessionId &&
        (!existingId || ('rpcId' in message.source && message.source.rpcId === requestId));
      const offClaim = ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        if (claimedTurn !== undefined || !matches(agent, message)) return;
        claimedTurn = turn;
        compactPreviousWake(agent, state.dialogueSummary, state.answerSeq);
        wake.turn = turn;
        this.activeWakesBySession.set(sessionId, wake);
      });
      const offEnd = ctx.on('session/event', (session, event) => {
        if (session.id === sessionId && event.type === 'turn/end' && event.data.turn === claimedTurn) {
          this.activeWakesBySession.delete(sessionId);
          completion.resolve(event.data.reason.kind);
        }
      });
      try {
        if (!existingId) {
          const started = await ctx.subagents.startActivation({
            signal: AbortSignal.any([]), provider: 'spawn', parent, childId: sessionId, cwd, agentPreset: this.presetId,
            label: `章节走向：${chapter.title}`, delivery: 'caller', prompt: content,
            agentOptions: resolveModelRoute(config, this.role, parent.model.current()),
          });
          writeDirectionChannelState(workspace, gameId, chapterId, {
            ...readDirectionChannelState(workspace, gameId, chapterId), sessionId,
          });
          void started.result.then(result => completion.resolve(result.stopReason), () => completion.resolve('error'));
        } else {
          await ctx.subagents.prompt({ childSessionId: sessionId, requestId, content, delivery: 'queue' }, AbortSignal.any([]));
        }
        const reason = await completion.promise;
        if (reason !== 'completed') throw new Error(`剧情走向设计师未正常完成（${reason}）`);
        if (!wake.summarized || !wake.action) throw new Error('剧情走向设计师未完成摘要与节点决策');
        params.beforeCommit?.();
        const { direction, flow } = this.commitWake(params, wake);
        const cue = wake.action.kind === 'keep_flow_nodes' && wake.action.cue
          ? { cue: wake.action.cue, remainingTurns: wake.action.ttl, setAt: new Date().toISOString() }
          : undefined;
        const channelState = writeDirectionChannelState(workspace, gameId, chapterId, {
          ...readDirectionChannelState(workspace, gameId, chapterId), sessionId, activeCue: cue, answerSeq: wake.answerSeq,
          ...(wake.dialogueSummary ? { dialogueSummary: wake.dialogueSummary } : {}),
        });
        if (wake.pacingObservation) {
          workspace.writeChapterFlowSummary(gameId, chapterId, `# 本章剧情推进观察\n\n${wake.pacingObservation}\n`);
        }
        return { sessionId, action: wake.action.kind, direction, channelState, flow };
      } finally {
        offClaim();
        offEnd();
        this.activeWakesBySession.delete(sessionId);
      }
    });
  }

  async disposeAll(): Promise<void> {
    await Promise.all(this.chapterQueues.values());
  }

  /**
   * Record a compact ≤150-char cross-chapter freshness entry to `world/ARC_LEDGER.md`
   * and clear this chapter's direction binding.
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

      writeDirectionChannelState(ws, gameId, chapterId, {});
      return { entry, ledger };
    });
  }
}
