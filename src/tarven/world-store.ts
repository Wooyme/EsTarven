import { StoryStore } from './story-store.ts';
import { copyPlayer, migratePlayers, playerDirectory } from './player-storage.ts';
import type { ObserverExecutionContext } from './llm-driver.ts';
import { SceneStore } from './scenes.ts';
import { TurnStore } from './turn-store.ts';
import { ChapterStore } from './chapters.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ConsultSceneInput,
  type ConsultSceneOutput,
  type DesignCharacterInput,
  type DesignCharacterOutput,
  type GameMetadata,
  type TurnCheckpoint,
  type ObserverDomain,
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
  execution?: ObserverExecutionContext;
  gameId: string;
  domain: ObserverDomain;
  scope: 'current_game' | 'long_term';
  action: 'modify' | 'weaken' | 'delete';
  directive: string;
}

export class WorldStore {
  public readonly workspaceRoot: string;
  public readonly turns: TurnStore;
  public readonly scenes: SceneStore;
  private readonly store: ProtocolEventStore;
  private readonly observers: ObserverManager;

  constructor(
    workspaceRoot: string,
    store: ProtocolEventStore,
    observers: ObserverManager,
    private readonly llmDriver: LlmDriver,
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.scenes = new SceneStore(this.workspaceRoot);
    this.store = store;
    this.observers = observers;
    this.turns = new TurnStore(this.workspaceRoot, store, id => this.getGame(id));
    this.ensureRootDirs();
    migratePlayers(this.workspaceRoot);
  }

  private ensureRootDirs(): void {
    fs.mkdirSync(path.join(this.workspaceRoot, 'games'), { recursive: true });
  }

  private gameDir(gameId: string): string {
    return path.dirname(playerDirectory(this.workspaceRoot, gameId));
  }

  private gameMetaPath(gameId: string): string {
    return path.join(this.gameDir(gameId), 'game.json');
  }

