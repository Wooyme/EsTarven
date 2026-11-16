import { CHARACTER_DESIGN_TRIGGER } from '../../../src/tarven/prompts.ts';
import { StoryStore } from '../../../src/tarven/story-store.ts';
import { createFeedbackAnalysisRunner } from './observer';
import { Config, installAgentModels, createDshCompletion } from './models';
export { Config };
import { PromptDrivenLlmDriver } from '../../../src/tarven/llm-driver.ts';
import { installChapterSessions, chapterMessageSource } from './chapter-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { TarvenRuntime } from '../../../src/tarven/runtime.ts';
import { createCharacterDesignRunner } from './character-design';
import { createConsultationRunners, SCENE_INPUT_SCHEMA } from './consultation';
import { TarvenService } from './service';
import remote from './remote';
export const name = 'dsh-tarven-plugin';
export const inject = [
  'tools',
  'systemPrompt',
  'agents',
  'workspaceRegistry',
  'typert',
  'subagents',
  'sessionPersistence',
  'sessions',
  'llm',
  'agentDefaultModel',
];
export async function apply(ctx: any, config: any) {
  await ctx.workspaceRegistry.initializeDefault(
    async () => config.workspaceDirectory,
  );
  const runtime = new TarvenRuntime(config.workspaceDirectory, {
    llmDriver: new PromptDrivenLlmDriver(createDshCompletion(ctx, config)),
    characterDesignRunner: createCharacterDesignRunner(ctx, config.personaCapsDirectory, 180000, config),
    consultationRunners: createConsultationRunners(ctx, 180000, config),
    feedbackAnalysisRunner: createFeedbackAnalysisRunner(ctx, config),
  });
  await runtime.ensureDefaultDemoGameSeeded();
  const service = new TarvenService(ctx, runtime);
  ctx.on('dispose', () => service.dispose());
  installChapterSessions(ctx, service, config);
  installAgentModels(ctx, service, config);
  ctx.typert.register({
    package: 'dsh-tarven-plugin',
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: remote.descriptors,
  });
  const bundle = (agent: any) => {
    const b = service.resolve(agent.session.id);
    const result = runtime.getDshPromptBundle(b.gameId, b.phase);
    if (b.chapterId) {
      const c = service.chapters.get(b.gameId, b.chapterId);
      if (c.status !== 'playing' || c.summarySessionId) throw new Error('本章正在确认存档或已经结束');
      const cards = runtime.world.listEntityCards(b.gameId).filter(card => c.kind !== 'episode' || c.characterIds.includes(card.id) || c.locationId === card.id);
      result.runtimeContextText = [Object.values(runtime.world.readWorldFiles(b.gameId)).join('\n\n'),
        '当前空间状态：'+JSON.stringify(runtime.world.scenes.context(b.gameId,c.id,null)),
        `当前章节：${c.title}\n开篇要求：${chapterMessageSource(agent.session.snapshotEvents().find((e: any) => chapterMessageSource(e)?.kind === 'tarven-chapter-opening'))?.opening || c.opening || ''}`,
        c.kind === 'episode' ? '本章是单元剧，只允许以下人物登场，只在所选地点发生。不得新增人物或地点。' : '',
        c.kind === 'episode' ? cards.map(card => card.content).join('\n\n') : '设定目录（使用 read_entity 读取全文）：' + JSON.stringify(cards.map(card => ({ id: card.id, type: card.type, name: card.name, ... (card.type==='location' ? {parentSceneId:(card as any).parentSceneId,owner:(card as any).owner} : {}) }))),
        '上一章接续状态：'+(service.chapters.list(b.gameId).filter(ch=>ch.status==='archived'&&ch.kind===c.kind).at(-1)?.continuation||''),
        '主体目录：'+JSON.stringify(new StoryStore(runtime.workspaceRoot).subjects(b.gameId)),
        '已确认章节目录（分页读取工具可查看全部）：' + JSON.stringify(service.archivesList(b)),
        runtime.promptContext.buildTrailingContext(b.gameId).renderedText].join('\n\n');
    }
    return result;
  };
  ctx.on('agent/created', ({ agent }: any) => {
    if (agent.session.header.origin === 'subagent') return;
    const scope = agent.ctx;
    // DSH resolves tools before agent/pre-step. Keep the host-tool mask stable;
    // registration conditions below select the bound phase during resolution.
    scope.tools.restrict({
      allow: ['save_co_creation_draft', 'complete_co_creation',
        'design_character', 'consult_scene', 'enter_scene',
        'list_chapter_archives', 'read_chapter_archive',
        'read_entity', 'read_subject', 'read_event_logs', 'read_chapter_source'],
    });
    scope.on('agent/pre-step', async (_payload: any, next: any) => {
      const binding = service.resolve(agent.session.id);
      if (binding.chapterId) {
        const c = service.chapters.get(binding.gameId, binding.chapterId);
        if (c.status !== 'playing' || c.summarySessionId) return { kind: 'reject' };
      }
      const decision = await next();
      if (decision.kind !== 'enter' || !binding.chapterId) return decision;
      const opening = await service.initializeStorySession?.(agent.session.id);
      return opening ? { ...decision, messages: [opening, ...decision.messages] } : decision;
    });
    scope.systemPrompt.suppressRuntimeContext();
    scope.systemPrompt.section({
      name: 'tarven-persona',
      order: 0,
      complete: true,
      interpolate: false,
      text: () => bundle(agent).systemSectionText,
    });
    scope.systemPrompt.context({
      name: 'tarven-context',
      order: 250,
      required: true,
      interpolate: false,
      text: () => bundle(agent).runtimeContextText,
    });
  });
  const register = (
    toolName: string,
    description: string,
    parameters: any,
    phase: string,
    run: any,
  ) =>
    ctx.tools.register(
      defineTool({
        name: toolName,
        description,
        parameters,
        output: {
          schema: { type: 'string' },
          render: (_a: any, value: any) => [{ type: 'text', text: value }],
        },
        async execute(args: any, exec: any) {
          const binding = service.resolve(exec.agent.session.id);
          if (binding.chapterId && service.chapters.get(binding.gameId, binding.chapterId).status !== 'playing') throw new Error('本章已暂停或结束');
          if (binding.phase !== phase) throw new Error('工具不适用于当前会话');
          return JSON.stringify(
            await (toolName === 'design_character' || toolName === 'consult_scene'
              ? service.reviews.run(toolName, { ...args, ...binding, signal: exec.signal, parentSessionId: exec.agent.session.id, nativeCallId: exec.callId, operationSeq: exec.agent.session.snapshotEvents().filter((e:any)=>e.type==='user/message' && e.data.source?.kind==='user').at(-1)?.seq }, run)
              : run({ ...args, ...binding, signal: exec.signal, parentSessionId: exec.agent.session.id, nativeCallId:exec.callId, operationSeq:exec.agent.session.snapshotEvents().filter((e:any)=>e.type==='user/message' && e.data.source?.kind==='user').at(-1)?.seq })),
          );
        },
      }),
      {
        when: ({ agent }: any) => {
          if (agent.session.header.origin === 'subagent') return false;
          // The WebUI may create the Agent before binding it to a game/chapter.
          // Read the binding at step admission rather than at Agent creation.
          try { return service.resolve(agent.session.id).phase === phase; }
          catch { return false; }
        },
      },
    );
  const str = (description: string, required = false) => ({
    type: 'string',
    description,
    ...(required ? { required: true } : {}),
  });
  register(
    'save_co_creation_draft',
    '记录玩家已确认的开篇设定',
    {
      title: str('标题'),
      worldSummary: str('世界'),
      playerName: str('玩家亲自确认的姓名；未确认不得代取'),
      protagonistSummary: str('玩家自己的角色设定'),
      openingSummary: str('开场'),
      toneNotes: str('文风'),
    },
    'co_creation',
    (a: any) => service.gamesCoCreateDraft(a),
  );
  register(
    'complete_co_creation',
    '归档已确认设定，后续在独立 Story 会话开启第一幕',
    {},
    'co_creation',
    (a: any) => service.gamesConfirmCoCreation(a),
  );
  register(
    'design_character',
    CHARACTER_DESIGN_TRIGGER + ' 等待玩家接受后保存，拒绝后不得自动重新调用',
    {
      worldContext: str('当前剧情情境', true),
      roleInStory: str('人物定位', true),
      subjectId: str('已有简单主体的 ID；未登记的人物可省略'),
      constraints: str('已确认姓名、已有描写与其他事实约束'),
    },
    'playing',
    (a: any) => service.design(a),
  );
  register(
    'consult_scene',
    '提交空间需求，由场景顾问决定归属并返回场景构思；等待玩家接受后保存，拒绝后不得自动重新调用',
    SCENE_INPUT_SCHEMA,
    'playing',
    (a: any) => service.consultScene(a),
  );
  register('enter_scene','进入已有空间，复用档案，不重新构思',{sceneId:str('空间 ID',true)},'playing',(a:any)=>service.enterScene(a));
  register('read_entity', '读取本世界人物或地点档案', { entityId: str('档案编号', true) }, 'playing', (a: any) => {
    const chapter = service.chapters.get(a.gameId, a.chapterId);
    if (chapter.kind === 'episode' && !chapter.characterIds.includes(a.entityId) && chapter.locationId !== a.entityId) throw new Error('不在本章参与范围');
    const card = runtime.world.listEntityCards(a.gameId).find(c => c.id === a.entityId);
    if (!card) throw new Error('档案不存在');
    return card;
  });
  register('read_subject','读取主体详情',{subjectId:str('主体 ID',true)},'playing',(a:any)=>{const store=new StoryStore(runtime.workspaceRoot),subjects=store.subjects(a.gameId);return store.requireSubject(subjects,a.subjectId);});
  register('read_event_logs','分页读取主体或章节事迹',{subjectId:str('主体 ID'),archiveId:str('章节 ID'),offset:{type:'number'}},'playing',(a:any)=>{const all=new StoryStore(runtime.workspaceRoot).events(a.gameId,a.subjectId,a.archiveId),start=Math.max(0,Math.floor(a.offset||0));return {items:all.slice(start,start+20),next:start+20<all.length?start+20:null};});
  register('read_chapter_source','按行读取已归档原文',{archiveId:str('章节 ID',true),startLine:{type:'number'}},'playing',(a:any)=>{const source=service.archivesSource({...a,chapterId:a.archiveId}),start=Math.max(1,Math.floor(a.startLine||1));return {lines:source.text.split('\n').slice(start-1,start+199).map((text,i)=>({line:start+i,text})),next:start+200<=source.lineCount?start+200:null};});
  register('list_chapter_archives', '分页查看已确认章节目录', { offset: { type: 'number' } }, 'playing', (a: any) => service.archivesList(a));
  register('read_chapter_archive', '读取已确认章节存档', { archiveId: str('存档编号', true) }, 'playing', (a: any) => service.archivesRead(a));
  ctx.on('session/event', (session: any, event: any) => {
    if (
      event.type !== 'turn/end' ||
      event.data.reason.kind !== 'completed' ||
      session.header.origin === 'subagent'
    )
      return;
    let binding;
    try {
      binding = service.resolve(session.id);
    } catch {
      return;
    }
    if (binding.phase !== 'playing') return;
    const events = session.snapshotEvents();
    const start = events.findLastIndex(
      (e: any) => e.type === 'turn/start' && e.data.turn === event.data.turn,
    );
    const turn = events.slice(start);
    const assistant = turn
      .filter((e: any) => e.type === 'assistant/message')
      .at(-1);
    const text = (content: any[]) =>
      (content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
    const assistantText = text(assistant?.data.message.content);
    if (!assistantText) return;
    runtime.recordNativeStoryTurn({
      ...binding,
      nativeTurn: `${session.id}:${event.data.turn}`,
      sessionSeq: event.seq,
      assistantMessageId: assistant.data.message.id,
      toolCallIds: turn
        .filter((e: any) => e.type === 'tool/call')
        .map((e: any) => e.data.callId),
      playerInput: turn
        .filter(
          (e: any) =>
            e.type === 'user/message' && e.data.source.kind === 'user',
        )
        .map((e: any) => text(e.data.content))
        .join('\n'),
      assistantText,
    });
  });
}
