import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import {
  OBSERVER_DOMAINS,
  type ChapterRecord,
  type ChapterWishPublic,
  type ConsultationReviewRow,
  type DashboardState,
  type FeedbackInput,
  type GameInfo,
  type GameSummary,
  type ModelRole,
  type ObserverDomain,
  type PlayerCharacter,
  type PreferenceCorrectionInput,
  type TarvenRpcMap,
} from '../ui/remote.ts';
import {
  TarvenAgent,
  getOptionalService,
  resolveModelRoute,
  type ConsultationReviewGatePort,
  type ObserverCoordinatorPort,
  type SessionBinding,
  type TarvenHostRuntime,
  type TarvenPluginConfig,
} from './base.ts';
import {
  CharacterDesignerAgent,
  ConsultationReviewGate,
  DIRECTION_DESIGNER_PRESET_ID,
  DirectionDesignerAgent,
  FlowDesignerAgent,
  SceneDesignerAgent,
  type DirectorDecisionSignals,
  type DirectorFlowSnapshot,
  type DirectorWakeReason,
} from './designers/index.ts';
import {
  DEFAULT_OPENROUTER_DECISION_MODEL,
  createDefaultDecisionEngine,
  registerDefaultStoryDecisions,
  type DecisionContext,
  type DecisionEngine,
  type DecisionTurnSnippet,
} from '../decision/index.ts';
import {
  CharacterObserverAgent,
  FlowObserverAgent,
  ObserverCoordinator,
  PlotObserverAgent,
  SceneObserverAgent,
  WorldObserverAgent,
  WritingObserverAgent,
  type FlowTimeoutObservationResult,
} from './observers/index.ts';
import {
  ArchiveAgent,
  CoCreationAgent,
  StoryAgent,
  effectiveAssistantMessageIds,
  extractChapterTranscript,
} from './story/index.ts';
import { GameWorkspace, type ChapterDirection, type ChapterFlowState, type TranscriptTurnInput } from './workspace.ts';
import { SaveDeletion, SaveDeletionError } from './save-deletion.ts';

const PRESET_ROLE_BY_ID: Readonly<Record<string, ModelRole>> = {
  [DIRECTION_DESIGNER_PRESET_ID]: 'direction',
  'tarven-archive': 'archive',
  'tarven-character': 'character',
  'tarven-scene': 'scene',
  'tarven-flow': 'flow',
  'tarven-flow-observer': 'flowObserver',
  'tarven-character-observer': 'characterObserver',
  'tarven-plot-observer': 'plotObserver',
  'tarven-world-observer': 'worldObserver',
  'tarven-scene-observer': 'sceneObserver',
  'tarven-writing-observer': 'writingObserver',
};

const PERIODIC_DIRECTION_CHECKIN_TURNS = 8;

function inferFeedbackDomain(input: FeedbackInput): ObserverDomain | 'shared' {
  if (input.explicitDomain && OBSERVER_DOMAINS.includes(input.explicitDomain)) {
    return input.explicitDomain;
  }
  switch (input.uiEntry) {
    case 'message_plot':
    case 'flow_archive':
      return 'plot';
    case 'message_writing':
      return 'writing';
    case 'character_card':
      return 'character';
    case 'location_card':
      return 'scene';
    case 'world_setting':
      return 'world';
    default:
      if (input.target.type === 'character') return 'character';
      if (input.target.type === 'location') return 'scene';
      if (input.target.type === 'world_setting') return 'world';
      return 'shared';
  }
}

/**
 * Polymorphic registry of all Tarven `TarvenAgent` instances, DecisionEngine,
 * model routing, and Typert Remote host service (`ctx.tarven`).
 */
export class TarvenService extends TypertRemoteService implements TarvenHostRuntime {
  readonly ctx: Context;
  readonly config: TarvenPluginConfig;
  readonly workspace: GameWorkspace;
  readonly observers: ObserverCoordinatorPort;
  readonly reviews: ConsultationReviewGatePort;

  readonly coCreationAgent: CoCreationAgent;
  readonly storyAgent: StoryAgent;
  readonly directionDesigner: DirectionDesignerAgent;
  readonly decisionEngine: DecisionEngine;
  private readonly submittingWishes = new Set<string>();
  readonly archiveAgent: ArchiveAgent;
  readonly characterDesigner: CharacterDesignerAgent;
  readonly sceneDesigner: SceneDesignerAgent;
  readonly flowDesigner: FlowDesignerAgent;
  readonly flowObserver: FlowObserverAgent;
  readonly agentsByRole: Readonly<Record<Exclude<ModelRole, 'decision'>, TarvenAgent>>;

  private readonly configuredTopLevelAgents = new Map<Agent, { key: string; dispose: () => void }>();
  private readonly storyMicroAnchors = new Map<string, string>();
  private readonly turnWokeDirection = new Set<string>();
  private readonly disposeDefaultDecisions: () => void;
  private readonly saveDeletion: SaveDeletion;

