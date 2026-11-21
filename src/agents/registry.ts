import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import {
  OBSERVER_DOMAINS,
  type ChapterRecord,
  type ChapterWishPublic,
  type DashboardState,
  type FeedbackInput,
  type GameInfo,
  type GameSummary,
  type ModelRole,
  type ObserverDomain,
  type PlayerCharacter,
  type PreferenceCorrectionInput,
  type TavernRpcMap,
} from '../ui/remote.ts';
import {
  TavernAgent,
  getOptionalService,
  resolveModelRoute,
  type ObserverCoordinatorPort,
  type SessionBinding,
  type TavernHostRuntime,
  type TavernPluginConfig,
} from './base.ts';
import {
  CHARACTER_DIALOGUE_PRESET_ID,
  CHARACTER_DIALOGUE_REVIEWER_PRESET_ID,
  CharacterDesignerAgent,
  CharacterDialogueAgent,
  CharacterDialogueReviewerAgent,
  DIRECTION_DESIGNER_PRESET_ID,
  DirectionDesignerAgent,
  SceneDesignerAgent,
} from './designers/index.ts';
import {
  CharacterObserverAgent,
  ObserverCoordinator,
  PlotObserverAgent,
  SceneObserverAgent,
  WorldObserverAgent,
  WritingObserverAgent,
} from './observers/index.ts';
import {
  ArchiveAgent,
  CoCreationAgent,
  StoryAgent,
  effectiveAssistantMessageIds,
  extractChapterTranscript,
} from './story/index.ts';
import { GameWorkspace, type TranscriptTurnInput } from './workspace.ts';
import type { DirectionWakeResult, DirectorWakePacket } from './designers/direction.ts';
import {
  DEFAULT_OPENROUTER_DECISION_MODEL,
  createDefaultDecisionEngine,
  registerDefaultStoryDecisions,
  type DecisionContext,
  type DecisionEngine,
  type DecisionTurnSnippet,
} from '../decision/index.ts';
import { SaveDeletion, SaveDeletionError } from './save-deletion.ts';

const PRESET_ROLE_BY_ID: Readonly<Record<string, ModelRole>> = {
  [DIRECTION_DESIGNER_PRESET_ID]: 'direction',
  'tavern-archive': 'archive',
  'tavern-character': 'character',
  [CHARACTER_DIALOGUE_PRESET_ID]: 'character',
  [CHARACTER_DIALOGUE_REVIEWER_PRESET_ID]: 'characterDialogueReviewer',
  'tavern-scene': 'scene',
  'tavern-character-observer': 'characterObserver',
  'tavern-plot-observer': 'plotObserver',
  'tavern-world-observer': 'worldObserver',
  'tavern-scene-observer': 'sceneObserver',
  'tavern-writing-observer': 'writingObserver',
};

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
 * Polymorphic registry of all Tavern `TavernAgent` instances,
 * model routing, and Typert Remote host service (`ctx.tavern`).
 */
export class TavernService extends TypertRemoteService implements TavernHostRuntime {
  readonly ctx: Context;
  readonly config: TavernPluginConfig;
  readonly workspace: GameWorkspace;
  readonly observers: ObserverCoordinatorPort;

  readonly coCreationAgent: CoCreationAgent;
  readonly storyAgent: StoryAgent;
  readonly directionDesigner: DirectionDesignerAgent;
  private decisionEngine?: DecisionEngine;
  private disposeDefaultDecisions?: () => void;
  private readonly submittingWishes = new Set<string>();
  readonly archiveAgent: ArchiveAgent;
  readonly characterDesigner: CharacterDesignerAgent;
  readonly characterDialogueAgent: CharacterDialogueAgent;
  readonly characterDialogueReviewer: CharacterDialogueReviewerAgent;
  readonly sceneDesigner: SceneDesignerAgent;
  readonly agentsByRole: Readonly<Record<Exclude<ModelRole, 'decision'>, TavernAgent>>;
  private readonly presetAgentsById: Readonly<Record<string, TavernAgent>>;

  private readonly configuredTopLevelAgents = new Map<Agent, { key: string; dispose: () => void }>();
  private readonly saveDeletion: SaveDeletion;

  constructor(ctx: Context, config: TavernPluginConfig) {
    super(ctx, 'tavern');
    this.ctx = ctx;
    this.config = config;
    this.workspace = new GameWorkspace(config.workspaceDirectory);

    const getRuntime = (): TavernHostRuntime => this;

    this.coCreationAgent = new CoCreationAgent(getRuntime);
    this.storyAgent = new StoryAgent(getRuntime);
    this.directionDesigner = new DirectionDesignerAgent(getRuntime);
    this.archiveAgent = new ArchiveAgent(getRuntime);
    this.characterDesigner = new CharacterDesignerAgent(getRuntime);
    this.characterDialogueAgent = new CharacterDialogueAgent(getRuntime);
    this.characterDialogueReviewer = new CharacterDialogueReviewerAgent(getRuntime);
    this.sceneDesigner = new SceneDesignerAgent(getRuntime);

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
      characterDialogueReviewer: this.characterDialogueReviewer,
      scene: this.sceneDesigner,
      characterObserver: charObs,
      plotObserver: plotObs,
      worldObserver: worldObs,
      sceneObserver: sceneObs,
      writingObserver: writingObs,
    };

