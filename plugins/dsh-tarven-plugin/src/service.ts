import { ChapterStore } from '../../../src/tarven/chapters.ts';
import fs from 'node:fs';
import path from 'node:path';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { TarvenRuntime } from '../../../src/tarven/runtime.ts';
import type { ObserverDomain } from '../../../src/tarven/types.ts';
export class TarvenService extends TypertRemoteService {
  runtime: TarvenRuntime;
  chapters: ChapterStore;
  effectiveMessageIds?: (sessionId: string) => Set<string> | undefined;
  chaptersDraft!: (input: any) => Promise<any>;
  sessionEdit!: (input: any) => Promise<any>;
  constructor(ctx: any, runtime: TarvenRuntime) {
    super(ctx, 'tarven');
    this.runtime = runtime;
    this.chapters = new ChapterStore(runtime.workspaceRoot);
  }
  resolve(sessionId: string) {
    for (const game of this.runtime.world.listGames()) {
      if (game.coCreation.coCreationSessionId === sessionId)
        return {
          gameId: game.gameId,
          branchId: 'main',
          phase: 'co_creation' as const,
        };
      if (this.chapters.exists(game.gameId)) {
        const chapter = this.chapters.list(game.gameId).find(c => c.sessionId === sessionId);
        if (chapter) return { gameId: game.gameId, branchId: 'main', chapterId: chapter.id, phase: 'playing' as const };
      }

    }
    throw new Error('会话尚未绑定篇章');
  }
  bind(input: any) {
    if (!input.dshSessionId || !input.gameId) throw new Error('缺少会话或篇章');
    try {
      const existing = this.resolve(input.dshSessionId);
      if (existing.chapterId && input.chapterId && existing.chapterId !== input.chapterId) throw new Error('会话已属于其他章节');
      if (existing.gameId !== input.gameId)
        throw new Error('会话已属于其他篇章');
      return { ok: true };
    } catch (error) {
      if ((error as Error).message !== '会话尚未绑定篇章') throw error;
    }
    const game = this.runtime.world.getGame(input.gameId);
    if (game.phase === 'co_creation') {
      game.coCreation.coCreationSessionId = input.dshSessionId;
      this.runtime.world.saveGame(game);
    } else {
      const chapters = this.chapters.list(game.gameId);
      const chapterId = input.chapterId || chapters.find(c => c.kind === 'mainline' && c.status !== 'archived')?.id;
      if (!chapterId) throw new Error('请选择章节');
      this.chapters.bind(game.gameId, chapterId, input.dshSessionId);

    }
    return { ok: true };
  }
  state(input: any) {
    const binding = input.dshSessionId
      ? this.resolve(input.dshSessionId)
      : undefined;
    const state = this.runtime.getDashboardState(
      binding?.gameId || input.gameId,
      binding?.branchId,
    );
    if (!state.game || !this.chapters.exists(state.game.gameId)) return state;
    const chapters = this.chapters.list(state.game.gameId);
    const chapter = chapters.find(c => c.id === binding?.chapterId);
    const effective = chapter?.sessionId && this.effectiveMessageIds?.(chapter.sessionId);
    if (effective) state.checkpoints = state.checkpoints.filter(c => effective.has(c.assistantMessageId));
    return { ...state, chapters, chapter, checkpoints: chapter ? state.checkpoints.filter(c => c.nativeTurn?.startsWith(chapter.sessionId + ':')) : state.checkpoints };
  }
  async gamesConfirmCoCreation(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    if (game.coCreation.confirmed) return { game };
    if (!game.coCreation.readyToStart)
      throw new Error('请先完成世界、主角与开篇设定');
    const dir = this.runtime.world.getWorldDir(
      game.gameId,
    );
    fs.writeFileSync(
      path.join(dir, 'WORLD.md'),
      `# ${game.title}\n${game.coCreation.worldSummary}\n`,
    );
    if (!this.chapters.list(game.gameId).length) this.chapters.create(game.gameId, { kind: 'mainline', opening: game.coCreation.openingSummary }, []);
    fs.mkdirSync(path.join(dir, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'characters', 'protagonist.md'), '# 主角\n\n' + game.coCreation.protagonistSummary);
    game.phase = 'playing';
    game.coCreation.confirmed = true;
    this.runtime.world.saveGame(game);
    return { game };
  }
  chaptersCreate(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    if (!game.coCreation.confirmed) throw new Error('请先完成共创');
    return this.chapters.create(game.gameId, input, this.runtime.world.listEntityCards(game.gameId));
  }
  chaptersConfirm(input: any) {
    const changes = input.changes || [];
    const cards = this.runtime.world.listEntityCards(input.gameId);
    if (!Array.isArray(changes) || changes.some(c => typeof c.content !== 'string' || !c.content.trim() ||
      !(c.type === 'world' && c.id === 'world' || cards.some(card => card.id === c.id && card.type === c.type)))) throw new Error('无效设定变更');
    return this.chapters.publish(input.gameId, input.chapterId, input.revision, input.text, changes);
  }
  chaptersCancel(input: any) {
    return this.chapters.update(input.gameId, input.chapterId, c => {
      if (c.status !== 'review') throw new Error('章节不在确认状态');
      c.status = 'playing'; delete c.draft;
    });
  }
  archivesList(input: any) { return this.chapters.archives(input.gameId, input.offset); }
  archivesRead(input: any) {
    const c = this.chapters.get(input.gameId, input.archiveId);
    if (c.status !== 'archived') throw new Error('只能读取已确认存档');
    return { title: c.title, text: c.archive };
  }
  async design(input: any) {
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    const game = this.runtime.world.getGame(input.gameId);
    const branchId = input.branchId || 'main';
    const files = this.runtime.world.readWorldFiles(
      game.gameId,
    );
    const out = await this.runtime.observers.designCharacter({
      ...input,
      playerId: game.playerId,
      branchId,
      worldContext:
        Object.values(files).join('\n\n') +
        '\n## 当前设定集\n' +
        this.runtime.world
          .listEntityCards(game.gameId)
          .map((card) => card.content)
          .join('\n\n') +
        '\n' +
        input.worldContext,
    });
    return { ...out, characterId: input.entityId || out.toolCallId };
  }

