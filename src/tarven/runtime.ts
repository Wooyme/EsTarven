import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  OBSERVER_DOMAINS,
  type ObserverDomain,
  type TurnCheckpoint,
  type PromptContextSnapshot,
  type FeedbackPayload,
  type ObservationTarget,
  type ObservationEnvelope,
  type ObserverRunResult,
  type ExposurePayload,
} from './types.ts';
import {
  assertFilePermission,
  type ActorRole,
} from './permissions.ts';
import { ProtocolEventStore } from './protocol-store.ts';
import { ObserverManager } from './observers.ts';
import type { TurnStore } from './turn-store.ts';
import { WorldStore, type EntityCard } from './world-store.ts';
import { PromptContextAssembler, type PromptCacheMetrics } from './prompt-context.ts';
import { PromptDrivenLlmDriver, type LlmDriver, type CharacterDesignRunner, type ConsultationRunners } from './llm-driver.ts';
import { CO_CREATION_AGENT_SYSTEM_PROMPT, STORY_AGENT_SYSTEM_PROMPT } from './prompts.ts';

export interface StoryTurnExecutionResult {
  gameId: string;
  branchId: string;
  turnNumber: number;
  turnId: string;
  assistantMessageId: string;
  narrativeText: string;
  checkpoint: TurnCheckpoint;
  promptSnapshot: PromptContextSnapshot;
  invokedObserverTools: string[];
  toolCallIds: string[];
}

export class TarvenRuntime {
  public readonly workspaceRoot: string;
  public readonly defaultPlayerId: string;
  public readonly store: ProtocolEventStore;
  public readonly observers: ObserverManager;
  public readonly world: WorldStore;
  public readonly turns: TurnStore;
  public readonly promptContext: PromptContextAssembler;
  public readonly llmDriver: LlmDriver;
  private activeGameId = '';
  private debugMode = false;

  constructor(
    workspaceRoot: string,
    options?: {
      playerId?: string;
      maxTurnsPerSession?: number;
      maxContextBytes?: number;
      llmDriver?: LlmDriver;
      characterDesignRunner?: CharacterDesignRunner;
      consultationRunners?: ConsultationRunners;
    },
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.defaultPlayerId = options?.playerId ?? 'default-player';
    this.llmDriver = options?.llmDriver ?? new PromptDrivenLlmDriver();
    this.store = new ProtocolEventStore(this.workspaceRoot);
    this.observers = new ObserverManager(this.workspaceRoot, this.store, {
      maxTurnsPerSession: options?.maxTurnsPerSession ?? 5,
      maxContextBytes: options?.maxContextBytes ?? 16384,
      llmDriver: this.llmDriver,
      characterDesignRunner: options?.characterDesignRunner,
      consultationRunners: options?.consultationRunners,
      onCharacterDesigned: (input, output) => this.world.persistCharacterDesign(input, output),
      onSceneConsulted: (input, output) => this.world.persistSceneConsultation(input, output),
    });
    this.world = new WorldStore(this.workspaceRoot, this.store, this.observers, this.llmDriver);
    this.turns = this.world.turns;
    this.promptContext = new PromptContextAssembler(this.observers, this.world);
    this.observers.ensurePlayerInitialized(this.defaultPlayerId);
  }

  /**
   * Ensures player directories exist and loads any existing game on disk without seeding hardcoded demo stories.
   */
  public async ensureDefaultDemoGameSeeded(): Promise<void> {
    this.observers.ensurePlayerInitialized(this.defaultPlayerId);
    const existing = this.world.listGames();
    if (existing.length > 0) {
      this.activeGameId = existing[0].gameId;
      const cps = this.turns.list(
        this.activeGameId,
      );
      for (const cp of cps) {
        this.promptContext.recordTurnPromptTelemetry(this.activeGameId, cp.assistantText || '');
      }
    }
  }

  public getActiveGameId(): string {
    const games = this.world.listGames();
    if (!games.some((g) => g.gameId === this.activeGameId) && games.length > 0) {
      this.activeGameId = games[0].gameId;
    }
    return this.activeGameId;
  }

  public setActiveGameId(gameId: string): void {
    this.world.getGame(gameId);
    this.activeGameId = gameId;
  }

  public isDebugMode(): boolean {
    return this.debugMode;
  }

  public setDebugMode(enabled: boolean): boolean {
    this.debugMode = enabled;
    return this.debugMode;
  }