  constructor(ctx: Context, config: TarvenPluginConfig) {
    super(ctx, 'tarven');
    this.ctx = ctx;
    this.config = config;
    this.workspace = new GameWorkspace(config.workspaceDirectory);

    const getRuntime = (): TarvenHostRuntime => this;

    this.coCreationAgent = new CoCreationAgent(getRuntime);
    this.storyAgent = new StoryAgent(getRuntime);
    this.directionDesigner = new DirectionDesignerAgent(getRuntime);
    this.archiveAgent = new ArchiveAgent(getRuntime);
    this.characterDesigner = new CharacterDesignerAgent(getRuntime);
    this.sceneDesigner = new SceneDesignerAgent(getRuntime);
    this.flowDesigner = new FlowDesignerAgent(getRuntime);
    this.flowObserver = new FlowObserverAgent(getRuntime, () => this.flowDesigner);

    const charObs = new CharacterObserverAgent(getRuntime);
    const plotObs = new PlotObserverAgent(getRuntime);
    const worldObs = new WorldObserverAgent(getRuntime);
    const sceneObs = new SceneObserverAgent(getRuntime);
    const writingObs = new WritingObserverAgent(getRuntime);

    this.agentsByRole = {
      coCreation: this.coCreationAgent,
      story: this.storyAgent,
      archive: this.archiveAgent,
      direction: this.directionDesigner,
      character: this.characterDesigner,
      scene: this.sceneDesigner,
      flow: this.flowDesigner,
      flowObserver: this.flowObserver,
      characterObserver: charObs,
      plotObserver: plotObs,
      worldObserver: worldObs,
      sceneObserver: sceneObs,
      writingObserver: writingObs,
    };

    this.observers = new ObserverCoordinator(getRuntime);
    this.saveDeletion = new SaveDeletion(ctx, this.workspace, async (gameId) => {
      await this.disposeGameDirectionSessions(gameId);
      await (this.observers.cancelGame?.(gameId) ?? this.observers.withStablePlayer(gameId, () => {}));
    });
    this.reviews = new ConsultationReviewGate(
      getRuntime,
      () => this.characterDesigner,
      () => this.sceneDesigner,
    );

    this.decisionEngine = createDefaultDecisionEngine({
      ctx,
      openRouter: {
        model: () => this.resolveDecisionOpenRouterModel(),
        ...(config.decisionTimeoutMs ? { timeoutMs: config.decisionTimeoutMs } : {}),
      },
      llmFallback: {
        route: () => this.resolveDecisionFallbackRoute(),
        ...(config.decisionTimeoutMs ? { timeoutMs: config.decisionTimeoutMs } : {}),
      },
      logger: (ctx as any).logger,
    });

    this.disposeDefaultDecisions = registerDefaultStoryDecisions(this.decisionEngine, {
      onLeadShift: async (ev) => {
        const { gameId, chapterId, sessionId } = ev.ctx;
        if (!gameId || !chapterId) return;
        this.turnWokeDirection.add(`${gameId}:${chapterId}`);
        await this.wakeDirectionForChapter({
          gameId,
          chapterId,
          sessionId,
          wakeReason: 'lead_shift_signal',
          decisionSignals: {
            leadShift: {
              target: ev.targetCharacterName,
              prob: ev.verdict.probability,
              confidence: ev.verdict.confidence,
            },
          },
        });
      },
      onArcPivot: async (ev) => {
        const { gameId, chapterId, sessionId } = ev.ctx;
        if (!gameId || !chapterId) return;
        this.turnWokeDirection.add(`${gameId}:${chapterId}`);
        await this.wakeDirectionForChapter({
          gameId,
          chapterId,
          sessionId,
          wakeReason: 'arc_stale_or_pivoted',
          decisionSignals: {
            arcStaleProb: ev.verdict.noul,
          },
        });
      },
      onFlowNodeReached: async (ev) => {
        const { gameId, chapterId, sessionId } = ev.ctx;
        if (!gameId || !chapterId) return;
        const current = this.workspace.readChapterFlow(gameId, chapterId);
        if (!current || current.status !== 'active' || current.currentNodeIndex !== ev.nodeIndex) {
          return;
        }
        const advanced = this.workspace.advanceChapterFlowNode(gameId, chapterId);
        if (advanced.status === 'completed') {
          this.turnWokeDirection.add(`${gameId}:${chapterId}`);
          await this.wakeDirectionForChapter({
            gameId,
            chapterId,
            sessionId,
            wakeReason: 'flow_completed',
          });
        }
      },
      onFlowDerailed: async (ev) => {
        const { gameId, chapterId, sessionId } = ev.ctx;
        if (!gameId || !chapterId) return;
        await this.scheduleFlowObserverTimeout({ gameId, chapterId, sessionId });
      },
      onPaddingDetected: (ev) => {
        const { gameId, chapterId } = ev.ctx;
        if (!gameId || !chapterId) return;
        const guidance = ev.severe
          ? '本轮务必交付实质进展（新信息、冲突升级或关系变化），严禁复述动作、清点道具或空洞写景'
          : '加快本轮推进节奏，优先交付实质信息或人物互动变化，减少过渡铺垫';
        this.setStoryMicroAnchor(gameId, chapterId, guidance);
      },
      onStyleViolation: (ev) => {
        const { gameId, chapterId } = ev.ctx;
        if (!gameId || !chapterId) return;
        this.setStoryMicroAnchor(
          gameId,
          chapterId,
          '严格贴合玩家当前文笔偏好与本篇基调，避开已指出的忌讳写法',
        );
      },
    });
  }

  private resolveDecisionOpenRouterModel(): string {
    const routes = this.config?.models?.get?.() ?? {};
    const configured = routes.decision;
    if (
      configured?.model?.trim() &&
      (!configured.provider?.trim() || configured.provider.trim() === 'openrouter')
    ) {
      return configured.model.trim();
    }
    return this.config.decisionModel?.trim() || DEFAULT_OPENROUTER_DECISION_MODEL;
  }

  private resolveDecisionFallbackRoute() {
    const defaultModel = getOptionalService(this.ctx, 'agentDefaultModel');
    const fallback = defaultModel?.currentSelection?.() ?? {};
    return resolveModelRoute(this.config, 'decision', fallback);
  }

  private microAnchorKey(gameId: string, chapterId: string): string {
    return `${gameId}:${chapterId}`;
  }

  private setStoryMicroAnchor(gameId: string, chapterId: string, guidance: string): void {
    const key = this.microAnchorKey(gameId, chapterId);
    const trimmed = guidance.trim();
    if (!trimmed) return;
    const existing = this.storyMicroAnchors.get(key);
    if (!existing) {
      this.storyMicroAnchors.set(key, trimmed);
      return;
    }
    if (!existing.includes(trimmed)) {
      this.storyMicroAnchors.set(key, `${existing}；${trimmed}`);
    }
  }

  peekStoryMicroAnchor(gameId: string, chapterId: string): string | undefined {
    return this.storyMicroAnchors.get(this.microAnchorKey(gameId, chapterId));
  }

  clearStoryMicroAnchor(gameId: string, chapterId: string): void {
    this.storyMicroAnchors.delete(this.microAnchorKey(gameId, chapterId));
  }