  private consultationInput(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    const branchId = input.branchId || 'main';
    const files = this.runtime.world.readWorldFiles(game.gameId);
    const cards = this.runtime.world.listEntityCards(game.gameId);
    return {
      ...input, playerId: game.playerId, branchId,
      storyContext: Object.values(files).join('\n\n') + '\n## 当前设定集\n' + cards.map(card => card.content).join('\n\n'),
    };
  }

  async consultWorld(input: any) {
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    return this.runtime.observers.consultWorld(this.consultationInput(input));
  }

  async consultScene(input: any) {
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    return this.runtime.observers.consultScene(this.consultationInput(input));
  }

  async feedback(input: any) {
    const out = await this.runtime.submitExplicitUiFeedback({
      gameId: input?.gameId,
      branchId: input?.branchId,
      turnId: input?.turnId,
      uiEntry: input?.uiEntry || 'message_plot',
      target: input?.target || { type: 'story_message', id: 'turn-latest' },
      polarity: input?.polarity || 'like',
      continueSeeingRating: input?.continueSeeingRating,
      exploreMore: input?.exploreMore,
      freeText: input?.freeText || '',
      scope: input?.scope,
      explicitDomain: input?.explicitDomain,
    });
    return out;
  }
  async entitiesUpsert(input: any) {
    if (input.dshSessionId) Object.assign(input, this.resolve(input.dshSessionId));
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    const gameId = input?.gameId;
    if (!gameId) {
      throw new Error('请先开启篇章');
    }
    const game = this.runtime.world.getGame(gameId);
    const branchId = input.branchId || 'main';
    const entityType =
      input?.entityType === 'location' ? 'location' : 'character';
    const name = String(input?.name || '').trim();
    const summary = String(input?.summary || name).trim();
    const id = `${entityType}_${Date.now().toString(36)}`;
    const folder = entityType === 'location' ? 'locations' : 'characters';
    const relPath = `${folder}/${id}.md`;
    const fullPath = path.join(
      this.runtime.world.getWorldDir(gameId),
      relPath,
    );
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const content = `# ${name}\n\n${summary}\n`;
    fs.writeFileSync(fullPath, content, 'utf-8');
    this.runtime.world.upsertEntityCardRecord(gameId, {
      id,
      name,
      type: entityType,
      filePath: relPath,
      summary,
      keywords: [],
      content,
    });
    return { ok: true, id };
  }
  async preferenceCorrection(input: any) {
    const out = await this.runtime.world.applyPreferenceCorrection({
      gameId: input?.gameId,
      branchId: input?.branchId,
      domain: (input?.domain || 'plot') as ObserverDomain,
      scope: input?.scope === 'long_term' ? 'long_term' : 'current_game',
      action: input?.action || 'modify',
      directive: input?.directive || '',
    });
    return out;
  }
  async gamesCoCreateStart(input: any) {
    const out = await this.runtime.startCoCreationSession({
      gameId: input?.gameId,
      skipInitialLlmGreeting: Boolean(input?.skipInitialLlmGreeting),
    });
    this.chapters.initialize(out.game.gameId);
    const dshSessionId =
      typeof input?.dshSessionId === 'string' && input.dshSessionId.trim()
        ? input.dshSessionId.trim()
        : undefined;
    if (dshSessionId && out.game?.gameId) {
      this.bind({ dshSessionId, gameId: out.game.gameId });
    }
    return out;
  }
  async gamesCoCreateDraft(input: any) {
    if (this.runtime.world.getGame(input.gameId).coCreation.confirmed) {
      throw new Error('开篇设定已经归档，请在故事会话中继续');
    }
    const out = await this.runtime.updateCoCreationDraft({
      gameId: input?.gameId,
      title: input?.title,
      worldSummary: input?.worldSummary,
      protagonistSummary: input?.protagonistSummary,
      openingSummary: input?.openingSummary,
      toneNotes: input?.toneNotes,
    });
    return out;
  }
}