  public async startCoCreationSession(input?: {
    gameId?: string;
    skipInitialLlmGreeting?: boolean;
  }) {
    const out = await this.world.startCoCreationSession({
      playerId: this.defaultPlayerId,
      gameId: input?.gameId,
      skipInitialLlmGreeting: input?.skipInitialLlmGreeting,
    });
    this.activeGameId = out.game.gameId;
    return out;
  }

  public async updateCoCreationDraft(input: {
    gameId?: string;
    title?: string;
    worldSummary?: string;
    playerName?: string;
    protagonistSummary?: string;
    openingSummary?: string;
    toneNotes?: string;
  }) {
    let targetGameId = input.gameId || this.getActiveGameId();
    if (!targetGameId) {
      const started = await this.startCoCreationSession({ skipInitialLlmGreeting: true });
      targetGameId = started.game.gameId;
    }
    const game = this.world.updateCoCreationDraft({
      gameId: targetGameId,
      title: input.title,
      worldSummary: input.worldSummary,
      playerName: input.playerName,
      protagonistSummary: input.protagonistSummary,
      openingSummary: input.openingSummary,
      toneNotes: input.toneNotes,
    });
    this.activeGameId = game.gameId;
    return { game };
  }

  public getDshPromptBundle(gameId?: string, requestedBranchId?: string, sessionPhase?: 'co_creation' | 'playing') {
    let targetGameId = gameId || this.getActiveGameId();
    const games = this.world.listGames();
    if (!targetGameId || !games.some((g) => g.gameId === targetGameId)) {
      return {
        phase: 'co_creation' as const,
        gameId: '',
        title: '待定新篇',
        systemSectionText: CO_CREATION_AGENT_SYSTEM_PROMPT,
        runtimeContextText:
          '当前状态：玩家正在开启新篇章共创。请通过开放、中立的对话向玩家了解：1. 想要什么样的世界；2. 想扮演什么样的角色；3. 想以什么形式开场。严禁给出任何题材或情节举例，不要展示待聊清单。当玩家表达想法后调用 `save_co_creation_draft` 记录，三项及玩家亲自确认的姓名明确后可调用 `complete_co_creation`。',
      };
    }

    const game = this.world.getGame(targetGameId);
    if (sessionPhase === 'co_creation' || game.phase === 'co_creation') {
      const draftLines = [
        '## 当前新篇共创内部记录（仅供引导者内部参考，切勿向玩家展示“待聊/已定”清单）',
        `- 暂定标题：${game.title || ''}`,
        `- 想要的世界 (worldSummary)：${game.coCreation.worldSummary || '（尚未向玩家了解）'}`,
        `- 玩家亲自确认的姓名 (playerName)：${game.coCreation.playerName || '尚未取名'}`,
        `- 扮演的角色 (protagonistSummary)：${game.coCreation.protagonistSummary || '（尚未向玩家了解）'}`,
        `- 开场的形式 (openingSummary)：${game.coCreation.openingSummary || '（尚未向玩家了解）'}`,
        game.coCreation.toneNotes ? `- 风格备注 (toneNotes)：${game.coCreation.toneNotes}` : '',
        '',
        '请针对尚未了解的方面向玩家提出开放、中立的问题（严禁举例任何具体故事题材或桥段，不要出现“比如……”）。当玩家回答后，请调用 `save_co_creation_draft` 工具保存；当世界、角色、开场和玩家亲自确认的姓名均已明确时，可调用 `complete_co_creation` 工具完成共创。',
      ]
        .filter(Boolean)
        .join('\n');

      return {
        phase: 'co_creation' as const,
        gameId: game.gameId,
        title: game.title,
        systemSectionText: CO_CREATION_AGENT_SYSTEM_PROMPT,
        runtimeContextText: game.coCreation.confirmed
          ? draftLines + '\n共创设定已经归档。请提示玩家进入独立的故事会话，不在本会话开始正文。'
          : draftLines,
      };
    }

    const worldFiles = this.world.readWorldFiles(game.gameId);
    const trailing = this.promptContext.buildTrailingContext(game.gameId, requestedBranchId || 'main');
    const storyContext = [
      `## 当前故事：《${game.title}》`,
      '### 世界设定 (WORLD.md)',
      worldFiles['WORLD.md'] || '（开放世界）',
      '### 本局创作方向 (DIRECTION.md)',
      worldFiles['DIRECTION.md'] || '（自然叙事）',
      worldFiles['PLAYER.md'],
      '### 当前分支设定集',
      this.world.listEntityCards(game.gameId).map(card => card.content).join('\n\n'),
      trailing.renderedText ? `\n${trailing.renderedText}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    return {
      phase: 'playing' as const,
      gameId: game.gameId,
      title: game.title,
      systemSectionText: STORY_AGENT_SYSTEM_PROMPT,
      runtimeContextText: storyContext,
    };
  }

  public recordNativeStoryTurn(input: {
    chapterId?: string;
    gameId?: string;
    branchId?: string;
    nativeTurn?: string;
    sessionSeq?: number;
    assistantMessageId?: string;
    toolCallIds?: string[];
    playerInput: string;
    assistantText: string;
  }) {
    const targetGameId = input.gameId || this.getActiveGameId();
    if (!targetGameId) return null;
    const game = this.world.getGame(targetGameId);
    if (game.phase !== 'playing') return null;

    const branchId = input.branchId || 'main';
    const checkpoints = this.turns.list(targetGameId);
    const lastTurnNumber = checkpoints.reduce((max, c) => Math.max(max, c.turnNumber), 0);
    const existing = checkpoints.find(c => input.nativeTurn && c.nativeTurn === input.nativeTurn);
    if (existing) return existing;
    const lastCp = checkpoints[checkpoints.length - 1];
    if (!input.nativeTurn && lastCp && lastCp.assistantText.trim() === input.assistantText.trim()) {
      return lastCp;
    }

    const nextTurnNumber = lastTurnNumber + 1;
    const assistantMessageId = input.assistantMessageId || `msg-${targetGameId}-${branchId}-t${nextTurnNumber}`;

    return this.turns.record({
      gameId: targetGameId,
      branchId,
      turnNumber: nextTurnNumber,
      sessionSeq: input.sessionSeq ?? nextTurnNumber,
      nativeTurn: input.nativeTurn,
      chapterId: input.chapterId,
      assistantMessageId,
      assistantText: input.assistantText.trim(),
      toolCallIds: input.toolCallIds ?? [],
    });
  }

  public async sendCoCreationMessage(input: { gameId?: string; playerMessage: string }) {
    let targetGameId = input.gameId || this.getActiveGameId();
    if (!targetGameId) {
      const started = await this.startCoCreationSession();
      targetGameId = started.game.gameId;
    }
    const out = await this.world.sendCoCreationMessage({
      gameId: targetGameId,
      playerMessage: input.playerMessage,
    });
    this.activeGameId = out.game.gameId;
    return out;
  }

  public async confirmCoCreationAndStartActOne(input?: {
    gameId?: string;
    worldSettingSummary?: string;
    openingSceneTitle?: string;
    selectedOptionId?: string;
  }) {
    const targetGameId = input?.gameId || this.getActiveGameId();
    if (!targetGameId) {
      throw new Error('请先开启新篇共创对话');
    }
    const game = this.world.getGame(targetGameId);
    const trailing = this.promptContext.buildTrailingContext(targetGameId, 'main');
    const selectedProposal =
      input?.selectedOptionId && game.coCreation.proposals.length > 0
        ? game.coCreation.proposals.find((p) => p.id === input.selectedOptionId)
        : undefined;

    const out = await this.world.confirmCoCreationAndStartActOne({
      gameId: targetGameId,
      worldSettingSummary:
        input?.worldSettingSummary ||
        (selectedProposal
          ? `${selectedProposal.coreConflict}\n\n${selectedProposal.openingHook}`
          : undefined),
      openingSceneTitle:
        input?.openingSceneTitle || (selectedProposal ? selectedProposal.title : undefined),
      systemPromptPrefix: this.promptContext.getStableSystemPromptPrefix(),
      trailingPreferenceContext: trailing.renderedText,
    });
    this.activeGameId = out.game.gameId;
    return out;
  }

  public async executeStoryTurn(input: {
    gameId?: string;
    branchId?: string;
    sessionSeq?: number;
    playerInput: string;
    introduceCharacter?: {
      id: string;
      name: string;
      role: string;
      narrativeNeed: string;
      constraints?: string;
      actualStoryParagraph?: string;
    };
    consultWorldTopic?: {
      context: string;
      themeOverride?: string;
    };
    consultSceneAtmosphere?: {
      locationId?: string;
      locationName?: string;
      scenePurpose: string;
      participatingCharacters?: string[];
    };
    customNarrativeText?: string;
  }): Promise<StoryTurnExecutionResult> {
    let gameId = input.gameId || this.getActiveGameId();
    if (!gameId) {
      const started = await this.startCoCreationSession();
      gameId = started.game.gameId;
    }

    const game = this.world.getGame(gameId);
    const branchId = input.branchId || 'main';
    const checkpoints = this.turns.list(gameId);
    const lastTurnNumber = checkpoints.reduce((max, c) => Math.max(max, c.turnNumber), 0);
    const nextTurnNumber = lastTurnNumber + 1;
    const turnId = `turn-${nextTurnNumber}`;
    const branchDir = this.world.getWorldDir(gameId);
    const storyActor: ActorRole = {
      kind: 'story_agent',
      playerId: game.playerId,
      gameId,
      branchId,
    };

    if (game.phase === 'co_creation') {
      const coRes = await this.world.sendCoCreationMessage({
        gameId,
        playerMessage: input.playerInput,
      });
      const promptTelemetry = this.promptContext.recordTurnPromptTelemetry(
        gameId,
        input.playerInput,
      );
      const assistantMessageId = `msg-cocreate-${gameId}-${Date.now().toString(36)}`;
      const dummyCheckpoint: TurnCheckpoint = {
        checkpointId: `cp-cocreate-${nextTurnNumber}`,
        gameId,
        branchId,
        turnId,
        turnNumber: 0,
        sessionSeq: input.sessionSeq ?? 0,
        assistantMessageId,
        assistantText: coRes.turnResult.reply,
        toolCallIds: [],
        createdAt: new Date().toISOString(),
      };
      return {
        gameId,
        branchId,
        turnNumber: 0,
        turnId: 'turn-0',
        assistantMessageId,
        narrativeText: coRes.turnResult.reply,
        checkpoint: dummyCheckpoint,
        promptSnapshot: promptTelemetry.snapshot,
        invokedObserverTools: [],
        toolCallIds: [],
      };
    }

    const invokedTools: string[] = [];
    const toolCallIds: string[] = [];
    const toolOutputs: string[] = [];

    if (input.consultWorldTopic) {
      const worldRes = await this.observers.consultWorld({
        playerId: game.playerId,
        gameId,
        branchId,
        context: input.consultWorldTopic.context,
        themeOverride: input.consultWorldTopic.themeOverride,
      });
      invokedTools.push('consult_world');
      toolCallIds.push(worldRes.toolCallId);

      const factFileId = `fact_t${nextTurnNumber}`;
      const factTargetPath = path.join(branchDir, 'world_facts', `${factFileId}.md`);
      assertFilePermission(this.workspaceRoot, storyActor, factTargetPath, 'write');
      const factContent = [
        `# ${input.consultWorldTopic.context}`,
        '',
        worldRes.proposals[0]?.coreConflict || input.consultWorldTopic.context,
        '',
      ].join('\n');
      fs.writeFileSync(factTargetPath, factContent, 'utf-8');
      this.world.upsertEntityCardRecord(gameId, {
        id: factFileId,
        name: input.consultWorldTopic.context,
        type: 'world_fact',
        filePath: `world_facts/${factFileId}.md`,
        summary: worldRes.proposals[0]?.coreConflict || input.consultWorldTopic.context,
        keywords: worldRes.proposals[0]?.matchedKeywords || [input.consultWorldTopic.context],
        content: factContent,
      });
      toolOutputs.push(`世界设定参考：${worldRes.proposals[0]?.coreConflict || ''}`);
    }