  private async disposeGameDirectionSessions(gameId: string): Promise<void> {
    if (!this.workspace.hasGame(gameId)) return;
    const chapters = this.workspace.listChapters(gameId);
    for (const chapter of chapters) {
      const key = this.microAnchorKey(gameId, chapter.id);
      this.storyMicroAnchors.delete(key);
      this.turnWokeDirection.delete(key);
      this.decisionEngine.clearCooldowns(key);
      await this.directionDesigner.disposeChapter(gameId, chapter.id).catch(() => undefined);
    }
  }

  getAgentByRole(role: ModelRole): TarvenAgent {
    if (role === 'decision') {
      throw new Error('决策判定模型使用直接 LLM 判定接口，不作为独立预设 Agent 挂载');
    }
    const agent = this.agentsByRole[role];
    if (!agent) {
      throw new Error(`未知 Tarven Agent 角色：${String(role)}`);
    }
    return agent;
  }

  tryResolveSession(sessionId: string): SessionBinding | undefined {
    if (!sessionId) return undefined;
    for (const summary of this.workspace.listGames()) {
      const game = this.workspace.getGame(summary.gameId);
      if (game.coCreationSessionId === sessionId) {
        return {
          gameId: game.gameId,
          phase: 'co_creation',
          isSummarySession: false,
        };
      }
      for (const chapter of this.workspace.listChapters(game.gameId)) {
        if (chapter.sessionId === sessionId) {
          return {
            gameId: game.gameId,
            chapterId: chapter.id,
            phase: 'playing',
            isSummarySession: false,
          };
        }
        if (chapter.summarySessionId === sessionId) {
          return {
            gameId: game.gameId,
            chapterId: chapter.id,
            phase: 'playing',
            isSummarySession: true,
          };
        }
      }
    }
    return undefined;
  }

  resolveSession(sessionId: string): SessionBinding {
    const resolved = this.tryResolveSession(sessionId);
    if (!resolved) {
      throw new Error('会话尚未绑定篇章');
    }
    this.saveDeletion.assertWritable(resolved.gameId);
    return resolved;
  }

  private async configureBoundTopLevelAgent(agent: Agent, binding: SessionBinding): Promise<void> {
    if (binding.isSummarySession) return;
    const targetKey = `${binding.phase}:${binding.gameId}:${binding.chapterId ?? ''}`;
    const existing = this.configuredTopLevelAgents.get(agent);
    if (existing?.key === targetKey) return;
    existing?.dispose();

    const ownerAgent = binding.phase === 'co_creation' ? this.coCreationAgent : this.storyAgent;
    const dispose = await ownerAgent.configureTopLevelSession(this.ctx, agent, {
      gameId: binding.gameId,
      ...(binding.chapterId ? { chapterId: binding.chapterId } : {}),
      sessionId: agent.id,
    });
    this.configuredTopLevelAgents.set(agent, { key: targetKey, dispose });
  }

  /**
   * Install Cordis host hooks: top-level tools, dynamic systemPrompt/context,
   * `turn/start` dynamic model selection, and Story turn/exposure tracking.
   */
  installHostHooks(): void {
    const ctx = this.ctx as any;
    this.storyAgent.installSessionListeners(this.ctx);

    if (ctx.tools) {
      for (const def of this.coCreationAgent.extraTools(this.ctx)) {
        ctx.tools.register(def, {
          when: ({ agent }: { agent: Agent }) => {
            if ((agent.session as any)?.header?.origin === 'subagent') return false;
            const b = this.tryResolveSession(agent.id);
            return b?.phase === 'co_creation' && !b.isSummarySession;
          },
        });
      }
      for (const def of this.storyAgent.extraTools(this.ctx)) {
        ctx.tools.register(def, {
          when: ({ agent }: { agent: Agent }) => {
            if ((agent.session as any)?.header?.origin === 'subagent') return false;
            const b = this.tryResolveSession(agent.id);
            return b?.phase === 'playing' && !b.isSummarySession;
          },
        });
      }
    }

    ctx.on('agent/created', async ({ agent }: { agent: Agent }) => {
      const header = agent.session.header;
      if (this.saveDeletion.blocks(header)) throw new Error('存档正在删除');
      if (header.origin === 'subagent') return;
      const bound = this.tryResolveSession(agent.id);
      if (bound && this.saveDeletion.isDeleting(bound.gameId)) throw new Error('存档正在删除');
      const scope = agent.ctx as any;

      scope.systemPrompt?.suppressRuntimeContext?.();
      scope.systemPrompt?.section?.({
        name: 'tarven-persona',
        order: 0,
        complete: true,
        interpolate: false,
        text: () => {
          const b = this.resolveSession(agent.id);
          return b.phase === 'co_creation'
            ? this.coCreationAgent.buildSystemPrompt()
            : this.storyAgent.buildSystemPrompt();
        },
      });
      scope.systemPrompt?.context?.({
        name: 'tarven-context',
        order: 250,
        required: true,
        interpolate: false,
        text: () => {
          const b = this.resolveSession(agent.id);
          return b.phase === 'co_creation'
            ? this.coCreationAgent.buildRuntimeContext({ gameId: b.gameId, sessionId: agent.id })
            : this.storyAgent.buildRuntimeContext({ gameId: b.gameId, chapterId: b.chapterId, sessionId: agent.id });
        },
      });

      if (bound) {
        await this.configureBoundTopLevelAgent(agent, bound);
      }
    });

    ctx.on('agent/disposed', ({ agent }: { agent: Agent }) => {
      this.configuredTopLevelAgents.delete(agent);
    });

    this.installAgentModels();
  }

