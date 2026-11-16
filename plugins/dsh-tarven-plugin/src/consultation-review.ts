import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { TarvenService } from './service';

type Action = 'accept' | 'retry' | 'reject';
interface Review {
  id: string; sessionId: string; callId: string; tool: string; gameId: string;
  version: number; status: string; output?: any; error?: string;
  request?: any; history: any[]; preference?: string; action?: Action; exposureId?: string;
  feedbackQueue?: any[];
}
/** Durable proposals; live waiters are deliberately never restored after a host restart. */
export class ConsultationReviews {
  private records: Review[];
  private file: string;
  private waiters = new Map<string, (action: Action) => void>();
  private shutdown = new AbortController();
  dispose() { this.shutdown.abort(new Error('构思确认已停止')); }
  private feedbackTasks = new Set<string>();
  constructor(private service: TarvenService) {
    this.file = path.join(service.runtime.workspaceRoot, 'consultation-reviews.json');
    this.records = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : [];
    for (const r of this.records) if (['generating', 'pending', 'failed'].includes(r.status)) r.status = 'cancelled';
    this.save();
  }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.records));
    fs.renameSync(this.file + '.tmp', this.file);
  }
  state(input: any) {
    this.service.resolve(input.dshSessionId);
    for (const r of this.records) this.processFeedback(r);
    return this.records.filter(r => r.sessionId === input.dshSessionId).map(r => ({
      id: r.id, sessionId: r.sessionId, callId: r.callId, tool: r.tool,
      version: r.version, status: r.status, output: r.output, error: r.error,
      history: r.history, preference: r.preference,
    }));
  }
  private processFeedback(r: Review) {
    if (!r.feedbackQueue?.length || this.feedbackTasks.has(r.id)) return;
    this.feedbackTasks.add(r.id);
    const feedback = r.feedbackQueue[0];
    void this.service.runtime.observers.processFeedback(feedback, { parentSessionId: r.sessionId, signal: this.shutdown.signal }).then(result => {
      if (result?.result !== 'failed') { r.feedbackQueue!.shift(); this.save(); }
    }).catch(() => {}).finally(() => this.feedbackTasks.delete(r.id));
  }

  decide(input: any) {
    const binding = this.service.resolve(input.dshSessionId);
    const r = this.records.find(r => r.id === input.id && r.sessionId === input.dshSessionId);
    if (!r || r.gameId !== binding.gameId) throw new Error('构思不存在');
    if (!['accept', 'retry', 'reject'].includes(input.action) || (input.preference !== undefined && typeof input.preference !== 'string')) throw new Error('无效选择');
    const preference = (input.preference || '').trim();
    const previous = r.history.find(h => h.version === input.version);
    if (previous && previous.action === input.action && previous.preference === preference) return { ok: true };
    if (r.version !== input.version || !this.waiters.has(r.id) || !['pending', 'failed'].includes(r.status)) throw new Error('构思已更新或中断，请刷新后重试');
    if (binding.chapterId) {
      const chapter = this.service.chapters.get(binding.gameId, binding.chapterId);
      if (chapter.status !== 'playing' || chapter.summarySessionId) throw new Error('章节已暂停或结束');
    }
    if (input.action === 'accept' && !r.output) throw new Error('尚无有效构思');
    const runtime = this.service.runtime;
    if (input.action === 'accept') {
      const args = { ...r.request, gameId: r.gameId, expectedSceneRevision:r.output.expectedSceneRevision };
      if (r.tool === 'design_character') runtime.world.persistCharacterDesign(args as any, r.output);
      else if (r.tool === 'consult_scene') runtime.world.persistSceneConsultation(args as any, r.output);
      else {
        const p = r.output.proposals[0];
        const content = `# ${p.title}\n\n${p.genre}\n\n${p.coreConflict}\n\n${p.openingHook}\n\n${p.explorationElement}\n`;
        const rel = `world-${r.id}.md`;
        fs.writeFileSync(path.join(runtime.world.getWorldDir(r.gameId), rel), content);
        runtime.world.upsertEntityCardRecord(r.gameId, { id: r.id, type: 'world_fact', name: p.title, filePath: rel, summary: p.coreConflict, keywords: p.matchedKeywords, content });
      }
    }
    const playerId = runtime.world.getGame(r.gameId).playerId;
    if (r.exposureId) runtime.store.updateExposure({ playerId, exposureId: r.exposureId, status: input.action === 'accept' ? 'accepted' : input.action === 'retry' ? 'superseded' : 'rejected' });
    if (preference) {
      const feedback = runtime.store.recordFeedback({ playerId, gameId: r.gameId,
        target: { type: r.tool === 'design_character' ? 'character' : r.tool === 'consult_scene' ? 'location' : 'world_fact', id: `${r.id}:${r.version}` },
        uiEntry: r.tool === 'design_character' ? 'character_card' : r.tool === 'consult_scene' ? 'location_card' : 'world_fact_card',
        polarity: 'undetermined', scope: 'long_term', freeText: `本次操作：${input.action}。操作不等于喜恶。玩家明确偏好：${preference}` });
      (r.feedbackQueue ??= []).push(feedback);
    }
    r.preference = preference; r.action = input.action;
    r.status = input.action === 'accept' ? 'accepted' : input.action === 'reject' ? 'rejected' : 'generating';
    r.history.push({ version: r.version, output: r.output, action: input.action, preference });
    this.save();
    this.processFeedback(r);
    const settle = this.waiters.get(r.id)!; this.waiters.delete(r.id); settle(input.action);
    return { ok: true };
  }
  async run(tool: string, input: any, generate: (a: any) => Promise<any>) {
    const r: Review = { id: crypto.randomUUID(), sessionId: input.parentSessionId, callId: input.nativeCallId, tool,
      gameId: input.gameId, request: Object.fromEntries(Object.entries(input).filter(([k])=>k!=='signal')), version: 1, status: 'generating', history: [] };
    this.records.push(r); this.save();
    const signal = AbortSignal.any([input.signal, this.shutdown.signal]);
    const cancel = () => { if (['accepted', 'rejected'].includes(r.status)) return; r.status = 'cancelled'; this.save(); this.waiters.get(r.id)?.('reject'); this.waiters.delete(r.id); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        r.status = 'generating'; r.output = undefined; r.error = undefined; this.save();
        try {
          const revisionContext = r.history.length
            ? JSON.stringify(r.history.map(h => ({
                version: h.version,
                action: h.action,
                ...(h.output?.template?.suggestedName ? { suggestedName: h.output.template.suggestedName } : {}),
                ...(h.preference ? { preference: h.preference } : {}),
              })))
            : undefined;
          r.output = await generate({ ...input, signal, deferPersistence: true, revisionContext });
          signal.throwIfAborted();
          const domain = tool === 'design_character' ? 'character' : tool === 'consult_scene' ? 'scene' : 'world';
          r.exposureId = this.service.runtime.store.recordExposure({ playerId: this.service.runtime.world.getGame(r.gameId).playerId,
            domain, gameId: r.gameId, turnId: input.nativeCallId, messageId: r.callId,
            contentVersion: `${r.id}:${r.version}`, contentExcerpt: JSON.stringify(r.output), status: 'shown',
            target: { type: domain === 'scene' ? 'location' : domain === 'world' ? 'world_fact' : 'character', id: `${r.id}:${r.version}` } }).payload.exposureId;
          r.status = 'pending';
        } catch (error) { signal.throwIfAborted(); r.status = 'failed'; r.error = '构思生成失败，请重试或拒绝。'; }
        this.save();
        const action = await new Promise<Action>(resolve => { this.waiters.set(r.id, resolve); if (signal.aborted) cancel(); });
        signal.throwIfAborted();
        if (action === 'retry') { r.version++; continue; }
        const preference = r.history.map(h => h.preference).filter(Boolean).join('\n');
        return action === 'accept' ? { ...r.output, reviewStatus: 'accepted', preference } : { reviewStatus: 'rejected', preference, instruction: '玩家拒绝了本次构思；不得采用或自动重新调用相同构思。' };
      }
    } finally { signal.removeEventListener('abort', cancel); this.waiters.delete(r.id);  }
  }
}
