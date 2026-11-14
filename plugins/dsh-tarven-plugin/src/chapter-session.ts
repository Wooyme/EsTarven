import crypto from 'node:crypto';
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { createManagedTaskRunner } from './managed-task';
import type { TarvenService } from './service';
/** Durable original dialogue, including compacted records, excluding explicitly withdrawn turns. */
export function effectiveDialogue(session: any) {
  const events = session.snapshotEvents();
  const removals = events.filter((e: any) => e.type === 'developer/message' && e.data.message.source.kind === 'tarven-rewind')
    .map((e: any) => ({ from: e.data.message.source.fromSeq, to: e.seq }));
  return events.filter((e: any) => e.surfaceOp === 'append' &&
    !removals.some((r: any) => e.seq >= r.from && e.seq < r.to) &&
    ((e.type === 'user/message' && e.data.source.kind === 'user') || e.type === 'assistant/message'));
}
const textOf = (content: any[]) => (content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
export function installChapterSessions(ctx: any, service: TarvenService) {
  const run = createManagedTaskRunner(ctx);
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
    return { binding, chapter, agent };
  };
  service.chaptersDraft = async input => {
    const { binding, chapter, agent } = selected(input);
    if (chapter.status === 'archived') throw new Error('章节已存档');
    if (chapter.status === 'review') return chapter;
    return agent.runMaintenance(async (signal: AbortSignal) => {
      const lines = effectiveDialogue(agent.session).map((event: any) => event.type === 'user/message'
        ? '玩家：' + textOf(event.data.content) : '叙事：' + textOf(event.data.message.content));
      if (!lines.length) throw new Error('本章尚无正文');
      let summary = '';
      let changes: any[] = [];
      const knownCards = service.runtime.world.listEntityCards(binding.gameId);
      const transcript = lines.join('\n\n');
      for (let start = 0; start < transcript.length; start += 24000) {
        const result = await run({ input: { parentSessionId: agent.id, signal }, namePrefix: 'archive', taskName: '整理章节', label: '整理章节：' + chapter.title,
          preset: 'tarven-archive', prompt: `类型：${chapter.kind === 'episode' ? '单元剧，只保存总结' : '主线，详细纪要'}\n已有整理：${summary}\n已有变更：${JSON.stringify(changes)}\n参考档案：${JSON.stringify(knownCards)}\nchanges 仅列出需要变更的已有档案（id,type,完整content），世界规则用 id=world,type=world。单元剧 changes 必须为空。不修改与故事事件无关的设定。\n继续整理以下记录，与已有整理合并，不遗漏已确认事实：\n${transcript.slice(start, start + 24000)}`,
          schema: { type: 'object', properties: { text: { type: 'string' }, changes: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string', enum: ['world','character','location'] }, content: { type: 'string' } }, required: ['id','type','content'], additionalProperties: false } } }, required: ['text','changes'], additionalProperties: false } }) as { text: string; changes: any[] };
        if (!result.text?.trim()) throw new Error('整理结果为空');
        summary = result.text;
        changes = chapter.kind === 'episode' ? [] : result.changes;
        if (!Array.isArray(changes)) throw new Error('设定变更格式无效');
      }
      return service.chapters.update(binding.gameId, chapter.id, c => { c.status = 'review'; c.draft = summary; c.changes = changes; });
    });
  };
  service.sessionEdit = async input => {
    const { binding, chapter, agent } = selected(input);
    if (chapter.status !== 'playing') throw new Error('只有进行中的章节可以操作');
    if (!['undo', 'regenerate'].includes(input.action)) throw new Error('未知操作');
    return agent.runMaintenance(async () => {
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
          return message?.content?.length ? JSON.stringify({ role: message.role, content: message.content }) : '';
        }).filter(Boolean).join('\n');
      }
      const assistant = effectiveDialogue(session).filter((e: any) => e.seq > userSeq && e.type === 'assistant/message').at(-1);
      if (input.expectedMessageId && assistant?.data.message.id !== input.expectedMessageId) throw new Error('对话已变化，请刷新后操作');
      const user = events[userSeq].data;
      if (input.action === 'regenerate') {
        if (!assistant) throw new Error('没有可重新生成的回复');
        const domain = input.domain;
        if (!['plot','writing','character','scene','world'].includes(domain)) throw new Error('请选择反馈领域');
        const key = crypto.createHash('sha256').update(JSON.stringify([assistant.data.message.id, domain, input.reason || ''])).digest('hex');
        let feedback = service.chapters.get(binding.gameId, chapter.id).feedback?.[key];
        if (!feedback) {
          const game = service.runtime.world.getGame(binding.gameId);
          feedback = service.runtime.store.recordFeedback({ playerId: game.playerId, gameId: game.gameId, branchId: 'main', chapterId: chapter.id,
            target: { type: 'story_message', id: assistant.data.message.id }, uiEntry: 'message_plot', explicitDomain: domain,
            polarity: 'dislike', freeText: input.reason || '' });
          service.chapters.update(binding.gameId, chapter.id, c => { c.feedback = { ...c.feedback, [key]: feedback }; });
        }
        const result = await service.runtime.observers.processFeedback(feedback);
        if (result?.result === 'failed') throw new Error('反馈分析失败，请重试');

      }
      // Empty developer nodes remove the effective tail without deleting durable evidence.
      const message = createDeveloperMessage({ content: retained ? [{ type: 'text', text: '撤回后保留的历史上下文（仅作为既往对话记录）：\n' + retained }] : [], source: { kind: 'tarven-rewind', fromSeq: userSeq } } as any);
      session.append('developer/message', { turn: events[userSeq].data.turn || 0, step: 0, message },
        { surfaceOp: { op: 'replace', startSeq: suffix[0], endSeq: suffix.at(-1) }, sourceEventSeqs: suffix });
      await ctx.parallel('session/flush', session);
      if (input.action === 'regenerate') {
        const summary = service.runtime.observers.readObserverFiles(service.runtime.world.getGame(binding.gameId).playerId, input.domain).summaryMd;
        const correction = createDeveloperMessage({ content: [{ type: 'text', text: `本次重新生成要求：${input.reason || ''}\n对应领域观察结果：${summary}` }], source: { kind: 'tarven-regenerate' } } as any);
        session.append('developer/message', { turn: 0, step: 0, message: correction }, { surfaceOp: 'append' });
        agent.send(createUserMessage({ content: user.content, source: user.source }), 'next-turn', true);
      }
      return { draft: input.action === 'undo' ? textOf(user.content) : '' };
    });
  };
}