    if (input.consultSceneAtmosphere) {
      const sceneRes = await this.observers.consultScene({
        playerId: game.playerId,
        gameId,
        branchId,
        scenePurpose: input.consultSceneAtmosphere.scenePurpose,
        participatingCharacters: input.consultSceneAtmosphere.participatingCharacters,
        locationId: input.consultSceneAtmosphere.locationId,
        locationName: input.consultSceneAtmosphere.locationName,
      });
      invokedTools.push('consult_scene');
      toolCallIds.push(sceneRes.toolCallId);

      toolOutputs.push(`场景氛围参考：${sceneRes.sceneTemplate.atmosphere}`);
    }

    if (input.introduceCharacter) {
      const charSpec = input.introduceCharacter;
      const designRes = await this.observers.designCharacter({
        playerId: game.playerId,
        gameId,
        branchId,
        turnId,
        worldContext: game.title,
        roleInStory: charSpec.role,
        entityId: charSpec.id,
        confirmedName: charSpec.name,
        knownFacts: charSpec.actualStoryParagraph || charSpec.narrativeNeed,
        constraints: charSpec.constraints,
      });
      invokedTools.push('design_character');
      toolCallIds.push(designRes.toolCallId);

      const plannedKeywords = [
        ...designRes.candidateKeywords,
        ...designRes.explorationKeywords,
      ];

      const storyParagraph =
        charSpec.actualStoryParagraph ??
        `${charSpec.name}（${charSpec.role}）登场：${charSpec.narrativeNeed}`;

      const snapshotId = `ver-${charSpec.id}-t${nextTurnNumber}`;
      this.store.saveTextSnapshot({
        playerId: game.playerId,
        snapshotId,
        gameId,
        branchId,
        turnId,
        messageId: `msg-${gameId}-${branchId}-t${nextTurnNumber}`,
        text: storyParagraph,
      });
      this.store.recordExposure({
        playerId: game.playerId,
        domain: 'character',
        gameId,
        branchId,
        turnId,
        messageId: `msg-${gameId}-${branchId}-t${nextTurnNumber}`,
        contentVersion: snapshotId,
        contentExcerpt: storyParagraph,
        fullText: storyParagraph,
        status: 'shown',
        toolCallId: designRes.toolCallId,
        plannedKeywords,
        target: {
          type: 'character',
          id: charSpec.id,
          version: snapshotId,
        },
      });

      toolOutputs.push(storyParagraph);
    }

