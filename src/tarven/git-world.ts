import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  type BranchMetadata,
  type GameMetadata,
  type TurnCheckpoint,
  type ObserverDomain,
  type ExposurePayload,
  type ObservationEnvelope,
} from './types.ts';
import { ProtocolEventStore } from './protocol-store.ts';
import { ObserverManager } from './observers.ts';
import { STORY_AGENT_SYSTEM_PROMPT } from './prompts.ts';
import type { LlmDriver, CoCreationTurnResult } from './llm-driver.ts';

export interface EntityCard {
  id: string;
  name: string;
  type: 'character' | 'location' | 'world_fact';
  filePath: string;
  summary: string;
  keywords: string[];
  content: string;
}

export interface PreferenceCorrectionInput {
  playerId?: string;
  gameId: string;
  branchId?: string;
  domain: ObserverDomain;
  scope: 'current_game' | 'long_term';
  action: 'modify' | 'weaken' | 'delete';
  directive: string;
}

export class WorldBranchManager {
  public readonly workspaceRoot: string;
  private readonly store: ProtocolEventStore;
  private readonly observers: ObserverManager;

  constructor(
    workspaceRoot: string,
    store: ProtocolEventStore,
    observers: ObserverManager,
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.store = store;
    this.observers = observers;
    this.ensureRootDirs();
  }

  private ensureRootDirs(): void {
    fs.mkdirSync(path.join(this.workspaceRoot, 'games'), { recursive: true });
    fs.mkdirSync(path.join(this.workspaceRoot, 'players'), { recursive: true });
    const storyAgentDir = path.join(this.workspaceRoot, 'story-agent');
    fs.mkdirSync(storyAgentDir, { recursive: true });
    const agentMdPath = path.join(storyAgentDir, 'AGENT.md');
    if (!fs.existsSync(agentMdPath)) {
      fs.writeFileSync(agentMdPath, STORY_AGENT_SYSTEM_PROMPT, 'utf-8');
    }
  }

  private gameDir(gameId: string): string {
    return path.join(this.workspaceRoot, 'games', gameId);
  }

  private gameMetaPath(gameId: string): string {
    return path.join(this.gameDir(gameId), 'game.json');
  }

  public getBranchDir(gameId: string, branchId: string): string {
    return path.join(this.gameDir(gameId), 'branches', branchId);
  }

  private branchMetaPath(gameId: string, branchId: string): string {
    return path.join(this.getBranchDir(gameId, branchId), '.tarven-branch.json');
  }

  private branchCheckpointsPath(gameId: string, branchId: string): string {
    return path.join(this.getBranchDir(gameId, branchId), '.tarven-checkpoints.json');
  }

  private branchEntitiesIndexPath(gameId: string, branchId: string): string {
    return path.join(this.getBranchDir(gameId, branchId), '.tarven-entities.json');
  }

  public upsertEntityCardRecord(gameId: string, branchId: string, card: EntityCard): void {
    const indexPath = this.branchEntitiesIndexPath(gameId, branchId);
    const existing: EntityCard[] = fs.existsSync(indexPath)
      ? (JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as EntityCard[])
      : [];
    const idx = existing.findIndex((c) => c.type === card.type && c.id === card.id);
    if (idx >= 0) {
      existing[idx] = card;
    } else {
      existing.push(card);
    }
    fs.writeFileSync(indexPath, JSON.stringify(existing, null, 2), 'utf-8');
  }

