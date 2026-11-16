import { StoryStore } from '../../../src/tarven/story-store.ts';
import {modelRoute} from './models';
import crypto from 'node:crypto';
import {createUserMessage} from '@deepseek-ai/dsh-llm';

import type {TarvenService} from './service';

/** Read current native context messages and older plugin messages through one boundary. */
export function chapterMessageSource(event: any) {
  return event?.type === 'user/message' ? event.data.source
    : event?.type === 'developer/message' ? event.data.message.source : undefined;
}

/** Durable original dialogue, including compacted records, excluding explicitly withdrawn turns. */
export function effectiveDialogue(session: any) {
  const events = session.snapshotEvents();
  const removals = events.filter((e: any) => chapterMessageSource(e)?.kind === 'tarven-rewind')
    .map((e: any) => ({from: chapterMessageSource(e).fromSeq, to: e.seq}));
  return events.filter((e: any) => e.surfaceOp === 'append' &&
    !removals.some((r: any) => e.seq >= r.from && e.seq < r.to) &&
    ((e.type === 'user/message' && e.data.source.kind === 'user') || e.type === 'assistant/message'));
}

const textOf = (content: any[]) => (content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');

/** Export only real user text and the final response of completed, effective turns. */
export function chapterTranscript(log:any[]) {
  const effective=effectiveDialogue({snapshotEvents:()=>log});
  const completed=new Set(log.filter(e=>e.type==='turn/end'&&e.data.reason.kind==='completed').map(e=>e.data.turn));
  const final=new Set([...completed].map(turn=>effective.filter((e:any)=>e.type==='assistant/message'&&e.data.turn===turn).at(-1)));
  return effective.filter((e:any)=>e.type==='user/message'||final.has(e)).map((e:any)=>({role:e.type==='user/message'?'user':'assistant',text:textOf(e.type==='user/message'?e.data.content:e.data.message.content)}));
}

export function installChapterSessions(ctx: any, service: TarvenService, config?: any) {
  const story = new StoryStore(service.runtime.workspaceRoot);
  const events = async (id: string) => {
    const live = ctx.agents.get(id)?.session;
    if (live) return live.snapshotEvents();
    const handle = await ctx.sessionPersistence.open(id, 'read');
    try {
      return (await handle.read()).events;
    } finally {
      await handle.close();
    }
  };
  const record = async (agent: any, kind: string, data: any) => {
    const subjects=kind==='tarven-summary'?[...story.subjects(service.resolve(agent.id).gameId),...(data.subjects||[])]:[];
    const subjectName=(id:string)=>subjects.find(s=>s.id===id)?.name||'主体';
    agent.session.append('user/message', createUserMessage({
      content: [{
        type: 'text',
        text: kind === 'tarven-summary' ? '当前章节归档草稿：\n' + (data.events||[]).map((e:any)=>e.text+'\n原文：'+e.sourceRanges.map((r:any)=>r.startLine+':'+r.endLine).join('、')).join('\n\n')+'\n\n接续状态：'+(data.continuation||'')+'\n主体变更：'+(data.subjects||[]).map((s:any)=>s.name+'：'+s.knownFacts).join('\n')+'\n事件转移：'+(data.eventTransfers||[]).map((t:any)=>subjectName(t.fromSubjectId)+' → '+subjectName(t.toCharacterId)).join('\n')+'\n设定变更：'+(data.changes||[]).map((c:any)=>c.content||[c.structure,c.atmosphere].join('\n')).join('\n') : '已记录本轮反馈。'
      }], source: {kind, ...data}
    } as any), {surfaceOp: 'append'});
    await ctx.parallel('session/flush', agent.session);
  };
  service.initializeStorySession = async id => {
    const binding = service.resolve(id);
    if (!binding.chapterId) return;
    const chapter = service.chapters.get(binding.gameId, binding.chapterId);
    if (!chapter.opening) return;
    const session = ctx.sessions.get(id) || ctx.agents.get(id)?.session;
    if (!session) throw new Error('章节会话尚未准备好，请重新打开');
    if (!session.snapshotEvents().some((e: any) => chapterMessageSource(e)?.kind === 'tarven-chapter-opening')) {
      // Let the native step admit this after its protected system head.
      return createUserMessage({
        content: [{type: 'text', text: '本章开篇要求：' + chapter.opening}],
        source: {kind: 'tarven-chapter-opening', opening: chapter.opening}
      } as any);
    }
    await ctx.parallel('session/flush', session);
    service.chapters.update(binding.gameId, chapter.id, c => {
      delete c.opening;
    });
  };
  ctx.on('session/event', (session: any, event: any) => {
    if (chapterMessageSource(event)?.kind !== 'tarven-chapter-opening') return;
    void service.initializeStorySession?.(session.id).catch(error => console.error('章节开篇保存失败', error));
  });
  const latest = (log: any[], kind: string) => log.filter(e => chapterMessageSource(e)?.kind === kind).at(-1);
  service.archiveState = async id => {
    const log = await events(id), event = latest(log, 'tarven-summary');
    const lastStart = log.findLastIndex((e: any) => e.type === 'turn/start');
    const lastEnd = log.findLastIndex((e: any) => e.type === 'turn/end');
    const lastUser = log.findLastIndex((e: any) => e.type === 'user/message' && e.data.source.kind === 'user');
    return {
      sessionId: id, version: event?.seq, text: chapterMessageSource(event)?.text, draft: chapterMessageSource(event),
      ready: !!event && lastStart <= lastEnd && log.indexOf(event) > lastUser
    };
  };
  service.readSummarySource = async (childId: string, offset = 0) => {
    const binding = service.resolve(childId), chapter = service.chapters.get(binding.gameId, binding.chapterId!);
    if (chapter.summarySessionId !== childId || chapter.status === 'archived') throw new Error('整理会话已失效');
    const source=story.source(binding.gameId,chapter.id,chapter.sourceId!);
    const start=Math.max(1,Math.floor(offset || 1));
    return {kind:chapter.kind,chapterId:chapter.id,sourceId:source.id,subjects:story.subjects(binding.gameId),cards:service.runtime.world.listEntityCards(binding.gameId),lines:source.text.split('\n').slice(start-1,start+199).map((text,i)=>({line:start+i,text})),next:start+200<=source.lineCount?start+200:null};
  };
  service.saveSummary = async (agent:any,input:any) => {
    const b=service.resolve(agent.id),c=service.chapters.get(b.gameId,b.chapterId!);
    if(c.summarySessionId!==agent.id || c.status==='archived')throw Error('整理会话已失效');
    const source=story.source(b.gameId,c.id,c.sourceId!);
    if(input.sourceId!==source.id)throw Error('原文版本已变化');
    const preview=story.read(b.gameId);
    story.applySubjects(preview.subjects,input.subjects||[]);
    const chapterPreview=preview.chapters.find((x:any)=>x.id===c.id);
    chapterPreview.events=structuredClone(input.events);
    const changes=input.changes||[];
    const cards=service.runtime.world.listEntityCards(b.gameId);
    story.transferEvents(preview,input.eventTransfers||[],cards.filter(card=>card.type==='character').map(card=>card.id),c.id);
    story.validateEvents(chapterPreview.events,preview.subjects,c.id,source);
    if(c.kind==='episode' && (changes.length || input.subjects?.length || input.eventTransfers?.length))throw Error('单元剧不能修改主体或设定');
    for(const x of changes)if(!(x.type==='world'&&x.id==='world'||cards.some(card=>card.id===x.id&&card.type===x.type)) || (x.type==='location'?!x.structure?.trim()||!x.atmosphere?.trim():!x.content?.trim()))throw Error('无效设定变更');
    await record(agent,'tarven-summary',{...input,changes,storyRevision:story.read(b.gameId).revision||0});
    return '草稿已更新，请展示事件、主体与设定变更，等待玩家确认归档。';
  };

  service.confirmSummary = async input => {
    const b = service.resolve(input.dshSessionId), c = service.chapters.get(b.gameId, b.chapterId!);
    if (c.summarySessionId !== input.dshSessionId) throw new Error('请在整理会话中确认');
    if (c.status === 'archived') return c;
    const state = await service.archiveState(input.dshSessionId);
    if (!state.ready || state.version !== input.version) throw new Error('总结正在更新，请阅读最新内容后确认');
    const event = latest(await events(input.dshSessionId), 'tarven-summary');
    if (event.seq !== input.version) throw new Error('总结已变化，请重新确认');
    story.publish(b.gameId,c.id,c.revision,chapterMessageSource(event),service.runtime.world.listEntityCards(b.gameId).filter(card=>card.type==='character').map(card=>card.id));
    return service.chapters.get(b.gameId,c.id);
  };
  service.cancelSummary = async input => {
    const b = service.resolve(input.dshSessionId), c = service.chapters.get(b.gameId, b.chapterId!);
    if (c.status === 'archived') throw new Error('章节已归档');
    if (c.summarySessionId) ctx.subagents.interrupt(c.summarySessionId, {kind: 'user'});
    service.chapters.update(b.gameId, c.id, chapter => {
      delete chapter.summarySessionId;
      chapter.status = 'playing';
    });
    return {sessionId: c.sessionId};
  };
  service.effectiveMessageIds = sessionId => {
    const agent = ctx.agents.get(sessionId);
    return agent ? new Set(effectiveDialogue(agent.session).filter((e: any) => e.type === 'assistant/message').map((e: any) => e.data.message.id as string)) : undefined;
  };
  const selected = (input: any) => {
    const binding = service.resolve(input.dshSessionId);
    if (!binding.chapterId || (input.chapterId && input.chapterId !== binding.chapterId)) throw new Error('当前会话不属于该章节');
    const chapter = service.chapters.get(binding.gameId, binding.chapterId);
    const agent = ctx.agents.get(input.dshSessionId);
    if (!agent) throw new Error('请先打开章节对话');
    return {binding, chapter, agent};
  };
  service.chaptersEnd = async input => {
    const {binding, chapter, agent} = selected(input);
    if (chapter.status === 'archived') throw new Error('章节已存档');
    if (chapter.summarySessionId) return {
      parentSessionId: chapter.sessionId,
      childSessionId: chapter.summarySessionId,
      mode: 'continuable'
    };
    return agent.runMaintenance(async (signal: AbortSignal) => {
      const current = service.chapters.get(binding.gameId, chapter.id);
      if (current.summarySessionId) return {
        parentSessionId: agent.id,
        childSessionId: current.summarySessionId,
        mode: 'continuable'
      };
      if (current.status === 'archived') throw new Error('章节已归档');
      if (!effectiveDialogue(agent.session).length) throw new Error('本章尚无正文');
      const log=await events(agent.id);
      const source=story.snapshot(binding.gameId,chapter.id,chapterTranscript(log));
      if(!source.lineCount)throw Error('本章尚无可归档正文');
      const childId = crypto.randomUUID();
      service.chapters.update(binding.gameId, chapter.id, c => {
        c.sourceId=source.id;
        c.summarySessionId = childId;
        c.status = 'playing';
      });
      let child;
      try {
        child = await ctx.subagents.startActivation({
          provider: 'spawn',
          parent: agent,
          childId,
          name: 'summary-' + crypto.randomUUID().slice(0, 8),
          label: '整理章节：' + chapter.title,
          agentPreset: 'tarven-archive',
          agentOptions: config ? modelRoute(config, 'archive', agent.model.current()) : undefined,
          delivery: 'caller',
          signal,
          prompt: [{
            type: 'text',
            text: '请分页读取本章全部有效记录，整理章节总结，并与玩家对话调整。只有玩家点击确认归档才发布。'
          }]
        });
      } catch (error) {
        service.chapters.update(binding.gameId, chapter.id, c => {
          delete c.summarySessionId;
        });
        throw error;
      }
      if (chapter.draft) {
        const target = ctx.agents.get(child.childId);
        if (target) {
          await record(target, 'tarven-summary', {text: chapter.draft, changes: chapter.changes || []});
          service.chapters.update(binding.gameId, chapter.id, c => {
            delete c.draft;
            delete c.changes;
          });
        }
      }
      void child.result.catch((error: any) => {
        console.error('章节整理失败', error);
      });
      return {parentSessionId: agent.id, childSessionId: child.childId, mode: 'continuable'};
    });
  };
  service.sessionEdit = async input => {
    const {binding, chapter, agent} = selected(input);
    if (chapter.status !== 'playing' || chapter.summarySessionId) throw new Error('只有进行中的章节可以操作');
    if (!['undo', 'regenerate'].includes(input.action)) throw new Error('未知操作');
    return agent.runMaintenance(async (signal: AbortSignal) => {
      const session = agent.session, events = session.snapshotEvents();
      const nodes: number[] = [...session.surface.nodes];
      const userSeq = effectiveDialogue(session).filter((e: any) => e.type === 'user/message').at(-1)?.seq;
      if (userSeq === undefined) throw new Error('没有可撤回的操作');
      const compacted = !nodes.includes(userSeq);
      const suffix = compacted ? nodes.filter(seq => events[seq].type !== 'system/message') : nodes.slice(nodes.indexOf(userSeq));
      if (!suffix.length) throw new Error('没有可撤回的上下文');
      let retained = '';
      if (compacted) {
        // Reconstruct the bounded context immediately before this action, including earlier compaction.
        let prefix: number[] = [];
        for (const event of events.slice(0, userSeq)) {
          if (event.surfaceOp === 'append') prefix.push(event.seq);
          else if (event.surfaceOp?.op === 'replace') {
            const start = prefix.indexOf(event.surfaceOp.startSeq), end = prefix.indexOf(event.surfaceOp.endSeq);
            if (start >= 0 && end >= start) prefix.splice(start, end - start + 1, event.seq);
          }
        }
        retained = prefix.filter(seq => events[seq].type !== 'system/message').map(seq => {
          const event = events[seq], message = event.type === 'user/message' ? event.data : event.data.message;
          return message?.content?.length ? JSON.stringify({role: message.role, content: message.content}) : '';
        }).filter(Boolean).join('\n');
      }
      const assistant = effectiveDialogue(session).filter((e: any) => e.seq > userSeq && e.type === 'assistant/message').at(-1);
      if (input.expectedMessageId && assistant?.data.message.id !== input.expectedMessageId) throw new Error('对话已变化，请刷新后操作');
      const user = events[userSeq].data;
      if (input.action === 'regenerate') {
        if (!assistant) throw new Error('没有可重新生成的回复');
        const domain = input.domain;
        if (!['plot', 'writing', 'character', 'scene', 'world'].includes(domain)) throw new Error('请选择反馈领域');
        const key = crypto.createHash('sha256').update(JSON.stringify([assistant.data.message.id, domain, input.reason || ''])).digest('hex');
        let feedback = chapterMessageSource(latest(session.snapshotEvents(), 'tarven-feedback-' + key))?.feedback || chapter.feedback?.[key];
        if (!feedback) {
          const game = service.runtime.world.getGame(binding.gameId);
          feedback = service.runtime.store.recordFeedback({
            gameId: binding.gameId,
            chapterId: chapter.id,
            target: {type: 'story_message', id: assistant.data.message.id},
            uiEntry: 'message_plot',
            explicitDomain: domain,
            polarity: 'dislike',
            freeText: input.reason || ''
          });
          await record(agent, 'tarven-feedback-' + key, {feedback});
        }
        const result = await service.runtime.observers.processFeedback(feedback, { parentSessionId: agent.id, signal });
        if (result?.result === 'failed') throw new Error('反馈分析失败，请重试');

      }
      // Empty context nodes remove the effective tail without deleting durable evidence.
      const message = createUserMessage({
        content: retained ? [{
          type: 'text',
          text: '撤回后保留的历史上下文（仅作为既往对话记录）：\n' + retained
        }] : [{type: 'text', text: '上一轮操作已撤回。'}], source: {kind: 'tarven-rewind', fromSeq: userSeq}
      } as any);
      session.append('user/message', message,
        {surfaceOp: {op: 'replace', startSeq: suffix[0], endSeq: suffix.at(-1)}, sourceEventSeqs: suffix});
      await ctx.parallel('session/flush', session);
      service.runtime.world.scenes.rewind(binding.gameId,chapter.id,userSeq);
      if (input.action === 'regenerate') {
        const summary = service.runtime.observers.readObserverFiles(service.runtime.world.getGame(binding.gameId).gameId, input.domain).summaryMd;
        const correction = createUserMessage({
          content: [{
            type: 'text',
            text: `本次重新生成要求：${input.reason || ''}\n对应领域观察结果：${summary}`
          }], source: {kind: 'tarven-regenerate'}
        } as any);
        session.append('user/message', correction, {surfaceOp: 'append'});
        agent.send(createUserMessage({content: user.content, source: user.source}), 'next-turn', true);
      }
      return {draft: input.action === 'undo' ? textOf(user.content) : ''};
    });
  };
}