    const worldFiles = this.world.readWorldFiles(gameId);
    const existingStory = ''; // Native session owns narrative history; never duplicate it into world files.
    const promptTelemetry = this.promptContext.recordTurnPromptTelemetry(
      gameId,
      existingStory + '\n' + input.playerInput,
    );

    const assistantMessageId = `msg-${gameId}-${branchId}-t${nextTurnNumber}`;
    const narrativeText =
      input.customNarrativeText ||
      (await this.llmDriver.generateNarrativeTurn({
        systemPromptPrefix: this.promptContext.getStableSystemPromptPrefix(),
        worldMd: worldFiles['WORLD.md'] || '',
        directionMd: worldFiles['DIRECTION.md'] || '',
        storyMd: existingStory,
        attentionMd: worldFiles['ATTENTION.md'] || '',
        trailingPreferenceContext: promptTelemetry.snapshot.renderedText,
        playerInput: input.playerInput,
        toolOutputs,
      }));

    const eventTargetPath = path.join(branchDir, 'events', `turn-${nextTurnNumber}.md`);
    assertFilePermission(this.workspaceRoot, storyActor, eventTargetPath, 'write');
    fs.writeFileSync(
      eventTargetPath,
      `# 第 ${nextTurnNumber} 幕记录\n- 消息编号: ${assistantMessageId}\n`,
      'utf-8',
    );