  /**
   * Select role-specific model before step preparation on `turn/start` without mutating global defaults.
   */
  installAgentModels(): void {
    const ctx = this.ctx as any;
    ctx.on('session/event', (session: any, event: any) => {
      if (event?.type !== 'turn/start') return;
      const presetId: string | undefined = session?.header?.agentPreset;
      let role: ModelRole | undefined = presetId ? PRESET_ROLE_BY_ID[presetId] : undefined;
      if (!role) {
        const binding = this.tryResolveSession(session.id);
        if (!binding) return;
        role = binding.isSummarySession
          ? 'archive'
          : binding.phase === 'co_creation'
            ? 'coCreation'
            : 'story';
      }
      const agent = ctx.agents?.get?.(session.id);
      if (!agent?.model?.select) return;
      const current = agent.model.current?.() ?? ctx.agentDefaultModel?.currentSelection?.() ?? {};
      const route = resolveModelRoute(this.config, role, current);
      if (route.provider && route.model) {
        agent.model.select({ provider: route.provider, model: route.model });
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposeDefaultDecisions();
    for (const { dispose } of this.configuredTopLevelAgents.values()) {
      dispose();
    }
    this.configuredTopLevelAgents.clear();
    this.storyMicroAnchors.clear();
    this.turnWokeDirection.clear();
    this.reviews.dispose();
    await this.directionDesigner.disposeAll();
    await this.observers.dispose();
  }

  // ── Typert Remote RPC Handlers (`tarven/*`) ─────────────────────────────────

  async gamesList(_input: TarvenRpcMap['gamesList']['input'] = {}): Promise<GameSummary[]> {
    return this.workspace.listGames().filter(game => !this.saveDeletion.isDeleting(game.gameId));
  }

  async workspaceGames(
    _input: TarvenRpcMap['workspaceGames']['input'] = {},
  ): Promise<TarvenRpcMap['workspaceGames']['output']> {
    const rows = new Map<string, TarvenRpcMap['workspaceGames']['output'][number]>();
    for (const game of this.workspace
      .listGames()
      .filter((g): g is GameSummary & { workspaceId: string } => Boolean(g.workspaceId))) {
      rows.set(game.workspaceId, { workspaceId: game.workspaceId, gameId: game.gameId });
    }
    for (const { workspaceId, gameId } of this.saveDeletion.pending()) {
      rows.set(workspaceId, { workspaceId, gameId, deleting: true });
    }
    return [...rows.values()];
  }

  async gamesDelete(input: TarvenRpcMap['gamesDelete']['input']): Promise<TarvenRpcMap['gamesDelete']['output']> {
    try {
      if (typeof input?.workspaceId !== 'string' || typeof input.gameId !== 'string') {
        throw new SaveDeletionError('缺少工作区或存档标识');
      }
      const sessionIds = await this.saveDeletion.delete({ workspaceId: input.workspaceId, gameId: input.gameId });
      this.reviews.forgetGame?.(input.gameId);
      return { deleted: true, sessionIds };
    } catch (error) {
      this.ctx.logger.warn('删除存档失败：%s', error);
      const message = error instanceof SaveDeletionError ? error.message : '存档删除未完成，请重试';
      throw new RemoteError('gateway/bad-request', message, {}, { cause: error });
    }
  }

  async workspaceState(input: TarvenRpcMap['workspaceState']['input']): Promise<DashboardState | null> {
    if (!input?.workspaceId) return null;
    const match = this.workspace.listGames().find((g) => g.workspaceId === input.workspaceId);
    if (!match || this.saveDeletion.isDeleting(match.gameId)) return null;
    return this.state({ gameId: match.gameId });
  }

  async state(input: TarvenRpcMap['state']['input'] = {}): Promise<DashboardState> {
    const binding = input.dshSessionId ? this.resolveSession(input.dshSessionId) : undefined;
    const selectedGameId = binding?.gameId ?? input.gameId;
    const ctx = this.ctx as any;

    let effectiveIds: ReadonlySet<string> | undefined;
    if (selectedGameId && binding?.chapterId && this.workspace.hasGame(selectedGameId)) {
      const ch = this.workspace.readChapter(selectedGameId, binding.chapterId);
      const liveSession = ch.sessionId ? ctx.agents?.get?.(ch.sessionId)?.session : undefined;
      if (liveSession?.snapshotEvents) {
        effectiveIds = effectiveAssistantMessageIds(liveSession.snapshotEvents());
      }
    }

    const baseState = this.workspace.buildDashboardState({
      gameId: selectedGameId,
      chapterId: binding?.chapterId,
      feedbackFailures: selectedGameId
        ? this.observers.getFailures(selectedGameId, input.dshSessionId)
        : [],
      effectiveMessageIds: effectiveIds,
    });

    if (baseState.game && baseState.chapter?.summarySessionId) {
      const draftView = this.archiveAgent.getDraftView(baseState.game.gameId, baseState.chapter.id);
      if (draftView) {
        baseState.summary = draftView;
      }
    }

    return baseState;
  }

  async bind(input: TarvenRpcMap['bind']['input']): Promise<{ ok: true }> {
    const dshSessionId = input?.dshSessionId?.trim();
    const gameId = input?.gameId?.trim();
    if (!dshSessionId || !gameId) {
      throw new Error('缺少会话标识或篇章编号');
    }
    this.saveDeletion.assertWritable(gameId);

    const existing = this.tryResolveSession(dshSessionId);
    if (existing) {
      if (existing.gameId !== gameId) {
        throw new Error('该会话已绑定到其他篇章');
      }
      if (existing.chapterId && input.chapterId && existing.chapterId !== input.chapterId) {
        throw new Error('该会话已绑定到其他章节');
      }
      const live = (this.ctx as any).agents?.get?.(dshSessionId);
      if (live) await this.configureBoundTopLevelAgent(live, existing);
      return { ok: true };
    }

    const game = this.workspace.getGame(gameId);
    if (game.phase === 'co_creation' && !input.chapterId) {
      if (game.coCreationSessionId && game.coCreationSessionId !== dshSessionId) {
        throw new Error('当前共创阶段已绑定另一个会话');
      }
      this.workspace.updateGameMeta(gameId, { coCreationSessionId: dshSessionId });
    } else {
      const chapters = this.workspace.listChapters(gameId);
      const chapterId =
        input.chapterId?.trim() ||
        chapters.find((c) => c.kind === 'mainline' && c.status !== 'archived')?.id;
      if (!chapterId) {
        throw new Error('未找到可绑定的进行中章节');
      }
      this.workspace.bindChapterSession(gameId, chapterId, dshSessionId);
    }

    const updatedBinding = this.resolveSession(dshSessionId);
    const liveAgent = (this.ctx as any).agents?.get?.(dshSessionId);
    if (liveAgent) {
      await this.configureBoundTopLevelAgent(liveAgent, updatedBinding);
    }
    return { ok: true };
  }

  async gamesCoCreateStart(
    input: TarvenRpcMap['gamesCoCreateStart']['input'] = {},
  ): Promise<{ game: GameInfo }> {
    const { gameId, inheritFromGameId, inheritSetupFromGameId } = input;
    const createFn = () => {
      if (gameId && this.saveDeletion.isDeleting(gameId)) throw new Error('存档正在删除');
      if (inheritFromGameId) this.saveDeletion.assertWritable(inheritFromGameId);
      if (inheritSetupFromGameId) this.saveDeletion.assertWritable(inheritSetupFromGameId);
      return this.workspace.createGame({
        gameId: gameId || undefined,
        inheritFromGameId,
        inheritSetupFromGameId,
      });
    };

    let game = inheritFromGameId
      ? await this.observers.withStablePlayer(inheritFromGameId, createFn)
      : createFn();

    const ctx = this.ctx as any;
    if (ctx.workspaceRegistry?.create) {
      try {
        const wsRecord = await ctx.workspaceRegistry.create(
          this.workspace.gameDir(game.gameId),
          game.title,
        );
        const workspaceId: string | undefined = wsRecord?.id ?? wsRecord?.workspaceId;
        if (workspaceId) {
          game = this.workspace.updateGameMeta(game.gameId, { workspaceId });
        }
      } catch {
        // Optional workspace registration in headless/unit environments
      }
    }

    if (input.dshSessionId?.trim()) {
      await this.bind({ dshSessionId: input.dshSessionId.trim(), gameId: game.gameId });
      game = this.workspace.getGame(game.gameId);
    }

    return { game };
  }

  async gamesConfirmCoCreation(
    input: TarvenRpcMap['gamesConfirmCoCreation']['input'],
  ): Promise<{ game: GameInfo; chapter: ChapterRecord }> {
    this.saveDeletion.assertWritable(input.gameId);
    const result = this.workspace.confirmCoCreation(input.gameId);
    const ctx = this.ctx as any;
    if (result.game.workspaceId && ctx.workspaceRegistry?.rename) {
      await ctx.workspaceRegistry.rename(result.game.workspaceId, result.game.title).catch(() => undefined);
    }
    return result;
  }

  async chaptersCreate(
    input: TarvenRpcMap['chaptersCreate']['input'],
  ): Promise<{ chapter: ChapterRecord }> {
    this.saveDeletion.assertWritable(input.gameId);
    const chapter = this.workspace.createChapter(input.gameId, {
      kind: input.kind,
      characterIds: input.characterIds,
      locationId: input.locationId,
      opening: input.opening,
    });
    return { chapter };
  }

  async chaptersEnd(
    input: TarvenRpcMap['chaptersEnd']['input'],
  ): Promise<{ parentSessionId: string; childSessionId: string; mode: 'continuable' }> {
    const binding = this.resolveSession(input.dshSessionId);
    const chapterId = input.chapterId?.trim() || binding.chapterId;
    if (!chapterId || (binding.chapterId && binding.chapterId !== chapterId)) {
      throw new Error('当前会话不属于目标章节');
    }
    const chapter = this.workspace.readChapter(binding.gameId, chapterId);
    const opened = await this.saveDeletion.track(binding.gameId, () => this.archiveAgent.openOrResumeArchiveSession({
      gameId: binding.gameId,
      chapterId,
      parentSessionId: chapter.sessionId ?? input.dshSessionId,
    }));
    return {
      parentSessionId: chapter.sessionId ?? input.dshSessionId,
      childSessionId: opened.summarySessionId,
      mode: 'continuable',
    };
  }

  async chaptersConfirm(input: TarvenRpcMap['chaptersConfirm']['input']): Promise<ChapterRecord> {
    const binding = this.resolveSession(input.dshSessionId);
    if (!binding.chapterId) {
      throw new Error('当前会话未绑定章节');
    }
    const chapter = this.workspace.readChapter(binding.gameId, binding.chapterId);
    if (chapter.summarySessionId && chapter.summarySessionId !== input.dshSessionId) {
      throw new Error('请在章节整理会话中点击确认归档');
    }
    const chapterId = binding.chapterId;
    return this.saveDeletion.track(binding.gameId, () => this.archiveAgent.confirmArchive({
      gameId: binding.gameId,
      chapterId,
      version: input.version,
    }));
  }

  async chaptersCancel(
    input: TarvenRpcMap['chaptersCancel']['input'],
  ): Promise<{ sessionId?: string }> {
    const binding = this.resolveSession(input.dshSessionId);
    if (!binding.chapterId) {
      throw new Error('当前会话未绑定章节');
    }
    const chapterId = binding.chapterId;
    return this.saveDeletion.track(binding.gameId, () => this.archiveAgent.cancelArchive({
      gameId: binding.gameId,
      chapterId,
    }));
  }

  async sessionEdit(input: TarvenRpcMap['sessionEdit']['input']): Promise<{ draft: string }> {
    const binding = this.resolveSession(input.dshSessionId);
    if (!binding.chapterId || binding.isSummarySession) {
      throw new Error('只有进行中的故事正文会话支持撤回或重新生成');
    }
    const { gameId, chapterId } = binding;
    return this.saveDeletion.track(gameId, async () => {
      if (input.action === 'undo') {
        const undone = await this.storyAgent.undoLastTurn({
          gameId,
          chapterId,
          sessionId: input.dshSessionId,
          expectedMessageId: input.expectedMessageId,
        });
        return { draft: undone.restoredInput };
      }
      if (input.action === 'regenerate') {
        if (!input.domain) throw new Error('重新生成前请选择反馈领域');
        await this.storyAgent.regenerateLastTurn({
          gameId,
          chapterId,
          sessionId: input.dshSessionId,
          domain: input.domain,
          reason: input.reason,
          expectedMessageId: input.expectedMessageId,
        });
        return { draft: '' };
      }
      throw new Error(`未知会话编辑动作：${String(input.action)}`);
    });
  }

  async archivesEdit(input: TarvenRpcMap['archivesEdit']['input']): Promise<ChapterRecord> {
    this.saveDeletion.assertWritable(input.gameId);
    return this.workspace.editArchivedChapter(input.gameId, input.chapterId, {
      revision: input.revision,
      events: input.events,
      continuation: input.continuation,
    });
  }

  async archivesSource(
    input: TarvenRpcMap['archivesSource']['input'],
  ): Promise<{ id: string; text: string; lineCount: number }> {
    const source = this.workspace.readChapterSource(input.gameId, input.chapterId);
    return {
      id: source.id,
      text: source.text,
      lineCount: source.lineCount,
    };
  }

  async consultationsState(
    input: TarvenRpcMap['consultationsState']['input'],
  ): Promise<ConsultationReviewRow[]> {
    if (!input?.dshSessionId) return [];
    return this.reviews.state(input.dshSessionId);
  }

  async consultationsDecide(
    input: TarvenRpcMap['consultationsDecide']['input'],
  ): Promise<ConsultationReviewRow> {
    const review = this.reviews.state(input.dshSessionId).find(row => row.id === input.id);
    if (!review) return this.reviews.decide(input);
    return this.saveDeletion.track(review.gameId, () => this.reviews.decide(input));
  }

  async playerCharacterUpdate(
    input: TarvenRpcMap['playerCharacterUpdate']['input'],
  ): Promise<PlayerCharacter> {
    const gameId =
      input.gameId?.trim() ||
      (input.dshSessionId ? this.resolveSession(input.dshSessionId).gameId : undefined);
    if (!gameId) {
      throw new Error('缺少篇章标识，无法保存主角资料');
    }
    this.saveDeletion.assertWritable(gameId);
    return this.workspace.updatePlayerCharacter(gameId, {
      revision: input.revision,
      name: input.name,
      description: input.description,
    });
  }

  async feedback(
    input: TarvenRpcMap['feedback']['input'],
  ): Promise<{ accepted: true; feedbackEventId: string }> {
    const binding = input.dshSessionId ? this.tryResolveSession(input.dshSessionId) : undefined;
    const gameId = input.gameId?.trim() || binding?.gameId;
    if (!gameId) {
      throw new Error('缺少篇章标识，无法记录反馈');
    }
    this.saveDeletion.assertWritable(gameId);
    const domain = inferFeedbackDomain(input);
    const envelope = this.workspace.recordFeedback({
      gameId,
      chapterId: input.chapterId ?? binding?.chapterId,
      turnId: input.turnId,
      uiEntry: input.uiEntry,
      target: input.target,
      domain,
      polarity: input.polarity,
      continueSeeingRating: input.continueSeeingRating,
      exploreMore: input.exploreMore,
      freeText: input.freeText,
      scope: input.scope ?? 'long_term',
    });

    if (domain !== 'shared') {
      return this.observers.enqueueFeedback(envelope, input.dshSessionId);
    }
    return { accepted: true, feedbackEventId: envelope.eventId };
  }

  async preferenceCorrection(
    input: TarvenRpcMap['preferenceCorrection']['input'],
  ): Promise<{ ok: true; feedbackEventId?: string }> {
    const binding = input.dshSessionId ? this.tryResolveSession(input.dshSessionId) : undefined;
    const gameId = input.gameId?.trim() || binding?.gameId;
    if (!gameId) {
      throw new Error('缺少篇章标识，无法更新偏好');
    }
    this.saveDeletion.assertWritable(gameId);
    const directive = input.directive?.trim();
    if (!directive) {
      throw new Error('请输入具体的偏好说明或调整要求');
    }

    if (input.scope === 'current_game') {
      this.workspace.writeDirectionMd(gameId, directive, input.action ?? 'append');
      return { ok: true };
    }

    const domain: ObserverDomain =
      input.domain && OBSERVER_DOMAINS.includes(input.domain) ? input.domain : 'plot';
    const envelope = this.workspace.recordFeedback({
      gameId,
      chapterId: binding?.chapterId,
      uiEntry: 'preference_tab',
      target: { type: 'game', id: gameId },
      domain,
      polarity: 'undetermined',
      freeText: directive,
      scope: 'long_term',
    });
    const queued = this.observers.enqueueFeedback(envelope, input.dshSessionId);
    return { ok: true, feedbackEventId: queued.feedbackEventId };
  }

  private async readSessionEvents(sessionId: string | undefined): Promise<any[]> {
    if (!sessionId) return [];
    const ctx = this.ctx as any;
    const live = ctx.agents?.get?.(sessionId)?.session ?? ctx.sessions?.get?.(sessionId);
    if (live?.snapshotEvents) {
      return live.snapshotEvents();
    }
    if (ctx.sessionPersistence?.open) {
      try {
        const handle = await ctx.sessionPersistence.open(sessionId, 'read');
        try {
          return (await handle.read()).events;
        } finally {
          await handle.close();
        }
      } catch {
        return [];
      }
    }
    return [];
  }

  private async extractTurnsSinceSeq(
    sessionId: string | undefined,
    minSeq: number,
  ): Promise<{ turns: TranscriptTurnInput[]; latestSeq: number }> {
    const events = await this.readSessionEvents(sessionId);
    const allTurns = extractChapterTranscript(events);
    const latestSeq = events.reduce(
      (max, e) => (typeof e?.seq === 'number' && e.seq > max ? e.seq : max),
      0,
    );
    const turns = allTurns.filter((t) => t.seq === undefined || t.seq > minSeq);
    return {
      turns,
      latestSeq,
    };
  }

  async onChapterArchived(
    gameId: string,
    chapterId: string,
    summaryHint?: string,
  ): Promise<void> {
    const key = this.microAnchorKey(gameId, chapterId);
    this.storyMicroAnchors.delete(key);
    this.turnWokeDirection.delete(key);
    this.decisionEngine.clearCooldowns(key);
    await this.directionDesigner.recordChapterArchive(gameId, chapterId, summaryHint);
  }

  private buildFlowSnapshot(flow: ChapterFlowState | null): DirectorFlowSnapshot {
    if (!flow) return { status: 'none' };
    if (flow.status === 'completed') {
      return {
        status: 'completed',
        completedNodesCount: flow.nodes.length,
        totalNodesCount: flow.nodes.length,
      };
    }
    const activeNode = flow.nodes[flow.currentNodeIndex];
    return {
      status: 'active',
      ...(activeNode ? { currentNodeSummary: activeNode.summary, currentNodeOwners: activeNode.ownerNames, maxTurns: activeNode.maxTurns } : {}),
      turnCounter: flow.turnCounter,
      completedNodesCount: flow.currentNodeIndex,
      totalNodesCount: flow.nodes.length,
    };
  }

  private buildDecisionContext(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput?: string;
    agentOutput?: string;
    recentTurns: readonly TranscriptTurnInput[];
  }): DecisionContext {
    const { gameId, chapterId, sessionId, playerInput, agentOutput, recentTurns } = params;
    const chapter = this.workspace.readChapter(gameId, chapterId);
    const checkpoints = this.workspace.listTurnCheckpoints(gameId, chapterId);
    const turnNumber = checkpoints.length + (agentOutput ? 0 : 1);
    const direction = this.workspace.readChapterDirection(gameId, chapterId);
    const flow = this.workspace.readChapterFlow(gameId, chapterId);
    const activeNode =
      flow && flow.status === 'active' ? flow.nodes[flow.currentNodeIndex] : undefined;

    const allCharacters = this.workspace.listCharacters(gameId);
    const visibleCharacters =
      chapter.kind === 'episode'
        ? allCharacters.filter((c) => chapter.characterIds.includes(c.id))
        : allCharacters;
    const characters = visibleCharacters.slice(0, 20).map((c) => ({
      id: c.id,
      name: c.name,
      ...(c.gender ? { gender: c.gender } : {}),
    }));

    const leadCard = direction
      ? visibleCharacters.find((c) => c.name === direction.chapterLead)
      : undefined;

    const writingSummary = this.workspace.readObserverDocs(gameId, 'writing').summaryMd.trim();
    const directionTone = this.workspace.readDirectionMd(gameId).trim();
    const writingPrefs = [
      directionTone && directionTone !== '# 本篇故事基调' ? directionTone : '',
      writingSummary && writingSummary !== '# 当前偏好摘要' ? writingSummary : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const snippets: DecisionTurnSnippet[] = recentTurns.slice(-6).map((t) => ({
      role: t.role === 'user' ? 'player' : 'story',
      text: t.text.slice(0, 400),
    }));

    return {
      gameId,
      chapterId,
      sessionId,
      scopeKey: this.microAnchorKey(gameId, chapterId),
      turnNumber,
      ...(playerInput ? { playerInput } : {}),
      ...(agentOutput ? { agentOutput } : {}),
      recentTurns: snippets,
      ...(direction
        ? {
            activeDirection: {
              ...(leadCard ? { leadId: leadCard.id } : {}),
              leadName: direction.chapterLead,
              relationshipArc: direction.relationshipArc,
              curiosityHook: direction.curiosityHook,
              selfActualization: direction.selfActualization,
              directionBrief: direction.directionBrief,
            },
          }
        : {}),
      ...(activeNode && flow
        ? {
            activeFlow: {
              index: flow.currentNodeIndex,
              goal: activeNode.summary,
              owners: activeNode.ownerNames,
              turnCounter: flow.turnCounter,
              maxTurns: activeNode.maxTurns,
            },
          }
        : {}),
      characters,
      ...(writingPrefs ? { writingPrefs } : {}),
    };
  }

  async wakeDirectionForChapter(params: {
    gameId: string;
    chapterId: string;
    sessionId?: string;
    wakeReason: DirectorWakeReason;
    decisionSignals?: DirectorDecisionSignals;
  }): Promise<void> {
    if (this.saveDeletion.isDeleting(params.gameId)) return;
    const ctx = this.ctx as any;
    if (!ctx.agents?.create && !ctx.subagents?.startActivation) return;
    await this.saveDeletion.track(params.gameId, async () => {
      if (!this.workspace.hasGame(params.gameId)) return;
      const chapter = this.workspace.readChapter(params.gameId, params.chapterId);
      if (chapter.status !== 'playing' || chapter.summarySessionId) return;

      const targetSessionId = params.sessionId ?? chapter.sessionId;
      const channelState = this.workspace.readDirectionChannelState(params.gameId, params.chapterId);
      const { turns: deltaTurns, latestSeq } = await this.extractTurnsSinceSeq(
        targetSessionId,
        channelState.lastWakeSeq,
      );
      const checkpoints = this.workspace.listTurnCheckpoints(params.gameId, params.chapterId);
      const flow = this.workspace.readChapterFlow(params.gameId, params.chapterId);

      await this.directionDesigner.wake({
        gameId: params.gameId,
        chapterId: params.chapterId,
        ...(targetSessionId ? { parentSessionId: targetSessionId } : {}),
        packet: {
          wakeReason: params.wakeReason,
          latestSeq,
          currentTurn: checkpoints.length,
          deltaTurns: deltaTurns.slice(-6),
          ...(params.decisionSignals ? { decisionSignals: params.decisionSignals } : {}),
          flowSnapshot: this.buildFlowSnapshot(flow),
        },
        onReplanFlow: async (direction: ChapterDirection, meta) => {
          const currentChapter = this.workspace.readChapter(params.gameId, params.chapterId);
          if (currentChapter.status !== 'playing' || currentChapter.summarySessionId) {
            return;
          }
          return this.flowDesigner.generateFlow({
            gameId: params.gameId,
            chapterId: params.chapterId,
            parentSessionId: targetSessionId,
            chapterDirection: direction,
            wishStartSeq: meta.packet.latestSeq ?? latestSeq,
            lastDesignSeq: meta.packet.latestSeq ?? latestSeq,
            recentTurns: meta.packet.deltaTurns,
          });
        },
      });
    });
  }

  async onPlayerInput(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
  }): Promise<void> {
    if (this.saveDeletion.isDeleting(params.gameId)) return;
    await this.saveDeletion.track(params.gameId, async () => {
      if (!this.workspace.hasGame(params.gameId)) return;
      const events = await this.readSessionEvents(params.sessionId);
      const recentTurns = extractChapterTranscript(events).slice(-6);
      const decisionCtx = this.buildDecisionContext({
        gameId: params.gameId,
        chapterId: params.chapterId,
        sessionId: params.sessionId,
        playerInput: params.playerInput,
        recentTurns,
      });
      await this.decisionEngine.evaluate('onPlayerInput', decisionCtx);
    });
  }

  async onAgentOutput(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
    assistantText: string;
    latestSeq: number;
    advancedFlowInTurn: boolean;
  }): Promise<void> {
    if (this.saveDeletion.isDeleting(params.gameId)) return;
    await this.saveDeletion.track(params.gameId, async () => {
      if (!this.workspace.hasGame(params.gameId)) return;
      const chapter = this.workspace.readChapter(params.gameId, params.chapterId);
      if (chapter.status !== 'playing' || chapter.summarySessionId) return;

      const events = await this.readSessionEvents(params.sessionId);
      const recentTurns = extractChapterTranscript(events).slice(-6);
      const decisionCtx = this.buildDecisionContext({
        gameId: params.gameId,
        chapterId: params.chapterId,
        sessionId: params.sessionId,
        playerInput: params.playerInput,
        agentOutput: params.assistantText,
        recentTurns,
      });
      await this.decisionEngine.evaluate('onAgentOutput', decisionCtx);

      const chapterKey = this.microAnchorKey(params.gameId, params.chapterId);
      const alreadyWoke = this.turnWokeDirection.delete(chapterKey);
      if (alreadyWoke) return;

      const existingDirection = this.workspace.readChapterDirection(params.gameId, params.chapterId);
      const channelState = this.workspace.readDirectionChannelState(params.gameId, params.chapterId);
      const flow = this.workspace.readChapterFlow(params.gameId, params.chapterId);
      const turnNumber = decisionCtx.turnNumber ?? 1;

      if (!existingDirection) {
        await this.wakeDirectionForChapter({
          gameId: params.gameId,
          chapterId: params.chapterId,
          sessionId: params.sessionId,
          wakeReason: 'chapter_init',
        });
        return;
      }

      if (params.advancedFlowInTurn && flow?.status === 'completed') {
        await this.wakeDirectionForChapter({
          gameId: params.gameId,
          chapterId: params.chapterId,
          sessionId: params.sessionId,
          wakeReason: 'flow_completed',
        });
        return;
      }

      if (turnNumber - channelState.lastWakeTurn >= PERIODIC_DIRECTION_CHECKIN_TURNS) {
        await this.wakeDirectionForChapter({
          gameId: params.gameId,
          chapterId: params.chapterId,
          sessionId: params.sessionId,
          wakeReason: 'periodic_checkin',
        });
        return;
      }

      // Normal quiet turn: buffer compact delta into resident DirectionDesigner without waking LLM (0 tokens).
      const deltaTurns: TranscriptTurnInput[] = [];
      if (params.playerInput.trim()) {
        deltaTurns.push({ role: 'user', text: params.playerInput.trim() });
      }
      if (params.assistantText.trim()) {
        deltaTurns.push({ role: 'assistant', text: params.assistantText.trim() });
      }
      if (deltaTurns.length > 0) {
        this.directionDesigner.injectDelta({
          gameId: params.gameId,
          chapterId: params.chapterId,
          deltaTurns,
        });
      }
    });
  }

  async flowWishSubmit(input: TarvenRpcMap['flowWishSubmit']['input']): Promise<ChapterWishPublic> {
    const { gameId } = this.resolveSession(input.dshSessionId);
    return this.saveDeletion.track(gameId, () => this.submitWish(input));
  }

  private async submitWish(
    input: TarvenRpcMap['flowWishSubmit']['input'],
  ): Promise<ChapterWishPublic> {
    const dshSessionId = input?.dshSessionId?.trim();
    const wish = input?.wish?.trim();
    if (!dshSessionId) {
      throw new Error('缺少当前章节会话标识');
    }
    if (!wish) {
      throw new Error('请输入具体的剧情心愿内容');
    }
    const binding = this.resolveSession(dshSessionId);
    if (binding.phase !== 'playing' || !binding.chapterId || binding.isSummarySession) {
      throw new Error('只能在正在进行的章节正文会话中提交心愿');
    }
    const chapter = this.workspace.readChapter(binding.gameId, binding.chapterId);
    const validate = () => {
      const latest = this.workspace.readChapter(binding.gameId, chapter.id);
      if (latest.status !== 'playing' || latest.summarySessionId || latest.sessionId !== dshSessionId) {
        throw new Error('本章已开始整理，无法提交心愿');
      }
    };
    validate();
    if (this.submittingWishes.has(dshSessionId)) throw new Error('正在提交本章心愿');
    this.submittingWishes.add(dshSessionId);
    try {
      const events = await this.readSessionEvents(dshSessionId);
      const latestSeq = events.at(-1)?.seq ?? 0;
      const chapterDirection =
        this.workspace.readChapterDirection(binding.gameId, chapter.id) ?? undefined;
      const saved = await this.flowDesigner.generateFlow({
        gameId: binding.gameId,
        chapterId: chapter.id,
        parentSessionId: dshSessionId,
        ...(chapterDirection ? { chapterDirection } : {}),
        wish,
        wishStartSeq: latestSeq,
        lastDesignSeq: latestSeq,
        recentTurns: extractChapterTranscript(events).slice(-8),
        beforePromote: validate,
      });
      return { wishId: saved.wishId, wish: saved.wish, status: saved.status, createdAt: saved.createdAt };
    } finally {
      this.submittingWishes.delete(dshSessionId);
    }
  }

  async scheduleFlowObserverTimeout(params: {
    gameId: string;
    chapterId: string;
    sessionId?: string;
  }): Promise<FlowTimeoutObservationResult | undefined> {
    try {
      return await this.saveDeletion.track(params.gameId, async () => {
        const flow = this.workspace.readChapterFlow(params.gameId, params.chapterId);
        if (!flow || flow.status !== 'active') return undefined;
        const chapter = this.workspace.readChapter(params.gameId, params.chapterId);
        const targetSessionId = params.sessionId ?? chapter.sessionId;
        const { turns: turnsSinceWish, latestSeq } = await this.extractTurnsSinceSeq(
          targetSessionId,
          flow.wishStartSeq,
        );
        return this.flowObserver.observeTimeout({
          gameId: params.gameId,
          chapterId: params.chapterId,
          parentSessionId: targetSessionId,
          turnsSinceWish,
          latestSeq,
        });
      });
    } catch {
      return undefined;
    }
  }
}

export { PRESET_ROLE_BY_ID };
