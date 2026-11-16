import { StoryStore } from '../../../src/tarven/story-store.ts';
import crypto from 'node:crypto';
import { ConsultationReviews } from './consultation-review';
import { ChapterStore } from '../../../src/tarven/chapters.ts';
import fs from 'node:fs';
import path from 'node:path';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { TarvenRuntime } from '../../../src/tarven/runtime.ts';
import type { FeedbackPayload, ObservationEnvelope, ObserverDomain } from '../../../src/tarven/types.ts';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
export class TarvenService extends TypertRemoteService {
  private feedbackFailures: { feedbackEventId: string; gameId: string; sessionId: string; message: string }[] = [];
  private feedbackShutdown = new AbortController();
  dispose() { this.feedbackShutdown.abort(); this.reviews.dispose(); }
  enqueueFeedback(feedback: ObservationEnvelope<FeedbackPayload>, sessionId: string) {
    void this.runtime.observers.processFeedback(feedback, { parentSessionId: sessionId, signal: this.feedbackShutdown.signal })
      .then(result => { if (result?.result === 'failed') throw new Error('偏好更新未完成'); })
      .catch(() => {
        if (this.feedbackShutdown.signal.aborted) return;
        this.feedbackFailures.push({ feedbackEventId: feedback.eventId, gameId: feedback.gameId, sessionId,
          message: '偏好更新未完成，请重新提交' });
        this.feedbackFailures = this.feedbackFailures.slice(-100);
      });
    return { accepted: true, feedbackEventId: feedback.eventId };
  }
  runtime: TarvenRuntime;
  chapters: ChapterStore;
  reviews: ConsultationReviews;
  consultationsState(input: any) { return this.reviews.state(input); }
  consultationsDecide(input: any) { return this.reviews.decide(input); }
  effectiveMessageIds?: (sessionId: string) => Set<string> | undefined;
  chaptersEnd!: (input: any) => Promise<any>;
  initializeStorySession?: (id: string) => Promise<UserMessage | undefined>;
  readSummarySource!: (id: string, offset?: number) => Promise<any>;
  saveSummary!: (agent: any, input: any) => Promise<any>;
  archiveState!: (sessionId: string) => Promise<any>;
  confirmSummary!: (input: any) => Promise<any>;
  cancelSummary!: (input: any) => Promise<any>;
  sessionEdit!: (input: any) => Promise<any>;
  constructor(private host: any, runtime: TarvenRuntime) {
    super(host, 'tarven');
    this.runtime = runtime;
    this.reviews = new ConsultationReviews(this);
    this.chapters = new ChapterStore(runtime.workspaceRoot);
    for (const game of runtime.world.listGames()) if (this.chapters.exists(game.gameId)) this.chapters.initialize(game.gameId);
  }
  resolve(sessionId: string) {
    for (const game of this.runtime.world.listGames()) {
      if (game.coCreation.coCreationSessionId === sessionId)
        return {
          gameId: game.gameId,
          phase: 'co_creation' as const,
        };
      if (this.chapters.exists(game.gameId)) {
        const chapter = this.chapters.list(game.gameId).find(c => c.sessionId === sessionId || c.summarySessionId === sessionId);
        if (chapter) return { gameId: game.gameId, chapterId: chapter.id, phase: 'playing' as const };
      }

    }
    throw new Error('会话尚未绑定篇章');
  }
  async bind(input: any) {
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
  async state(input: any) {
    const binding = input.dshSessionId
      ? this.resolve(input.dshSessionId)
      : undefined;
    const dashboard = this.runtime.getDashboardState(
      binding?.gameId || input.gameId,
    );
    const state = { ...dashboard, feedbackFailures: this.feedbackFailures.filter(f =>
      f.gameId === dashboard.game?.gameId && f.sessionId === input.dshSessionId) };
    if (!state.game || !this.chapters.exists(state.game.gameId)) return state;
    const chapters = this.chapters.list(state.game.gameId);
    const chapter = chapters.find(c => c.id === binding?.chapterId);
    const effective = chapter?.sessionId && this.effectiveMessageIds?.(chapter.sessionId);
    if (effective) state.checkpoints = state.checkpoints.filter(c => effective.has(c.assistantMessageId));
    return { ...state, subjects:new StoryStore(this.runtime.workspaceRoot).subjects(state.game.gameId), eventLogs:new StoryStore(this.runtime.workspaceRoot).events(state.game.gameId), sceneState: chapter ? this.runtime.world.scenes.position(state.game.gameId,chapter.id) : null, chapters, chapter, summary: chapter?.summarySessionId ? await this.archiveState?.(chapter.summarySessionId) : undefined, checkpoints: chapter ? state.checkpoints.filter(c => c.nativeTurn?.startsWith(chapter.sessionId + ':')) : state.checkpoints };
  }
  async gamesConfirmCoCreation(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    if (game.coCreation.confirmed) return { game };
    if (!game.coCreation.readyToStart || !game.coCreation.playerName?.trim())
      throw new Error('请先确认世界、角色设定、开篇，并为自己取一个名字');
    const dir = this.runtime.world.getWorldDir(
      game.gameId,
    );
    fs.writeFileSync(
      path.join(dir, 'WORLD.md'),
      `# ${game.title}\n${game.coCreation.worldSummary}\n`,
    );
    if (!this.chapters.list(game.gameId).length) this.chapters.create(game.gameId, { kind: 'mainline', opening: game.coCreation.openingSummary }, []);
    fs.mkdirSync(path.join(dir, 'characters'), { recursive: true });
    game.playerCharacter = { name: game.coCreation.playerName.trim(), description: game.coCreation.protagonistSummary || '', revision: 1 };
    game.phase = 'playing';
    game.coCreation.confirmed = true;
    this.runtime.world.saveGame(game);
    new StoryStore(this.runtime.workspaceRoot).upsert(game.gameId,{id:'protagonist',name:game.playerCharacter.name,kind:'individual',knownFacts:game.playerCharacter.description});
    return { game };
  }
  chaptersCreate(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    if (!game.coCreation.confirmed) throw new Error('请先完成共创');
    const previous=this.chapters.list(game.gameId).filter(c=>c.kind==='mainline').at(-1);
    const chapter=this.chapters.create(game.gameId, input, this.runtime.world.listEntityCards(game.gameId));
    const initial=chapter.kind==='episode' ? chapter.locationId! : previous ? this.runtime.world.scenes.position(game.gameId,previous.id).current : null;
    this.runtime.world.scenes.initialize(game.gameId,chapter.id,initial);
    return chapter;
  }
  chaptersConfirm(input: any) { return this.confirmSummary(input); }
  chaptersCancel(input: any) { return this.cancelSummary(input); }
  archivesEdit(input: any) {
    new StoryStore(this.runtime.workspaceRoot).edit(input.gameId,input.chapterId,input.revision,input.events,input.continuation); return this.chapters.get(input.gameId,input.chapterId);
  }
  gamesList() { return this.runtime.world.listGames().map(g => ({ gameId: g.gameId, title: g.title, createdAt: g.createdAt })); }
  workspaceGames() { return this.runtime.world.listGames().filter(g => g.workspaceId).map(g => ({ workspaceId: g.workspaceId, gameId: g.gameId })); }
  workspaceState(input: any) {
    const game = this.runtime.world.listGames().find(g => g.workspaceId === input.workspaceId);
    return game ? this.state({ gameId: game.gameId }) : null;
  }
  archivesList(input: any) { return this.chapters.archives(input.gameId, input.offset); }
  archivesRead(input: any) {
    const c = this.chapters.get(input.gameId, input.archiveId);
    if (c.status !== 'archived') throw new Error('只能读取已确认存档');
    return { title:c.title,events:new StoryStore(this.runtime.workspaceRoot).events(input.gameId,undefined,c.id),continuation:c.continuation };
  }
  archivesSource(input:any){const c=this.chapters.get(input.gameId,input.chapterId);if(c.status!=='archived')throw Error('章节未归档');return new StoryStore(this.runtime.workspaceRoot).source(input.gameId,c.id,c.sourceId!);}
  async design(input: any) {
    if(input.subjectId==='protagonist')throw Error('玩家资料请直接编辑');
    if(input.subjectId){const store=new StoryStore(this.runtime.workspaceRoot),subjects=store.subjects(input.gameId),subject=store.requireSubject(subjects,input.subjectId),id=subject.id;if(this.runtime.world.listEntityCards(input.gameId).some(c=>c.type==='character'&&c.id===id))throw Error('已有档案，无需重新设计');Object.assign(input,{subjectSnapshot:JSON.stringify(subject),subjectId:id,knownFacts:subject.knownFacts+'\n'+store.events(input.gameId,id).map((e:any)=>e.text).join('\n')});}

    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    const game = this.runtime.world.getGame(input.gameId);
    const files = this.runtime.world.readWorldFiles(
      game.gameId,
    );
    const existingNames = this.runtime.world
      .listEntityCards(game.gameId)
      .filter((card) => card.type === 'character')
      .map((card) => card.name);
    const out = await this.runtime.observers.designCharacter({
      ...input,

      worldContext: [
        files['WORLD.md']?.trim(),
        existingNames.length ? `已登场人物（避免重名）：${existingNames.join('、')}` : '',
        input.worldContext,
      ]
        .filter(Boolean)
        .join('\n'),
    });
    return { ...out, characterId: input.entityId || out.toolCallId, subjectId:input.subjectId,subjectSnapshot:input.subjectSnapshot,knownFacts:input.knownFacts };
  }

  sceneOwnershipContext(gameId:string) {
    return this.runtime.world.sceneOwnershipContext(gameId);
  }

  readSceneContext(parentSessionId:string,input:any) {
    const binding=this.resolve(parentSessionId);
    if(binding.phase!=='playing')throw Error('场景资料只供当前故事的场景顾问读取');
    const context=this.sceneOwnershipContext(binding.gameId);
    if(input.section==='world')return {world:context.world};
    if(input.section==='subject'){
      const subject=new StoryStore(this.runtime.workspaceRoot).requireSubject(context.subjects,input.subjectId);
      return {subject,character:context.characters.find(c=>c.id===subject.id)||null};
    }
    const start=Math.max(0,Math.floor(input.offset||0)),subjects=context.subjects;
    return {items:subjects.slice(start,start+20),next:start+20<subjects.length?start+20:null};
  }

  async consultScene(input: any) {
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    if(['owner','ownerId','newSubject'].some(k=>input[k]!==undefined))throw Error('场景归属由场景顾问决定，请只提供空间需求');
    const game=this.runtime.world.getGame(input.gameId);
    for(const k of ['name','spaceType']) if(typeof input[k]!=='string' || !input[k].trim()) throw Error('请填写空间名称和类型');
    if(input.parentSceneId!==null && typeof input.parentSceneId!=='string') throw Error('请明确父空间，顶层为 null');
    const sceneState=this.runtime.world.scenes.context(input.gameId,input.chapterId || 'standalone',input.parentSceneId);
    const request={...input,gameId:game.gameId,sceneState,ownershipContext:this.sceneOwnershipContext(game.gameId),expectedSceneRevision:sceneState.revision,deferPersistence:true};
    const output=await this.runtime.observers.consultScene(request);
    const prepared=this.runtime.world.prepareSceneConsultation(request,output);
    if(!input.deferPersistence)this.runtime.world.persistSceneConsultation(request,prepared);
    return {...prepared,parentSceneName:input.parentSceneId ? this.runtime.world.scenes.get(input.gameId,input.parentSceneId).name : null,expectedSceneRevision:sceneState.revision};
  }

  enterScene(input: any) {
    const c=this.chapters.get(input.gameId,input.chapterId);
    if(c.status!=='playing' || c.summarySessionId) throw Error('章节已暂停或结束');
    if(c.kind==='episode' && c.locationId!==input.sceneId) throw Error('单元剧只能在选定地点发生');
    return this.runtime.world.scenes.enter(input.gameId,c.id,input.sceneId,input.nativeCallId || crypto.randomUUID(),input.operationSeq);
  }

  playerCharacterUpdate(input: any) {
    const binding = this.resolve(input.dshSessionId);
    const game = this.runtime.world.getGame(binding.gameId);
    if (!game.coCreation.confirmed) throw new Error('请在共创对话中确认自己的角色');
    const current = this.runtime.world.getPlayerCharacter(game.gameId);
    if (input.revision !== current.revision) throw new Error('资料已更新，请刷新后编辑');
    if (typeof input.name !== 'string' || !input.name.trim() || typeof input.description !== 'string') throw new Error('请填写自己的名字');
    game.playerCharacter = { name: input.name.trim(), description: input.description, revision: current.revision + 1 };
    this.runtime.world.saveGame(game);
    new StoryStore(this.runtime.workspaceRoot).upsert(game.gameId,{id:'protagonist',name:game.playerCharacter.name,kind:'individual',knownFacts:game.playerCharacter.description});
    return game.playerCharacter;
  }

  private feedbackExecution(input: any) {
    const binding = this.resolve(input.dshSessionId);
    if (input.gameId && binding.gameId !== input.gameId) throw new Error('反馈会话不属于当前篇章');
    if (!this.host.agents.get(input.dshSessionId)) throw new Error('请先打开对应的篇章对话后重试');
    return { gameId: binding.gameId, execution: { parentSessionId: input.dshSessionId } };
  }

  async feedback(input: any) {
    if (input?.target?.type === 'character' && input.target.id === 'protagonist') throw new Error('玩家资料请直接编辑，不记录人物偏好');
    const context = this.feedbackExecution(input);
    const feedback = this.runtime.recordExplicitUiFeedback({
      ...context,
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
    return this.enqueueFeedback(feedback, input.dshSessionId);
  }
  async entitiesUpsert(input: any) {
    if (input.dshSessionId) Object.assign(input, this.resolve(input.dshSessionId));
    if (input.chapterId && this.chapters.get(input.gameId, input.chapterId).kind === 'episode') throw new Error('单元剧不能创建人物、地点或世界设定');
    const gameId = input?.gameId;
    if (!gameId) {
      throw new Error('请先开启篇章');
    }
    const game = this.runtime.world.getGame(gameId);
    const entityType =
      input?.entityType === 'location' ? 'location' : 'character';
    if(entityType==='location') {
      const id=crypto.randomUUID();
      this.runtime.world.scenes.create(gameId,{id,name:input.name,spaceType:input.spaceType,parentSceneId:input.parentSceneId ?? null,owner:input.owner,ownerId:id+'-owner',structure:input.structure,atmosphere:input.atmosphere},undefined,undefined,undefined,{id:id+'-owner',name:input.owner,kind:'unknown',knownFacts:''});
      return {ok:true,id};
    }
    const name = String(input?.name || '').trim();
    const summary = String(input?.summary || name).trim();
    const id = `${entityType}_${Date.now().toString(36)}`;
    const folder = 'characters';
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
    new StoryStore(this.runtime.workspaceRoot).upsert(gameId,{id,name,kind:'individual',knownFacts:summary});
    return { ok: true, id };
  }
  async preferenceCorrection(input: any) {
    const context = input?.scope === 'long_term' ? this.feedbackExecution(input) : { gameId: input?.gameId };
    const correction = {
      ...context,
      domain: (input?.domain || 'plot') as ObserverDomain,
      scope: input?.scope === 'long_term' ? 'long_term' as const : 'current_game' as const,
      action: input?.action || 'modify',
      directive: input?.directive || '',
    };
    if (correction.scope === 'long_term') {
      return this.enqueueFeedback(this.runtime.world.recordPreferenceCorrection(correction), input.dshSessionId);
    }
    return this.runtime.world.applyPreferenceCorrection(correction);
  }

  async gamesCoCreateStart(input: any) {
    const out = await this.runtime.startCoCreationSession({
      gameId: input?.gameId,
      inheritFromGameId: input?.inheritFromGameId,
      skipInitialLlmGreeting: Boolean(input?.skipInitialLlmGreeting),
    });
    this.chapters.initialize(out.game.gameId);
    if (!out.game.workspaceId) {
      const directory = path.join(this.runtime.workspaceRoot, 'games', out.game.gameId);
      const workspace = await this.host.workspaceRegistry.create(directory, out.game.title);
      out.game.workspaceId = workspace.id;
      this.runtime.world.saveGame(out.game);
    }
    const dshSessionId =
      typeof input?.dshSessionId === 'string' && input.dshSessionId.trim()
        ? input.dshSessionId.trim()
        : undefined;
    if (dshSessionId && out.game?.gameId) {
      await this.bind({ dshSessionId, gameId: out.game.gameId });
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
      playerName: input?.playerName,
      protagonistSummary: input?.protagonistSummary,
      openingSummary: input?.openingSummary,
      toneNotes: input?.toneNotes,
    });
    return out;
  }
}