  public getWorldDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'world');
  }

  private entityIndexPath(gameId: string): string {
    return path.join(this.getWorldDir(gameId), '.tarven-entities.json');
  }

  public upsertEntityCardRecord(gameId: string, card: EntityCard): void {
    const indexPath = this.entityIndexPath(gameId);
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

  public persistCharacterDesign(input: DesignCharacterInput, output: DesignCharacterOutput): void {
    if (!input.gameId) throw new Error('角色设计缺少篇章');
    const game = this.getGame(input.gameId);
    const id = input.entityId || output.toolCallId;
    const t = { ...output.template, suggestedName: input.confirmedName || output.template.suggestedName };
    const content = `# ${t.suggestedName}\n\n性别：${t.gender}\n\n身份：${t.identity}\n\n## 外貌\n${t.appearance}\n\n## 性格与背景\n${t.personality}\n\n${input.knownFacts || ''}\n`;
    const store=new StoryStore(this.workspaceRoot);
    const existing=store.subjects(game.gameId).find(s=>s.id===input.subjectId);
    if(input.subjectSnapshot && JSON.stringify(existing)!==input.subjectSnapshot)throw Error('主体已变化，请重新构思');
    const filePath = `characters/${id}.md`;
    if (path.basename(id) !== id || id === '.' || id === '..') throw new Error('无效角色 ID');
    fs.writeFileSync(path.join(this.getWorldDir(game.gameId), filePath), content);
    store.transaction(game.gameId,data=>{
      store.applySubjects(data.subjects,[{id,name:t.suggestedName,kind:existing?.kind||'individual',knownFacts:input.knownFacts||existing?.knownFacts||''}]);
      if(input.subjectId)store.transferEvents(data,[{fromSubjectId:input.subjectId,toCharacterId:id}],[...this.listEntityCards(game.gameId).filter(c=>c.type==='character').map(c=>c.id),id]);
    });
    this.upsertEntityCardRecord(game.gameId, { id, name: t.suggestedName, type: 'character', filePath, summary: t.personality, keywords: [...output.candidateKeywords, ...output.explorationKeywords], content });
  }

  public sceneOwnershipContext(gameId:string) {
    const files=this.readWorldFiles(gameId),cards=this.listEntityCards(gameId);
    return {world:[files['WORLD.md'],...cards.filter(c=>c.type==='world_fact').map(c=>c.content)].filter(Boolean).join('\n\n'),subjects:new StoryStore(this.workspaceRoot).subjects(gameId),characters:cards.filter(c=>c.type==='character').map(({id,name,content})=>({id,name,content}))};
  }

  public prepareSceneConsultation(input:ConsultSceneInput,output:ConsultSceneOutput):ConsultSceneOutput {
    if(Boolean(output.ownerId)===Boolean(output.newSubject))throw Error('场景归属必须且只能提供 ownerId 或 newSubject');
    const store=new StoryStore(this.workspaceRoot),subjects=store.subjects(input.gameId);
    let ownerId:string,owner:string;
    if(output.ownerId){const subject=store.requireSubject(subjects,output.ownerId);ownerId=subject.id;owner=subject.name;}
    else {
      const s=output.newSubject!;
      if(Object.keys(s).some(k=>!['name','kind','knownFacts'].includes(k)) || !s.name?.trim() || !s.kind?.trim() || typeof s.knownFacts!=='string')throw Error('场景顾问只能提出简单主体');
      ownerId=output.toolCallId+'-owner';owner=s.name;
    }
    return {...output,...(output.ownerId?{ownerId}:{}),scene:{id:output.toolCallId,name:input.name,spaceType:input.spaceType,parentSceneId:input.parentSceneId,owner,ownerId,...output.sceneTemplate}};
  }

  public persistSceneConsultation(input: ConsultSceneInput, output: ConsultSceneOutput): void {
    if (!input.gameId) throw new Error('场景构思缺少篇章');
    const prepared=this.prepareSceneConsultation(input,output),scene=prepared.scene!;
    const subject=prepared.newSubject?{...prepared.newSubject,id:scene.ownerId!}:undefined;
    this.scenes.create(input.gameId,scene,input.chapterId || 'standalone',input.expectedSceneRevision,input.operationSeq,subject);
    Object.assign(output,prepared);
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
          const game=JSON.parse(fs.readFileSync(metaFile,'utf8')); if(game.formatVersion===2) games.push(game);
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
    const game=JSON.parse(fs.readFileSync(metaFile,'utf8')); if(game.formatVersion!==2) throw Error('旧故事格式不受支持，请开启新篇'); return game as GameMetadata;
  }

  public saveGame(meta: GameMetadata): void {
    fs.mkdirSync(this.gameDir(meta.gameId), { recursive: true });
    meta.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.gameMetaPath(meta.gameId), JSON.stringify(meta, null, 2), 'utf-8');
  }

  public async startCoCreationSession(input?: {
    gameId?: string;
    inheritFromGameId?: string;
    skipInitialLlmGreeting?: boolean;
  }): Promise<{
    game: GameMetadata;
    openingTurn: CoCreationTurnResult;
  }> {
    const existing = this.listGames();
    let nextIdx = existing.length + 1;
    while (fs.existsSync(this.gameDir(`game-${nextIdx}`))) {
      nextIdx++;
    }
    const gameId = input?.gameId || `game-${nextIdx}`;
    if (fs.existsSync(this.gameDir(gameId))) throw new Error('游戏已存在');
    const source = input?.inheritFromGameId;
    if (source) this.getGame(source);
    fs.mkdirSync(this.gameDir(gameId));
    try {
      if (source) await this.observers.withStablePlayer(source, () => copyPlayer(playerDirectory(this.workspaceRoot, source), playerDirectory(this.workspaceRoot, gameId)));
      this.observers.ensurePlayerInitialized(gameId);
    } catch (error) { fs.rmSync(this.gameDir(gameId), { recursive: true, force: true }); throw error; }
    try {
    const worldDir = this.getWorldDir(gameId);
    fs.mkdirSync(path.join(worldDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'locations'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'world_facts'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'events'), { recursive: true });

    const worldSummaryPref = this.observers.readObserverFiles(gameId, 'world').summaryMd;
    const characterSummaryPref = this.observers.readObserverFiles(gameId, 'character').summaryMd;
    const plotSummaryPref = this.observers.readObserverFiles(gameId, 'plot').summaryMd;
    const writingSummaryPref = this.observers.readObserverFiles(gameId, 'writing').summaryMd;

    const openingTurn: CoCreationTurnResult =
      !input?.skipInitialLlmGreeting
        ? await this.llmDriver.runCoCreationTurn({
            worldSummaryPref,
            characterSummaryPref,
            plotSummaryPref,
            writingSummaryPref,
            currentDraft: {},
            conversationHistory: [],
          })
        : {
            reply: '',
            suggestedReplies: [],
            title: '待定新篇',
            worldSummary: '',
            playerName: '',
            protagonistSummary: '',
            openingSummary: '',
            toneNotes: '',
            readyToStart: false,
          };

    const title = openingTurn.title || '待定新篇';
    fs.writeFileSync(
      path.join(worldDir, 'DIRECTION.md'),
      `# 本局创作方向 — ${title}\n`,
      'utf-8',
    );
    fs.writeFileSync(path.join(worldDir, 'WORLD.md'), `# ${title}\n`, 'utf-8');
    fs.writeFileSync(path.join(worldDir, 'ATTENTION.md'), `# 当前叙事焦点\n`, 'utf-8');
    fs.writeFileSync(this.entityIndexPath(gameId), '[]\n', 'utf-8');

    const nowIso = new Date().toISOString();
    this.turns.save(gameId, []);

    const gameMeta: GameMetadata = {
      formatVersion: 2,
      gameId,
      title,
      phase: 'co_creation',
      createdAt: nowIso,
      updatedAt: nowIso,
      coCreation: {
        coCreationSessionId: `cocreate-sess-${gameId}-${Date.now().toString(36)}`,
        customDirection: '',
        customOpening: '',
        worldSummary: openingTurn.worldSummary,
        playerName: openingTurn.playerName,
        protagonistSummary: openingTurn.protagonistSummary,
        openingSummary: openingTurn.openingSummary,
        toneNotes: openingTurn.toneNotes,
        readyToStart: Boolean(openingTurn.playerName?.trim()) && openingTurn.readyToStart,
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

    return { game: gameMeta, openingTurn };
    } catch (error) { fs.rmSync(this.gameDir(gameId), { recursive: true, force: true }); throw error; }
  }

  public async sendCoCreationMessage(input: {
    gameId: string;
    playerMessage: string;
  }): Promise<{
    game: GameMetadata;
    turnResult: CoCreationTurnResult;
  }> {
    const game = this.getGame(input.gameId);
    const gameId = game.gameId;
    const worldDir = this.getWorldDir(game.gameId);

    const worldSummaryPref = this.observers.readObserverFiles(gameId, 'world').summaryMd;
    const characterSummaryPref = this.observers.readObserverFiles(gameId, 'character').summaryMd;
    const plotSummaryPref = this.observers.readObserverFiles(gameId, 'plot').summaryMd;
    const writingSummaryPref = this.observers.readObserverFiles(gameId, 'writing').summaryMd;

    const historyBefore = game.coCreation.negotiationHistory.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    const turnResult = await this.llmDriver.runCoCreationTurn({
      worldSummaryPref,
      characterSummaryPref,
      plotSummaryPref,
      writingSummaryPref,
      currentDraft: {
        title: game.title,
        worldSummary: game.coCreation.worldSummary,
        playerName: game.coCreation.playerName,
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
    game.coCreation.playerName = turnResult.playerName;
    game.coCreation.protagonistSummary = turnResult.protagonistSummary;
    game.coCreation.openingSummary = turnResult.openingSummary;
    game.coCreation.toneNotes = turnResult.toneNotes;
    game.coCreation.readyToStart = Boolean(turnResult.playerName?.trim()) && turnResult.readyToStart;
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
      game.coCreation.toneNotes ? `- [本局覆盖] ${game.coCreation.toneNotes}` : '',
      '',
    ].filter((l) => l !== '');
    fs.writeFileSync(
      path.join(worldDir, 'DIRECTION.md'),
      directionLines.join('\n') + '\n',
      'utf-8',
    );

    if (game.coCreation.worldSummary) {
      fs.writeFileSync(
        path.join(worldDir, 'WORLD.md'),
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
    playerName?: string;
    protagonistSummary?: string;
    openingSummary?: string;
    toneNotes?: string;
  }): GameMetadata {
    const game = this.getGame(input.gameId);
    const worldDir = this.getWorldDir(game.gameId);

    if (input.title && input.title.trim() && input.title.trim() !== '待定新篇') {
      game.title = input.title.trim();
    }
    if (input.worldSummary !== undefined && input.worldSummary.trim()) {
      game.coCreation.worldSummary = input.worldSummary.trim();
    }
    if (input.playerName !== undefined) game.coCreation.playerName = input.playerName.trim();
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
      game.coCreation.playerName?.trim() && game.coCreation.worldSummary &&
        game.coCreation.protagonistSummary &&
        game.coCreation.openingSummary,
    );
    this.saveGame(game);

    const directionLines = [
      `# 本局创作方向 — ${game.title}`,
      '',
      game.coCreation.toneNotes ? `- [本局覆盖] ${game.coCreation.toneNotes}` : '',
      '',
    ].filter((l) => l !== '');
    fs.writeFileSync(
      path.join(worldDir, 'DIRECTION.md'),
      directionLines.join('\n') + '\n',
      'utf-8',
    );

    if (game.coCreation.worldSummary) {
      fs.writeFileSync(
        path.join(worldDir, 'WORLD.md'),
        `# ${game.title}\n\n${game.coCreation.worldSummary}\n`,
        'utf-8',
      );
    }

    return game;
  }

  public async createGameInCoCreation(input: {
    gameId: string;
    title: string;
    context?: string;
    themeOverride?: string;
    initialDirection?: string[];
  }): Promise<{
    game: GameMetadata;
  }> {
    const gameId = input.gameId;
    this.observers.ensurePlayerInitialized(gameId);

    const worldDir = this.getWorldDir(input.gameId);
    fs.mkdirSync(path.join(worldDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'locations'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'world_facts'), { recursive: true });
    fs.mkdirSync(path.join(worldDir, 'events'), { recursive: true });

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

    fs.writeFileSync(path.join(worldDir, 'DIRECTION.md'), directionLines.join('\n'), 'utf-8');
    fs.writeFileSync(
      path.join(worldDir, 'WORLD.md'),
      `# ${input.title}\n\n${input.context || ''}\n`,
      'utf-8',
    );
    fs.writeFileSync(path.join(worldDir, 'ATTENTION.md'), `# 当前叙事焦点\n`, 'utf-8');

    const nowIso = new Date().toISOString();
    this.turns.save(input.gameId, []);

    const initCheckpoint: TurnCheckpoint = {
      checkpointId: `cp-${input.gameId}-0`,
      gameId: input.gameId,
      turnId: 'turn-0',
      turnNumber: 0,
      sessionSeq: 0,
      assistantMessageId: `msg-${input.gameId}-init-0`,
      assistantText: `开启《${input.title}》共创构思。`,
      toolCallIds: [],
      createdAt: nowIso,
    };
    this.turns.save(input.gameId, [initCheckpoint]);

    const gameMeta: GameMetadata = {
      formatVersion: 2,
      gameId,
      title: input.title,
      phase: 'co_creation',
      createdAt: nowIso,
      updatedAt: nowIso,
      coCreation: {
        coCreationSessionId: `cocreate-sess-${input.gameId}`,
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
            text: `请说说您对世界、自己的角色和开场的想法。`,
            createdAt: nowIso,
          },
        ],
        confirmed: false,
      },
    };
    this.saveGame(gameMeta);

    return { game: gameMeta };
  }

  public negotiateCoCreation(input: {
    gameId: string;
    playerRequest: string;
    tasteOverrides?: string[];
  }): {
    directionContent: string;
    coCreationReply: string;
    longTermProfileUnchanged: boolean;
  } {
    const game = this.getGame(input.gameId);
    const worldDir = this.getWorldDir(game.gameId);
    const directionPath = path.join(worldDir, 'DIRECTION.md');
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
    openingLocation?: import('./scenes.ts').Scene;
    openingFactId?: string;
    openingFactTitle?: string;
    openingProtagonistCompanion?: {
      id: string;
      name: string;
      role: string;
      keywords: string[];
      description: string;
    };
    systemPromptPrefix?: string;
    trailingPreferenceContext?: string;
  }): Promise<{
    game: GameMetadata;
    checkpoint: TurnCheckpoint;
    actOneNarrative: string;
  }> {
    const game = this.getGame(input.gameId);
    const worldDir = this.getWorldDir(game.gameId);

    const distilledWorld =
      input.worldSettingSummary ||
      game.coCreation.worldSummary ||
      game.title;
    const distilledProtagonist = game.coCreation.protagonistSummary || '';
    const distilledOpening =
      game.coCreation.openingSummary ||
      game.coCreation.customOpening ||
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
      '',
    ]
      .filter(Boolean)
      .join('\n');

    fs.writeFileSync(path.join(worldDir, 'WORLD.md'), worldMdContent, 'utf-8');

    if(input.openingLocation) this.scenes.create(game.gameId,input.openingLocation,'standalone');

    if (input.openingFactId && input.openingFactTitle) {
      const factContent = [`# ${input.openingFactTitle}`, '', distilledWorld, ''].join('\n');
      fs.writeFileSync(
        path.join(worldDir, 'world_facts', `${input.openingFactId}.md`),
        factContent,
        'utf-8',
      );
      this.upsertEntityCardRecord(game.gameId, {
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
        gameId: game.gameId,
        turnId: 'turn-1',
        worldContext: distilledWorld,
        roleInStory: char.role,
        entityId: char.id,
        confirmedName: char.name,
        knownFacts: char.description,
        constraints: char.keywords.join('、'),
      });
      toolCallIds.push(designRes.toolCallId);
    }

    const directionPath = path.join(worldDir, 'DIRECTION.md');
    const directionMd = fs.existsSync(directionPath)
      ? fs.readFileSync(directionPath, 'utf-8')
      : `# 本局创作方向 — ${game.title}\n`;

    const actOneNarrative = await this.llmDriver.generateActOneOpening({
      systemPromptPrefix: input.systemPromptPrefix || STORY_AGENT_SYSTEM_PROMPT,
      title: openingSceneTitle,
      worldMd: worldMdContent,
      directionMd,
      protagonistSummary: distilledProtagonist,
      openingSummary: [
        distilledOpening,
        input.openingProtagonistCompanion
          ? `开场同行人物：${input.openingProtagonistCompanion.name}（${input.openingProtagonistCompanion.role}），${input.openingProtagonistCompanion.description}`
          : '',
      ].filter(Boolean).join('\n'),
      trailingPreferenceContext: input.trailingPreferenceContext || '',
    });

    fs.writeFileSync(
      path.join(worldDir, 'ATTENTION.md'),
      [`# 当前叙事焦点`, '', `- 当前章节：${openingSceneTitle}`, ''].join('\n'),
      'utf-8',
    );

    game.phase = 'playing';
    game.coCreation.confirmed = true;
    this.saveGame(game);

    const checkpoint = this.turns.record({
      gameId: game.gameId,
      turnNumber: 1,
      sessionSeq: 1,
      assistantMessageId: `msg-${game.gameId}-t1`,
      assistantText: actOneNarrative,
      toolCallIds,
    });

    return { game, checkpoint, actOneNarrative };
  }

  public recordPreferenceCorrection(input: PreferenceCorrectionInput) {
    this.getGame(input.gameId);
    return this.store.recordFeedback({
      gameId: input.gameId,
      target: { type: 'game', id: input.gameId },
      uiEntry: 'preference_correction',
      explicitDomain: input.domain,
      polarity: input.action === 'delete' ? 'dislike' : 'like',
      freeText: `[玩家长期画像手动纠偏:${input.action}] ${input.directive}`,
      scope: 'long_term',
    });
  }

  public async applyPreferenceCorrection(input: PreferenceCorrectionInput): Promise<{
    scope: 'current_game' | 'long_term';
    updatedFile: string;
    content: string;
  }> {
    const game = this.getGame(input.gameId);
    const gameId = game.gameId;

    if (input.scope === 'current_game') {
      const worldDir = this.getWorldDir(input.gameId);
      const directionPath = path.join(worldDir, 'DIRECTION.md');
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
        updatedFile: `games/${input.gameId}/world/DIRECTION.md`,
        content: updated,
      };
    } else {
      const fbEnv = this.recordPreferenceCorrection(input);
      const result = await this.observers.processFeedback(fbEnv, input.execution);
      if (result?.result === 'failed') throw new Error('反馈分析失败，请重试');
      const profileMd = this.observers.rebuildProfileIndex(gameId);
      return {
        scope: 'long_term',
        updatedFile: `games/${gameId}/player/observers/${input.domain}/SUMMARY.md & PROFILE.md`,
        content: profileMd,
      };
    }
  }

  public listEntityCards(gameId: string): EntityCard[] {
    const worldDir = this.getWorldDir(gameId);
    const indexPath = this.entityIndexPath(gameId);
    const indexedCards: EntityCard[] = fs.existsSync(indexPath)
      ? (JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as EntityCard[])
      : [];

    const cardsByKey = new Map<string, EntityCard>();
    for (const c of indexedCards) {
      if(c.type==='location') continue;
      if (c.type === 'character' && c.id === 'protagonist') continue;
      const fullPath = path.join(worldDir, c.filePath);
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
      const dir = path.join(worldDir, folder);
      if (!fs.existsSync(dir)) return;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.md')) continue;
        const id = path.parse(file).name;
        if (type === 'character' && id === 'protagonist') continue;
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
    for (const card of this.scenes.cards(gameId)) cardsByKey.set(`location:${card.id}`, card);
    scanFolder('world_facts', 'world_fact');
    const chapters = new ChapterStore(this.workspaceRoot);
    if (chapters.exists(gameId)) for (const chapter of chapters.list(gameId)) {
      if (chapter.status !== 'archived') continue;
      for (const change of chapter.changes || []) {
        const card = cardsByKey.get(`${change.type}:${change.id}`);
        if (card && change.type!=='location') cardsByKey.set(`${change.type}:${change.id}`, { ...card, content: change.content });
      }
    }
    return Array.from(cardsByKey.values());
  }

  public getPlayerCharacter(gameId: string) {
    const game = this.getGame(gameId);
    if (game.playerCharacter) return game.playerCharacter;
    const legacy = path.join(this.getWorldDir(gameId), 'characters', 'protagonist.md');
    return { name: game.coCreation.playerName || '',
      description: fs.existsSync(legacy) ? fs.readFileSync(legacy, 'utf8').split('\n').slice(1).join('\n').trim() : game.coCreation.protagonistSummary || '', revision: 0 };
  }

  public readWorldFiles(gameId: string): Record<string, string> {
    const worldDir = this.getWorldDir(gameId);
    const files = ['WORLD.md', 'DIRECTION.md', 'ATTENTION.md'];
    const player = this.getPlayerCharacter(gameId);
    const result: Record<string, string> = { 'PLAYER.md': `# 玩家角色\n姓名：${player.name || '尚未取名'}\n${player.description}\n这是玩家直接维护的自身资料，不得调用人物设计工具为其重建档案或推断人物偏好。` };
    for (const f of files) {
      const p = path.join(worldDir, f);
      result[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
    }
    const chapters = new ChapterStore(this.workspaceRoot);
    if (chapters.exists(gameId)) for (const chapter of chapters.list(gameId)) {
      if (chapter.status !== 'archived') continue;
      for (const change of chapter.changes || []) if (change.type === 'world') result['WORLD.md'] = change.content;
    }
    return result;
  }
}