  private runGit(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Tarven Engine',
        GIT_AUTHOR_EMAIL: 'tarven@dsh.local',
        GIT_COMMITTER_NAME: 'Tarven Engine',
        GIT_COMMITTER_EMAIL: 'tarven@dsh.local',
      },
    }).trim();
  }

  private initBranchGitRepo(branchDir: string): string {
    if (!fs.existsSync(path.join(branchDir, '.git'))) {
      this.runGit(branchDir, ['init', '-b', 'main']);
      this.runGit(branchDir, ['config', 'user.name', 'Tarven Engine']);
      this.runGit(branchDir, ['config', 'user.email', 'tarven@dsh.local']);
    }
    this.runGit(branchDir, ['add', '-A']);
    const status = this.runGit(branchDir, ['status', '--porcelain']);
    if (status.length > 0) {
      this.runGit(branchDir, ['commit', '-m', 'Initial branch snapshot']);
    } else {
      try {
        return this.runGit(branchDir, ['rev-parse', 'HEAD']);
      } catch {
        this.runGit(branchDir, ['commit', '--allow-empty', '-m', 'Initial branch snapshot']);
      }
    }
    return this.runGit(branchDir, ['rev-parse', 'HEAD']);
  }

  public listGames(): GameMetadata[] {
    const gamesRoot = path.join(this.workspaceRoot, 'games');
    if (!fs.existsSync(gamesRoot)) return [];
    const entries = fs.readdirSync(gamesRoot, { withFileTypes: true });
    const games: GameMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaFile = this.gameMetaPath(entry.name);
      if (fs.existsSync(metaFile)) {
        try {
          games.push(JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as GameMetadata);
        } catch {
          // ignore malformed
        }
      }
    }
    return games.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public getGame(gameId: string): GameMetadata {
    const metaFile = this.gameMetaPath(gameId);
    if (!fs.existsSync(metaFile)) {
      throw new Error(`Game not found: ${gameId}`);
    }
    return JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as GameMetadata;
  }

  public saveGame(meta: GameMetadata): void {
    fs.mkdirSync(this.gameDir(meta.gameId), { recursive: true });
    meta.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.gameMetaPath(meta.gameId), JSON.stringify(meta, null, 2), 'utf-8');
  }

  public getBranchMeta(gameId: string, branchId: string): BranchMetadata {
    const file = this.branchMetaPath(gameId, branchId);
    if (!fs.existsSync(file)) {
      throw new Error(`Branch not found: ${gameId}/${branchId}`);
    }
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as BranchMetadata;
  }

  public saveBranchMeta(meta: BranchMetadata): void {
    const branchDir = this.getBranchDir(meta.gameId, meta.branchId);
    fs.mkdirSync(branchDir, { recursive: true });
    fs.writeFileSync(
      this.branchMetaPath(meta.gameId, meta.branchId),
      JSON.stringify(meta, null, 2),
      'utf-8',
    );
  }

  public listCheckpoints(gameId: string, branchId: string): TurnCheckpoint[] {
    const file = this.branchCheckpointsPath(gameId, branchId);
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as TurnCheckpoint[];
    } catch {
      return [];
    }
  }

  public saveCheckpoints(gameId: string, branchId: string, checkpoints: TurnCheckpoint[]): void {
    const branchDir = this.getBranchDir(gameId, branchId);
    fs.mkdirSync(branchDir, { recursive: true });
    fs.writeFileSync(
      this.branchCheckpointsPath(gameId, branchId),
      JSON.stringify(checkpoints, null, 2),
      'utf-8',
    );
  }

  public listBranches(gameId: string): BranchMetadata[] {
    const branchesRoot = path.join(this.gameDir(gameId), 'branches');
    if (!fs.existsSync(branchesRoot)) return [];
    const entries = fs.readdirSync(branchesRoot, { withFileTypes: true });
    const result: BranchMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaFile = this.branchMetaPath(gameId, entry.name);
      if (fs.existsSync(metaFile)) {
        result.push(JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as BranchMetadata);
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async startCoCreationSession(input?: {
    playerId?: string;
    gameId?: string;
    llmDriver?: LlmDriver;
    skipInitialLlmGreeting?: boolean;
  }): Promise<{
    game: GameMetadata;
    branch: BranchMetadata;
    openingTurn: CoCreationTurnResult;
  }> {
    const playerId = input?.playerId ?? 'default-player';
    this.observers.ensurePlayerInitialized(playerId);

    const existing = this.listGames();
    let nextIdx = existing.length + 1;
    while (fs.existsSync(this.gameDir(`game-${nextIdx}`))) {
      nextIdx++;
    }
    const gameId = input?.gameId || `game-${nextIdx}`;
    const branchId = 'main';
    const branchDir = this.getBranchDir(gameId, branchId);
    fs.mkdirSync(path.join(branchDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'locations'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'world_facts'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'events'), { recursive: true });

    const worldSummaryPref = this.observers.readObserverFiles(playerId, 'world').summaryMd;
    const characterSummaryPref = this.observers.readObserverFiles(playerId, 'character').summaryMd;
    const plotSummaryPref = this.observers.readObserverFiles(playerId, 'plot').summaryMd;
    const writingSummaryPref = this.observers.readObserverFiles(playerId, 'writing').summaryMd;

    const openingTurn: CoCreationTurnResult =
      input?.llmDriver && !input?.skipInitialLlmGreeting
        ? await input.llmDriver.runCoCreationTurn({
            worldSummaryPref,
            characterSummaryPref,
            plotSummaryPref,
            writingSummaryPref,
            currentDraft: {},
            conversationHistory: [],
          })
        : {
            reply:
              '你好！在正式开启新篇之前，我想先听听你的想法：你这次想要什么样的世界、想扮演什么样的角色，以及想以什么形式开场？',
            suggestedReplies: [],
            title: '待定新篇',
            worldSummary: '',
            protagonistSummary: '',
            openingSummary: '',
            toneNotes: '',
            readyToStart: false,
          };

    const title = openingTurn.title || '待定新篇';
    fs.writeFileSync(
      path.join(branchDir, 'DIRECTION.md'),
      `# 本局创作方向 — ${title}\n`,
      'utf-8',
    );
    fs.writeFileSync(path.join(branchDir, 'WORLD.md'), `# ${title}\n`, 'utf-8');
    fs.writeFileSync(path.join(branchDir, 'STORY.md'), `# ${title}\n`, 'utf-8');
    fs.writeFileSync(path.join(branchDir, 'ATTENTION.md'), `# 当前叙事焦点\n`, 'utf-8');
    fs.writeFileSync(this.branchEntitiesIndexPath(gameId, branchId), '[]\n', 'utf-8');

    const nowIso = new Date().toISOString();
    const branchMeta: BranchMetadata = {
      branchId,
      gameId,
      name: '主线',
      dshSessionId: `dsh-sess-${gameId}-${branchId}`,
      createdAt: nowIso,
      status: 'active',
    };
    this.saveBranchMeta(branchMeta);
    this.saveCheckpoints(gameId, branchId, []);
    const commitHash = this.initBranchGitRepo(branchDir);
    branchMeta.headCommit = commitHash;
    this.saveBranchMeta(branchMeta);

    const gameMeta: GameMetadata = {
      gameId,
      playerId,
      title,
      phase: 'co_creation',
      activeBranchId: branchId,
      dshSessionId: branchMeta.dshSessionId,
      createdAt: nowIso,
      updatedAt: nowIso,
      coCreation: {
        coCreationSessionId: `cocreate-sess-${gameId}-${Date.now().toString(36)}`,
        proposals: [],
        customDirection: '',
        customOpening: '',
        worldSummary: openingTurn.worldSummary,
        protagonistSummary: openingTurn.protagonistSummary,
        openingSummary: openingTurn.openingSummary,
        toneNotes: openingTurn.toneNotes,
        readyToStart: openingTurn.readyToStart,
        suggestedReplies: openingTurn.suggestedReplies,
        negotiationHistory: input?.skipInitialLlmGreeting
          ? []
          : [
              {
                role: 'co_creation_agent',
                text: openingTurn.reply,
                createdAt: nowIso,
              },
            ],
        confirmed: false,
      },
    };
    this.saveGame(gameMeta);

    return { game: gameMeta, branch: branchMeta, openingTurn };
  }

  public async sendCoCreationMessage(input: {
    gameId: string;
    playerMessage: string;
    llmDriver: LlmDriver;
  }): Promise<{
    game: GameMetadata;
    turnResult: CoCreationTurnResult;
  }> {
    const game = this.getGame(input.gameId);
    const playerId = game.playerId;
    const branchDir = this.getBranchDir(game.gameId, game.activeBranchId);

    const worldSummaryPref = this.observers.readObserverFiles(playerId, 'world').summaryMd;
    const characterSummaryPref = this.observers.readObserverFiles(playerId, 'character').summaryMd;
    const plotSummaryPref = this.observers.readObserverFiles(playerId, 'plot').summaryMd;
    const writingSummaryPref = this.observers.readObserverFiles(playerId, 'writing').summaryMd;

    const historyBefore = game.coCreation.negotiationHistory.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    const turnResult = await input.llmDriver.runCoCreationTurn({
      worldSummaryPref,
      characterSummaryPref,
      plotSummaryPref,
      writingSummaryPref,
      currentDraft: {
        title: game.title,
        worldSummary: game.coCreation.worldSummary,
        protagonistSummary: game.coCreation.protagonistSummary,
        openingSummary: game.coCreation.openingSummary,
        toneNotes: game.coCreation.toneNotes,
      },
      conversationHistory: historyBefore,
      playerMessage: input.playerMessage,
    });

    const nowIso = new Date().toISOString();
    game.coCreation.negotiationHistory.push(
      {
        role: 'player',
        text: input.playerMessage,
        createdAt: nowIso,
      },
      {
        role: 'co_creation_agent',
        text: turnResult.reply,
        createdAt: nowIso,
      },
    );

    if (turnResult.title && turnResult.title !== '待定新篇') {
      game.title = turnResult.title;
    }
    game.coCreation.worldSummary = turnResult.worldSummary;
    game.coCreation.protagonistSummary = turnResult.protagonistSummary;
    game.coCreation.openingSummary = turnResult.openingSummary;
    game.coCreation.toneNotes = turnResult.toneNotes;
    game.coCreation.readyToStart = turnResult.readyToStart;
    game.coCreation.suggestedReplies = turnResult.suggestedReplies;
    if (turnResult.toneNotes) {
      game.coCreation.customDirection = turnResult.toneNotes;
    }
    if (turnResult.openingSummary) {
      game.coCreation.customOpening = turnResult.openingSummary;
    }
    this.saveGame(game);

    // Update distilled WORLD.md and DIRECTION.md drafts on disk (STORY.md stays untouched so Story Agent context remains clean)
    const directionLines = [
      `# 本局创作方向 — ${game.title}`,
      '',
      game.coCreation.protagonistSummary
        ? `- [本局主角设定] ${game.coCreation.protagonistSummary}`
        : '',
      game.coCreation.openingSummary ? `- [本局开场形式] ${game.coCreation.openingSummary}` : '',
      game.coCreation.toneNotes ? `- [本局覆盖] ${game.coCreation.toneNotes}` : '',
      '',
    ].filter((l) => l !== '');
    fs.writeFileSync(
      path.join(branchDir, 'DIRECTION.md'),
      directionLines.join('\n') + '\n',
      'utf-8',
    );

    if (game.coCreation.worldSummary) {
      fs.writeFileSync(
        path.join(branchDir, 'WORLD.md'),
        `# ${game.title}\n\n${game.coCreation.worldSummary}\n`,
        'utf-8',
      );
    }

    return { game, turnResult };
  }

  public updateCoCreationDraft(input: {
    gameId: string;
    title?: string;
    worldSummary?: string;
    protagonistSummary?: string;
    openingSummary?: string;
    toneNotes?: string;
  }): GameMetadata {
    const game = this.getGame(input.gameId);
    const branchDir = this.getBranchDir(game.gameId, game.activeBranchId);

    if (input.title && input.title.trim() && input.title.trim() !== '待定新篇') {
      game.title = input.title.trim();
    }
    if (input.worldSummary !== undefined && input.worldSummary.trim()) {
      game.coCreation.worldSummary = input.worldSummary.trim();
    }
    if (input.protagonistSummary !== undefined && input.protagonistSummary.trim()) {
      game.coCreation.protagonistSummary = input.protagonistSummary.trim();
    }
    if (input.openingSummary !== undefined && input.openingSummary.trim()) {
      game.coCreation.openingSummary = input.openingSummary.trim();
      game.coCreation.customOpening = input.openingSummary.trim();
    }
    if (input.toneNotes !== undefined && input.toneNotes.trim()) {
      game.coCreation.toneNotes = input.toneNotes.trim();
      game.coCreation.customDirection = input.toneNotes.trim();
    }
    game.coCreation.readyToStart = Boolean(
      game.coCreation.worldSummary &&
        game.coCreation.protagonistSummary &&
        game.coCreation.openingSummary,
    );
    this.saveGame(game);

    const directionLines = [
      `# 本局创作方向 — ${game.title}`,
      '',
      game.coCreation.protagonistSummary
        ? `- [本局主角设定] ${game.coCreation.protagonistSummary}`
        : '',
      game.coCreation.openingSummary ? `- [本局开场形式] ${game.coCreation.openingSummary}` : '',
      game.coCreation.toneNotes ? `- [本局覆盖] ${game.coCreation.toneNotes}` : '',
      '',
    ].filter((l) => l !== '');
    fs.writeFileSync(
      path.join(branchDir, 'DIRECTION.md'),
      directionLines.join('\n') + '\n',
      'utf-8',
    );

    if (game.coCreation.worldSummary) {
      fs.writeFileSync(
        path.join(branchDir, 'WORLD.md'),
        `# ${game.title}\n\n${game.coCreation.worldSummary}\n`,
        'utf-8',
      );
    }

    return game;
  }

  public async createGameInCoCreation(input: {
    playerId?: string;
    gameId: string;
    title: string;
    context?: string;
    themeOverride?: string;
    initialDirection?: string[];
  }): Promise<{
    game: GameMetadata;
    branch: BranchMetadata;
    proposals: GameMetadata['coCreation']['proposals'];
  }> {
    const playerId = input.playerId ?? 'default-player';
    this.observers.ensurePlayerInitialized(playerId);

    const branchId = 'main';
    const branchDir = this.getBranchDir(input.gameId, branchId);
    fs.mkdirSync(path.join(branchDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'locations'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'world_facts'), { recursive: true });
    fs.mkdirSync(path.join(branchDir, 'events'), { recursive: true });

    const consultOut = await this.observers.consultWorld({
      playerId,
      gameId: input.gameId,
      branchId,
      context: input.context || input.title,
      themeOverride: input.themeOverride,
    });

    const directionLines = [
      `# 本局创作方向 — ${input.title}`,
      '',
      ...(input.initialDirection && input.initialDirection.length > 0
        ? input.initialDirection.map((d) => `- [本局覆盖] ${d}`)
        : input.themeOverride
          ? [`- [本局覆盖] ${input.themeOverride}`]
          : []),
      '',
    ];

    fs.writeFileSync(path.join(branchDir, 'DIRECTION.md'), directionLines.join('\n'), 'utf-8');
    fs.writeFileSync(
      path.join(branchDir, 'WORLD.md'),
      `# ${input.title}\n\n${input.context || ''}\n`,
      'utf-8',
    );
    fs.writeFileSync(path.join(branchDir, 'STORY.md'), `# ${input.title}\n`, 'utf-8');
    fs.writeFileSync(path.join(branchDir, 'ATTENTION.md'), `# 当前叙事焦点\n`, 'utf-8');

    const nowIso = new Date().toISOString();
    const branchMeta: BranchMetadata = {
      branchId,
      gameId: input.gameId,
      name: '主线',
      dshSessionId: `dsh-sess-${input.gameId}-${branchId}`,
      createdAt: nowIso,
      status: 'active',
    };
    this.saveBranchMeta(branchMeta);
    this.saveCheckpoints(input.gameId, branchId, []);
    const commitHash = this.initBranchGitRepo(branchDir);
    branchMeta.headCommit = commitHash;
    this.saveBranchMeta(branchMeta);

    const initCheckpoint: TurnCheckpoint = {
      checkpointId: `cp-${input.gameId}-${branchId}-0`,
      gameId: input.gameId,
      branchId,
      turnId: 'turn-0',
      turnNumber: 0,
      sessionSeq: 0,
      gitCommitHash: commitHash,
      assistantMessageId: `msg-${input.gameId}-init-0`,
      assistantText: `开启《${input.title}》共创构思。`,
      toolCallIds: [consultOut.toolCallId],
      createdAt: nowIso,
    };
    this.saveCheckpoints(input.gameId, branchId, [initCheckpoint]);

    const gameMeta: GameMetadata = {
      gameId: input.gameId,
      playerId,
      title: input.title,
      phase: 'co_creation',
      activeBranchId: branchId,
      dshSessionId: branchMeta.dshSessionId,
      createdAt: nowIso,
      updatedAt: nowIso,
      coCreation: {
        coCreationSessionId: `cocreate-sess-${input.gameId}`,
        proposals: consultOut.proposals,
        selectedProposalId: consultOut.proposals[0]?.id,
        customGenre: input.themeOverride,
        customDirection: (input.initialDirection ?? []).join('；'),
        customOpening: '',
        worldSummary: input.context || '',
        protagonistSummary: '',
        openingSummary: '',
        toneNotes: input.themeOverride || (input.initialDirection ?? []).join('；'),
        readyToStart: false,
        suggestedReplies: [],
        negotiationHistory: [
          {
            role: 'co_creation_agent',
            text: `已为您构思了 ${consultOut.proposals.length} 个故事开篇方向，您可以选择其一或补充您的本局想法。`,
            createdAt: nowIso,
          },
        ],
        confirmed: false,
      },
    };
    this.saveGame(gameMeta);

    return { game: gameMeta, branch: branchMeta, proposals: consultOut.proposals };
  }

  public negotiateCoCreation(input: {
    gameId: string;
    playerRequest: string;
    tasteOverrides?: string[];
    selectedProposalId?: string;
  }): {
    directionContent: string;
    coCreationReply: string;
    longTermProfileUnchanged: boolean;
  } {
    const game = this.getGame(input.gameId);
    const branchDir = this.getBranchDir(game.gameId, game.activeBranchId);
    const directionPath = path.join(branchDir, 'DIRECTION.md');
    const existingDirection = fs.existsSync(directionPath)
      ? fs.readFileSync(directionPath, 'utf-8')
      : `# 本局创作方向 — ${game.title}\n`;

    const overrides =
      input.tasteOverrides && input.tasteOverrides.length > 0
        ? input.tasteOverrides
        : [input.playerRequest.trim()];

    const lines = existingDirection.split('\n');
    for (const ov of overrides) {
      const line = `- [本局覆盖] ${ov}`;
      if (!lines.includes(line)) {
        lines.push(line);
      }
    }

    const updatedDirection = lines.join('\n').trim() + '\n';
    fs.writeFileSync(directionPath, updatedDirection, 'utf-8');

    if (input.selectedProposalId) {
      game.coCreation.selectedProposalId = input.selectedProposalId;
    }
    game.coCreation.customDirection = overrides.join('；');
    game.coCreation.negotiationHistory.push(
      {
        role: 'player',
        text: input.playerRequest,
        createdAt: new Date().toISOString(),
      },
      {
        role: 'co_creation_agent',
        text: `已记录本局创作方向：${overrides.join('；')}`,
        createdAt: new Date().toISOString(),
      },
    );
    this.saveGame(game);

    const coCreationReply = [
      `已将本局方向记录到当前故事设定中：`,
      ...overrides.map((o) => `- ${o}`),
    ].join('\n');

    return {
      directionContent: updatedDirection,
      coCreationReply,
      longTermProfileUnchanged: true,
    };
  }

  public async confirmCoCreationAndStartActOne(input: {
    gameId: string;
    worldSettingSummary?: string;
    openingSceneTitle?: string;
    openingLocationId?: string;
    openingLocationName?: string;
    openingLocation?: {
      id: string;
      name: string;
      summary: string;
      traits?: string[];
    };
    openingFactId?: string;
    openingFactTitle?: string;
    openingProtagonistCompanion?: {
      id: string;
      name: string;
      role: string;
      keywords: string[];
      description: string;
    };
    llmDriver?: LlmDriver;
    systemPromptPrefix?: string;
    trailingPreferenceContext?: string;
  }): Promise<{
    game: GameMetadata;
    checkpoint: TurnCheckpoint;
    actOneNarrative: string;
  }> {
    const game = this.getGame(input.gameId);
    const branchId = game.activeBranchId;
    const branchDir = this.getBranchDir(game.gameId, branchId);

    const distilledWorld =
      input.worldSettingSummary ||
      game.coCreation.worldSummary ||
      game.coCreation.proposals[0]?.coreConflict ||
      game.title;
    const distilledProtagonist = game.coCreation.protagonistSummary || '';
    const distilledOpening =
      game.coCreation.openingSummary ||
      game.coCreation.customOpening ||
      game.coCreation.proposals[0]?.openingHook ||
      '';
    const openingSceneTitle =
      input.openingSceneTitle ||
      (game.title && game.title !== '待定新篇' ? `${game.title} · 序幕` : '序幕');

    if (game.title === '待定新篇' && distilledWorld) {
      game.title = distilledWorld.slice(0, 14);
    }

    const worldMdContent = [
      `# ${game.title}`,
      '',
      distilledWorld,
      distilledProtagonist ? `\n## 主角设定\n${distilledProtagonist}` : '',
      distilledOpening ? `\n## 开篇情境\n${distilledOpening}` : '',
      '',
    ]
      .filter(Boolean)
      .join('\n');

    fs.writeFileSync(path.join(branchDir, 'WORLD.md'), worldMdContent, 'utf-8');

    const locId = input.openingLocation?.id ?? input.openingLocationId;
    const locName = input.openingLocation?.name ?? input.openingLocationName;
    const locSummary = input.openingLocation?.summary ?? distilledWorld;
    const locKeywords = input.openingLocation?.traits ?? (locName ? [locName] : []);

    if (locId && locName) {
      const locContent = [`# ${locName}`, '', locSummary, ''].join('\n');
      fs.writeFileSync(path.join(branchDir, 'locations', `${locId}.md`), locContent, 'utf-8');
      this.upsertEntityCardRecord(game.gameId, branchId, {
        id: locId,
        name: locName,
        type: 'location',
        filePath: `locations/${locId}.md`,
        summary: locSummary,
        keywords: locKeywords,
        content: locContent,
      });
    }

    if (input.openingFactId && input.openingFactTitle) {
      const factContent = [`# ${input.openingFactTitle}`, '', distilledWorld, ''].join('\n');
      fs.writeFileSync(
        path.join(branchDir, 'world_facts', `${input.openingFactId}.md`),
        factContent,
        'utf-8',
      );
      this.upsertEntityCardRecord(game.gameId, branchId, {
        id: input.openingFactId,
        name: input.openingFactTitle,
        type: 'world_fact',
        filePath: `world_facts/${input.openingFactId}.md`,
        summary: distilledWorld,
        keywords: [input.openingFactTitle],
        content: factContent,
      });
    }

    const toolCallIds: string[] = [];

    if (input.openingProtagonistCompanion) {
      const char = input.openingProtagonistCompanion;
      const designRes = await this.observers.designCharacter({
        playerId: game.playerId,
        gameId: game.gameId,
        branchId,
        turnId: 'turn-1',
        worldContext: distilledWorld,
        roleInStory: char.role,
        constraints: char.keywords.join('、'),
      });
      toolCallIds.push(designRes.toolCallId);

      const charContent = [
        `# ${char.name}`,
        '',
        `- 定位：${char.role}`,
        '',
        char.description,
        '',
      ].join('\n');
      fs.writeFileSync(
        path.join(branchDir, 'characters', `${char.id}.md`),
        charContent,
        'utf-8',
      );
      this.upsertEntityCardRecord(game.gameId, branchId, {
        id: char.id,
        name: char.name,
        type: 'character',
        filePath: `characters/${char.id}.md`,
        summary: `${char.role} — ${char.description}`,
        keywords: char.keywords,
        content: charContent,
      });
    } else if (distilledProtagonist) {
      const designRes = await this.observers.designCharacter({
        playerId: game.playerId,
        gameId: game.gameId,
        branchId,
        turnId: 'turn-1',
        worldContext: distilledWorld,
        roleInStory: '主角',
        constraints: distilledProtagonist,
      });
      toolCallIds.push(designRes.toolCallId);

      const protagonistContent = [
        `# 主角`,
        '',
        `- 定位：玩家扮演角色`,
        '',
        distilledProtagonist,
        '',
      ].join('\n');
      fs.writeFileSync(
        path.join(branchDir, 'characters', 'protagonist.md'),
        protagonistContent,
        'utf-8',
      );
      this.upsertEntityCardRecord(game.gameId, branchId, {
        id: 'protagonist',
        name: '主角',
        type: 'character',
        filePath: 'characters/protagonist.md',
        summary: distilledProtagonist,
        keywords: [distilledProtagonist],
        content: protagonistContent,
      });
    }

    const directionPath = path.join(branchDir, 'DIRECTION.md');
    const directionMd = fs.existsSync(directionPath)
      ? fs.readFileSync(directionPath, 'utf-8')
      : `# 本局创作方向 — ${game.title}\n`;

    let actOneNarrative = '';
    if (input.llmDriver && !input.worldSettingSummary) {
      actOneNarrative = await input.llmDriver.generateActOneOpening({
        systemPromptPrefix: input.systemPromptPrefix || STORY_AGENT_SYSTEM_PROMPT,
        title: openingSceneTitle,
        worldMd: worldMdContent,
        directionMd,
        protagonistSummary: distilledProtagonist,
        openingSummary: distilledOpening,
        trailingPreferenceContext: input.trailingPreferenceContext || '',
      });
    } else {
      actOneNarrative = [
        `### 第一幕：${openingSceneTitle}`,
        '',
        distilledWorld,
        ...(distilledProtagonist ? ['', `主角设定：${distilledProtagonist}`] : []),
        ...(distilledOpening ? ['', `开篇情境：${distilledOpening}`] : []),
        ...(input.openingProtagonistCompanion
          ? [
              '',
              `${input.openingProtagonistCompanion.name}（${input.openingProtagonistCompanion.role}）：${input.openingProtagonistCompanion.description}`,
            ]
          : []),
      ].join('\n');
    }

    fs.writeFileSync(
      path.join(branchDir, 'STORY.md'),
      [`# ${game.title}`, '', actOneNarrative, ''].join('\n'),
      'utf-8',
    );

    fs.writeFileSync(
      path.join(branchDir, 'ATTENTION.md'),
      [`# 当前叙事焦点`, '', `- 当前章节：${openingSceneTitle}`, ''].join('\n'),
      'utf-8',
    );

    game.phase = 'playing';
    game.coCreation.confirmed = true;
    this.saveGame(game);

    const checkpoint = this.commitTurnCheckpoint({
      gameId: game.gameId,
      branchId,
      turnNumber: 1,
      sessionSeq: 1,
      assistantMessageId: `msg-${game.gameId}-${branchId}-t1`,
      assistantText: actOneNarrative,
      toolCallIds,
    });

    return { game, checkpoint, actOneNarrative };
  }

  public commitTurnCheckpoint(input: {
    gameId: string;
    branchId: string;
    turnNumber: number;
    sessionSeq: number;
    userMessageId?: string;
    assistantMessageId: string;
    assistantText: string;
    toolCallIds: string[];
  }): TurnCheckpoint {
    const game = this.getGame(input.gameId);
    const branchDir = this.getBranchDir(input.gameId, input.branchId);
    const branchMeta = this.getBranchMeta(input.gameId, input.branchId);
    const checkpoints = this.listCheckpoints(input.gameId, input.branchId);
    const turnId = `turn-${input.turnNumber}`;
    const contentVersion = `ver-${input.assistantMessageId}`;

    this.store.saveTextSnapshot({
      playerId: game.playerId,
      snapshotId: contentVersion,
      gameId: input.gameId,
      branchId: input.branchId,
      turnId,
      messageId: input.assistantMessageId,
      text: input.assistantText,
    });

    this.store.recordExposure({
      playerId: game.playerId,
      domain: 'shared',
      gameId: input.gameId,
      branchId: input.branchId,
      turnId,
      messageId: input.assistantMessageId,
      contentVersion,
      contentExcerpt: input.assistantText,
      fullText: input.assistantText,
      status: 'shown',
      target: {
        type: 'story_message',
        id: input.assistantMessageId,
        version: contentVersion,
      },
    });

    this.runGit(branchDir, ['add', '-A']);
    const status = this.runGit(branchDir, ['status', '--porcelain']);
    if (status.length > 0) {
      this.runGit(branchDir, [
        'commit',
        '-m',
        `Turn ${input.turnNumber} checkpoint (${input.assistantMessageId})`,
      ]);
    } else {
      this.runGit(branchDir, [
        'commit',
        '--allow-empty',
        '-m',
        `Turn ${input.turnNumber} checkpoint (${input.assistantMessageId})`,
      ]);
    }
    let gitCommitHash = this.runGit(branchDir, ['rev-parse', 'HEAD']);

    const checkpoint: TurnCheckpoint = {
      checkpointId: `cp-${input.gameId}-${input.branchId}-${input.turnNumber}`,
      gameId: input.gameId,
      branchId: input.branchId,
      turnId,
      turnNumber: input.turnNumber,
      sessionSeq: input.sessionSeq,
      gitCommitHash,
      userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId,
      assistantText: input.assistantText,
      toolCallIds: input.toolCallIds,
      createdAt: new Date().toISOString(),
    };

    const existingIdx = checkpoints.findIndex((c) => c.turnNumber === input.turnNumber);
    if (existingIdx >= 0) {
      checkpoints[existingIdx] = checkpoint;
    } else {
      checkpoints.push(checkpoint);
    }
    this.saveCheckpoints(input.gameId, input.branchId, checkpoints);
    branchMeta.headCommit = gitCommitHash;
    this.saveBranchMeta(branchMeta);

    this.runGit(branchDir, ['add', '.tarven-branch.json', '.tarven-checkpoints.json']);
    this.runGit(branchDir, ['commit', '--amend', '--no-edit']);
    gitCommitHash = this.runGit(branchDir, ['rev-parse', 'HEAD']);
    checkpoint.gitCommitHash = gitCommitHash;
    branchMeta.headCommit = gitCommitHash;
    this.saveCheckpoints(input.gameId, input.branchId, checkpoints);
    this.saveBranchMeta(branchMeta);
    this.runGit(branchDir, ['add', '.tarven-branch.json', '.tarven-checkpoints.json']);
    this.runGit(branchDir, ['commit', '--amend', '--no-edit']);
    checkpoint.gitCommitHash = this.runGit(branchDir, ['rev-parse', 'HEAD']);

    return checkpoint;
  }

  public async rollbackAndForkBranch(input: {
    gameId: string;
    fromBranchId?: string;
    targetTurnNumber: number;
    newBranchId?: string;
    reasonDomain?: ObserverDomain;
    freeTextReason?: string;
  }): Promise<{
    newBranch: BranchMetadata;
    restoredCheckpoint: TurnCheckpoint;
    rejectedExposures: ObservationEnvelope<ExposurePayload>[];
    feedbackEnvelope: ObservationEnvelope;
  }> {
    const game = this.getGame(input.gameId);
    const sourceBranchId = input.fromBranchId || game.activeBranchId;
    const sourceCheckpoints = this.listCheckpoints(input.gameId, sourceBranchId);
    const sourceBranchDir = this.getBranchDir(input.gameId, sourceBranchId);

    const targetCheckpoint = sourceCheckpoints.find(
      (cp) => cp.turnNumber === input.targetTurnNumber,
    );
    if (!targetCheckpoint) {
      throw new Error(
        `TurnCheckpoint ${input.targetTurnNumber} not found in branch ${sourceBranchId}`,
      );
    }

    const rejectedTurnIds = sourceCheckpoints
      .filter((cp) => cp.turnNumber > input.targetTurnNumber)
      .map((cp) => cp.turnId);

    const newBranchId =
      input.newBranchId || `branch-t${input.targetTurnNumber}-${Date.now().toString(36).slice(-4)}`;
    const newBranchDir = this.getBranchDir(input.gameId, newBranchId);

    if (fs.existsSync(newBranchDir)) {
      fs.rmSync(newBranchDir, { recursive: true, force: true });
    }
    fs.mkdirSync(newBranchDir, { recursive: true });

    this.runGit(this.gameDir(input.gameId), [
      'clone',
      '--no-hardlinks',
      sourceBranchDir,
      newBranchDir,
    ]);
    this.runGit(newBranchDir, ['checkout', '-B', newBranchId, targetCheckpoint.gitCommitHash]);

    const nowIso = new Date().toISOString();
    const newBranchMeta: BranchMetadata = {
      branchId: newBranchId,
      gameId: input.gameId,
      name: `第 ${input.targetTurnNumber} 幕平行线`,
      parentBranchId: sourceBranchId,
      forkedFromTurnId: targetCheckpoint.turnId,
      forkedFromCommit: targetCheckpoint.gitCommitHash,
      dshSessionId: `dsh-sess-${input.gameId}-${newBranchId}`,
      headCommit: targetCheckpoint.gitCommitHash,
      createdAt: nowIso,
      status: 'active',
    };
    const forkedCheckpoints = sourceCheckpoints
      .filter((cp) => cp.turnNumber <= input.targetTurnNumber)
      .map((cp) => ({ ...cp, branchId: newBranchId }));

    this.saveBranchMeta(newBranchMeta);
    this.saveCheckpoints(input.gameId, newBranchId, forkedCheckpoints);
    this.runGit(newBranchDir, ['add', '.tarven-branch.json', '.tarven-checkpoints.json']);
    this.runGit(newBranchDir, [
      'commit',
      '-m',
      `Fork branch ${newBranchId} from ${sourceBranchId}@${targetCheckpoint.turnId}`,
    ]);
    newBranchMeta.headCommit = this.runGit(newBranchDir, ['rev-parse', 'HEAD']);
    this.saveBranchMeta(newBranchMeta);

    const fbEnv = this.store.recordFeedback({
      playerId: game.playerId,
      gameId: input.gameId,
      branchId: sourceBranchId,
      turnId: targetCheckpoint.turnId,
      target: {
        type: 'story_message',
        id: targetCheckpoint.assistantMessageId,
      },
      uiEntry: 'rollback',
      explicitDomain: input.reasonDomain ?? 'shared',
      polarity: 'dislike',
      freeText: input.freeTextReason ?? '',
      rejectedVersionId: `${sourceBranchId}:after-${targetCheckpoint.turnId}`,
      acceptedVersionId: `${newBranchId}:${targetCheckpoint.turnId}`,
    });

    const rejectedExposures = this.store.markExposuresRejectedAfterTurn({
      playerId: game.playerId,
      gameId: input.gameId,
      branchId: sourceBranchId,
      rejectedTurnIds,
      rollbackEventId: fbEnv.eventId,
    });

    if (fbEnv.domain !== 'shared') {
      await this.observers.processFeedback(fbEnv);
    }

    game.activeBranchId = newBranchId;
    game.dshSessionId = newBranchMeta.dshSessionId;
    this.saveGame(game);

    return {
      newBranch: newBranchMeta,
      restoredCheckpoint: targetCheckpoint,
      rejectedExposures,
      feedbackEnvelope: fbEnv,
    };
  }

  public switchBranch(gameId: string, branchId: string): GameMetadata {
    const game = this.getGame(gameId);
    const branch = this.getBranchMeta(gameId, branchId);
    game.activeBranchId = branchId;
    game.dshSessionId = branch.dshSessionId;
    this.saveGame(game);
    return game;
  }

  public async applyPreferenceCorrection(input: PreferenceCorrectionInput): Promise<{
    scope: 'current_game' | 'long_term';
    updatedFile: string;
    content: string;
  }> {
    const game = this.getGame(input.gameId);
    const playerId = input.playerId ?? game.playerId;
    const branchId = input.branchId || game.activeBranchId;

    if (input.scope === 'current_game') {
      const branchDir = this.getBranchDir(input.gameId, branchId);
      const directionPath = path.join(branchDir, 'DIRECTION.md');
      const current = fs.existsSync(directionPath)
        ? fs.readFileSync(directionPath, 'utf-8')
        : `# 本局创作方向 — ${game.title}\n`;
      const actionLabel =
        input.action === 'delete'
          ? '移除本局偏好假设'
          : input.action === 'weaken'
            ? '弱化本局偏好强度'
            : '修正本局创作方向';
      const updated =
        current.trimEnd() +
        `\n- [本局覆盖 | 玩家手动修正 | ${input.domain} | ${actionLabel}] ${input.directive}\n`;
      fs.writeFileSync(directionPath, updated, 'utf-8');
      return {
        scope: 'current_game',
        updatedFile: `games/${input.gameId}/branches/${branchId}/DIRECTION.md`,
        content: updated,
      };
    } else {
      const fbEnv = this.store.recordFeedback({
        playerId,
        gameId: input.gameId,
        branchId,
        target: { type: 'game', id: input.gameId },
        uiEntry: 'preference_correction',
        explicitDomain: input.domain,
        polarity: input.action === 'delete' ? 'dislike' : 'like',
        freeText: `[玩家长期画像手动纠偏:${input.action}] ${input.directive}`,
        scope: 'long_term',
      });
      await this.observers.processFeedback(fbEnv);
      const summaryPath = path.join(
        this.observers.observerDir(playerId, input.domain),
        'SUMMARY.md',
      );
      const currentSummary = fs.existsSync(summaryPath)
        ? fs.readFileSync(summaryPath, 'utf-8').trim()
        : '';
      const updatedSummary =
        (currentSummary ? currentSummary + '\n' : '') +
        `- [玩家手动纠偏 (${input.action})] ${input.directive}\n`;
      fs.writeFileSync(summaryPath, updatedSummary, 'utf-8');
      const profileMd = this.observers.rebuildProfileIndex(playerId);
      return {
        scope: 'long_term',
        updatedFile: `players/${playerId}/observers/${input.domain}/SUMMARY.md & PROFILE.md`,
        content: profileMd,
      };
    }
  }

  public listBranchEntityCards(gameId: string, branchId: string): EntityCard[] {
    const branchDir = this.getBranchDir(gameId, branchId);
    const indexPath = this.branchEntitiesIndexPath(gameId, branchId);
    const indexedCards: EntityCard[] = fs.existsSync(indexPath)
      ? (JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as EntityCard[])
      : [];

    const cardsByKey = new Map<string, EntityCard>();
    for (const c of indexedCards) {
      const fullPath = path.join(branchDir, c.filePath);
      if (fs.existsSync(fullPath)) {
        cardsByKey.set(`${c.type}:${c.id}`, {
          ...c,
          content: fs.readFileSync(fullPath, 'utf-8'),
        });
      }
    }

    const scanFolder = (
      folder: string,
      type: 'character' | 'location' | 'world_fact',
    ) => {
      const dir = path.join(branchDir, folder);
      if (!fs.existsSync(dir)) return;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.md')) continue;
        const id = path.parse(file).name;
        const key = `${type}:${id}`;
        if (cardsByKey.has(key)) continue;

        const fullPath = path.join(dir, file);
        const content = fs.readFileSync(fullPath, 'utf-8');
        const lines = content
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const firstLine = lines[0] || id;
        const name = firstLine.startsWith('# ') ? firstLine.slice(2).trim() : firstLine;
        const bodyLines = lines.filter((l) => !l.startsWith('#') && !l.startsWith('- '));
        cardsByKey.set(key, {
          id,
          name,
          type,
          filePath: `${folder}/${file}`,
          summary: bodyLines[0] || name,
          keywords: [],
          content,
        });
      }
    };

    scanFolder('characters', 'character');
    scanFolder('locations', 'location');
    scanFolder('world_facts', 'world_fact');
    return Array.from(cardsByKey.values());
  }

  public readBranchWorldFiles(gameId: string, branchId: string): Record<string, string> {
    const branchDir = this.getBranchDir(gameId, branchId);
    const files = ['WORLD.md', 'DIRECTION.md', 'STORY.md', 'ATTENTION.md'];
    const result: Record<string, string> = {};
    for (const f of files) {
      const p = path.join(branchDir, f);
      result[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
    }
    return result;
  }
}