    const checkpoint = this.turns.record({
      gameId,
      branchId,
      turnNumber: nextTurnNumber,
      sessionSeq: input.sessionSeq ?? nextTurnNumber,
      assistantMessageId,
      assistantText: narrativeText,
      toolCallIds,
    });

    return {
      gameId,
      branchId,
      turnNumber: nextTurnNumber,
      turnId,
      assistantMessageId,
      narrativeText,
      checkpoint,
      promptSnapshot: promptTelemetry.snapshot,
      invokedObserverTools: invokedTools,
      toolCallIds,
    };
  }

  public writeCharacterFileWithGuard(input: {
    gameId: string;
    branchId: string;
    characterId: string;
    content: string;
    designExposureId?: string;
  }): void {
    const game = this.world.getGame(input.gameId);
    if (!input.designExposureId) {
      throw new Error(
        `TOOL_GUARD_VIOLATION: Story Agent must invoke 'design_character' before creating formal character file characters/${input.characterId}.md`,
      );
    }
    const exposures = this.store.listEvents(game.playerId, {
      kind: 'Exposure',
      domain: 'character',
      gameId: input.gameId,
    }) as ObservationEnvelope<ExposurePayload>[];
    if (!exposures.some((e) => e.payload.exposureId === input.designExposureId)) {
      throw new Error(
        `TOOL_GUARD_VIOLATION: Invalid designExposureId ${input.designExposureId} for characters/${input.characterId}.md`,
      );
    }
    const targetPath = path.join(
      this.world.getWorldDir(input.gameId),
      'characters',
      `${input.characterId}.md`,
    );
    assertFilePermission(
      this.workspaceRoot,
      {
        kind: 'story_agent',
        playerId: game.playerId,
        gameId: input.gameId,
        branchId: input.branchId,
      },
      targetPath,
      'write',
    );
    fs.writeFileSync(targetPath, input.content, 'utf-8');
  }

  public async submitExplicitUiFeedback(input: {
    gameId?: string;
    branchId?: string;
    turnId?: string;
    uiEntry: FeedbackPayload['uiEntry'];
    target: ObservationTarget;
    polarity: FeedbackPayload['polarity'];
    continueSeeingRating?: FeedbackPayload['continueSeeingRating'];
    exploreMore?: boolean;
    freeText?: string;
    scope?: FeedbackPayload['scope'];
    explicitDomain?: ObserverDomain;
  }): Promise<{
    feedbackEnvelope: ObservationEnvelope<FeedbackPayload>;
    observerResult: ObserverRunResult | null;
  }> {
    const gameId = input.gameId || this.getActiveGameId();
    const playerId = gameId ? this.world.getGame(gameId).playerId : this.defaultPlayerId;
    const branchId = gameId
      ? input.branchId || 'main'
      : input.branchId || 'main';

    const fbEnv = this.store.recordFeedback({
      playerId,
      gameId: gameId || 'cross-game',
      branchId,
      turnId: input.turnId ?? 'turn-latest',
      target: input.target,
      uiEntry: input.uiEntry,
      explicitDomain: input.explicitDomain,
      polarity: input.polarity,
      continueSeeingRating: input.continueSeeingRating,
      exploreMore: input.exploreMore,
      freeText: input.freeText ?? '',
      scope: input.scope,
    });

    const observerResult = await this.observers.processFeedback(fbEnv);
    return { feedbackEnvelope: fbEnv, observerResult };
  }

  public getDashboardState(gameId?: string, requestedBranchId?: string) {
    const games = this.world.listGames();
    const targetGameId = gameId || this.getActiveGameId();
    const playerId = this.defaultPlayerId;
    const profilePath = path.join(this.workspaceRoot, 'players', playerId, 'PROFILE.md');
    const profileMd = fs.existsSync(profilePath)
      ? fs.readFileSync(profilePath, 'utf-8')
      : this.observers.rebuildProfileIndex(playerId);

    const summaries: Record<ObserverDomain, string> = {
      character: this.observers.readObserverFiles(playerId, 'character').summaryMd,
      plot: this.observers.readObserverFiles(playerId, 'plot').summaryMd,
      world: this.observers.readObserverFiles(playerId, 'world').summaryMd,
      scene: this.observers.readObserverFiles(playerId, 'scene').summaryMd,
      writing: this.observers.readObserverFiles(playerId, 'writing').summaryMd,
    };

    if (!targetGameId || !games.some((g) => g.gameId === targetGameId)) {
      return {
        hasActiveGame: false,
        activeGameId: '',
        playerId,
        debugMode: this.debugMode,
        games,
        game: null,
        checkpoints: [],
        cards: [],
        worldFiles: {},
        profileMd,
        summaries,
        observerDetails: [],
        promptSnapshot: null,
        cacheMetrics: this.promptContext.getMetrics(),
        recentEvents: [],
        effectiveExposures: [],
      };
    }

    const storedGame = this.world.getGame(targetGameId);
    const game = storedGame;
    const checkpoints = this.turns.list(targetGameId);
    const cards: EntityCard[] = this.world.listEntityCards(
      targetGameId,
    );
    const worldFiles = this.world.readWorldFiles(targetGameId);

    const observerDetails = OBSERVER_DOMAINS.map((domain) => {
      const files = this.observers.readObserverFiles(playerId, domain);
      return {
        domain,
        ...files,
      };
    });

    const promptSnapshot = this.promptContext.buildTrailingContext(
      targetGameId,
      'main',
    );
    const cacheMetrics: PromptCacheMetrics = this.promptContext.getMetrics();
    const recentEvents = this.store.listEvents(playerId).slice(-40).reverse();
    const effectiveExposures = this.store.listEvents(playerId, {
      kind: 'Exposure',
      gameId: targetGameId,
      branchId: 'main',
    });

    return {
      playerCharacter: this.world.getPlayerCharacter(targetGameId),
      hasActiveGame: true,
      activeGameId: targetGameId,
      playerId,
      debugMode: this.debugMode,
      games,
      game,
      checkpoints,
      cards,
      worldFiles,
      profileMd,
      summaries,
      observerDetails,
      promptSnapshot,
      cacheMetrics,
      recentEvents,
      effectiveExposures,
    };
  }
}