    this.presetAgentsById = {
      [DIRECTION_DESIGNER_PRESET_ID]: this.directionDesigner,
      'tavern-archive': this.archiveAgent,
      'tavern-character': this.characterDesigner,
      [CHARACTER_DIALOGUE_PRESET_ID]: this.characterDialogueAgent,
      [CHARACTER_DIALOGUE_REVIEWER_PRESET_ID]: this.characterDialogueReviewer,
      'tavern-scene': this.sceneDesigner,
      'tavern-character-observer': charObs,
      'tavern-plot-observer': plotObs,
      'tavern-world-observer': worldObs,
      'tavern-scene-observer': sceneObs,
      'tavern-writing-observer': writingObs,
    };

    this.observers = new ObserverCoordinator(getRuntime);
    this.saveDeletion = new SaveDeletion(ctx, this.workspace, async (gameId) => {
      await this.observers.withStablePlayer(gameId, () => {});
    });

    // Decision Engine is temporarily disabled.
    // this.enableStoryDecisions();
  }

  private enableStoryDecisions(): void {
    const { ctx, config } = this;
    this.decisionEngine = createDefaultDecisionEngine({
      ctx,
      openRouter: {
        model: () => this.resolveDecisionOpenRouterModel(),
      },
      llmFallback: {
        route: () => this.resolveDecisionFallbackRoute(),
      },
      logger: (ctx as any).logger,
    });

    this.disposeDefaultDecisions = registerDefaultStoryDecisions(this.decisionEngine, {});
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

  getAgentByRole(role: ModelRole): TavernAgent {
    if (role === 'decision') {
      throw new Error('决策判定模型使用直接 LLM 判定接口，不作为独立预设 Agent 挂载');
    }
    const agent = this.agentsByRole[role];
    if (!agent) {
      throw new Error(`未知 Tavern Agent 角色：${String(role)}`);
    }
    return agent;
  }

  getPresetAgent(presetId: string | undefined, role: ModelRole): TavernAgent {
    if (presetId && this.presetAgentsById[presetId]) {
      return this.presetAgentsById[presetId]!;
    }
    return this.getAgentByRole(role);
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
        name: 'tavern-persona',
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
        name: 'tavern-context',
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
    this.disposeDefaultDecisions?.();
    for (const { dispose } of this.configuredTopLevelAgents.values()) {
      dispose();
    }
    this.configuredTopLevelAgents.clear();
    await this.directionDesigner.disposeAll();
    await this.observers.dispose();
  }

  // ── Typert Remote RPC Handlers (`tavern/*`) ─────────────────────────────────

  async gamesList(_input: TavernRpcMap['gamesList']['input'] = {}): Promise<GameSummary[]> {
    return this.workspace.listGames().filter(game => !this.saveDeletion.isDeleting(game.gameId));
  }

  async workspaceGames(
    _input: TavernRpcMap['workspaceGames']['input'] = {},
  ): Promise<TavernRpcMap['workspaceGames']['output']> {
    const rows = new Map<string, TavernRpcMap['workspaceGames']['output'][number]>();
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

  async gamesDelete(input: TavernRpcMap['gamesDelete']['input']): Promise<TavernRpcMap['gamesDelete']['output']> {
    try {
      if (typeof input?.workspaceId !== 'string' || typeof input.gameId !== 'string') {
        throw new SaveDeletionError('缺少工作区或存档标识');
      }
      const sessionIds = await this.saveDeletion.delete({ workspaceId: input.workspaceId, gameId: input.gameId });
      return { deleted: true, sessionIds };
    } catch (error) {
      this.ctx.logger.warn('删除存档失败：%s', error);
      const message = error instanceof SaveDeletionError ? error.message : '存档删除未完成，请重试';
      throw new RemoteError('gateway/bad-request', message, {}, { cause: error });
    }
  }

  async workspaceState(input: TavernRpcMap['workspaceState']['input']): Promise<DashboardState | null> {
    if (!input?.workspaceId) return null;
    const match = this.workspace.listGames().find((g) => g.workspaceId === input.workspaceId);
    if (!match || this.saveDeletion.isDeleting(match.gameId)) return null;
    return this.state({ gameId: match.gameId });
  }

  async state(input: TavernRpcMap['state']['input'] = {}): Promise<DashboardState> {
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

  async bind(input: TavernRpcMap['bind']['input']): Promise<{ ok: true }> {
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
    input: TavernRpcMap['gamesCoCreateStart']['input'] = {},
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
    input: TavernRpcMap['gamesConfirmCoCreation']['input'],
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
    input: TavernRpcMap['chaptersCreate']['input'],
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
    input: TavernRpcMap['chaptersEnd']['input'],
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

  async chaptersConfirm(input: TavernRpcMap['chaptersConfirm']['input']): Promise<ChapterRecord> {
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

  async sessionEdit(input: TavernRpcMap['sessionEdit']['input']): Promise<{ draft: string }> {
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

  async archivesEdit(input: TavernRpcMap['archivesEdit']['input']): Promise<ChapterRecord> {
    this.saveDeletion.assertWritable(input.gameId);
    return this.workspace.editArchivedChapter(input.gameId, input.chapterId, {
      revision: input.revision,
      events: input.events,
      continuation: input.continuation,
    });
  }

  async archivesSource(
    input: TavernRpcMap['archivesSource']['input'],
  ): Promise<{ id: string; text: string; lineCount: number }> {
    const source = this.workspace.readChapterSource(input.gameId, input.chapterId);
    return {
      id: source.id,
      text: source.text,
      lineCount: source.lineCount,
    };
  }

  async playerCharacterUpdate(
    input: TavernRpcMap['playerCharacterUpdate']['input'],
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
    input: TavernRpcMap['feedback']['input'],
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
    input: TavernRpcMap['preferenceCorrection']['input'],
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

  async onChapterArchived(gameId: string, chapterId: string, summaryHint?: string): Promise<void> {
    await this.directionDesigner.recordChapterArchive(gameId, chapterId, summaryHint);
  }

  private async wakeDirection(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    packet: DirectorWakePacket;
  }): Promise<DirectionWakeResult> {
    return this.directionDesigner.wake({
      gameId: params.gameId,
      chapterId: params.chapterId,
      parentSessionId: params.sessionId,
      packet: params.packet,
      beforeCommit: () => {
        this.saveDeletion.assertWritable(params.gameId);
        const chapter = this.workspace.readChapter(params.gameId, params.chapterId);
        if (chapter.status !== 'playing' || chapter.summarySessionId || chapter.sessionId !== params.sessionId) {
          throw new Error('本章已开始整理，无法更新剧情节点');
        }
      },
    });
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
      scopeKey: `${gameId}:${chapterId}`,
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

  async onPlayerInput(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
  }): Promise<void> {
    const decisionEngine = this.decisionEngine;
    if (!decisionEngine) return;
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
      await decisionEngine.evaluate('onPlayerInput', decisionCtx);
    });
  }

  async onAgentOutput(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
    assistantText: string;
    latestSeq: number;
    flowTimedOut: boolean;
  }): Promise<void> {
    if (this.saveDeletion.isDeleting(params.gameId)) return;
    await this.saveDeletion.track(params.gameId, async () => {
      if (!this.workspace.hasGame(params.gameId)) return;
      const { gameId, chapterId, sessionId } = params;
      const chapter = this.workspace.readChapter(gameId, chapterId);
      if (chapter.status !== 'playing' || chapter.summarySessionId || chapter.sessionId !== sessionId) return;

      if (this.decisionEngine) {
        const events = await this.readSessionEvents(sessionId);
        await this.decisionEngine.evaluate('onAgentOutput', this.buildDecisionContext({
          gameId, chapterId, sessionId,
          playerInput: params.playerInput,
          agentOutput: params.assistantText,
          recentTurns: extractChapterTranscript(events).slice(-6),
        }));
      }

      const flow = this.workspace.readChapterFlow(gameId, chapterId);
      const wakeReason: DirectorWakePacket['wakeReason'] | undefined =
        !flow ? 'chapter_init' :
        flow.status === 'completed' ? 'flow_completed' :
        params.flowTimedOut ? 'flow_timeout' : undefined;
      if (!wakeReason) return;

      await this.wakeDirection({
        gameId, chapterId, sessionId,
        packet: {
          wakeReason,
          latestSeq: params.latestSeq,
        },
      });
    });
  }

  async flowWishSubmit(input: TavernRpcMap['flowWishSubmit']['input']): Promise<ChapterWishPublic> {
    const { gameId } = this.resolveSession(input.dshSessionId);
    return this.saveDeletion.track(gameId, () => this.submitWish(input));
  }

  private async submitWish(
    input: TavernRpcMap['flowWishSubmit']['input'],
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
      const result = await this.wakeDirection({
        gameId: binding.gameId,
        chapterId: chapter.id,
        sessionId: dshSessionId,
        packet: {
          wakeReason: 'player_wish',
          wish,
          latestSeq,
        },
      });
      const saved = result.flow;
      return { wishId: saved.wishId, wish: saved.wish, status: saved.wishStatus ?? saved.status, createdAt: saved.createdAt };
    } finally {
      this.submittingWishes.delete(dshSessionId);
    }
  }
}

export { PRESET_ROLE_BY_ID };
