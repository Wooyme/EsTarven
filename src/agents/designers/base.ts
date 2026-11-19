import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  TarvenAgent,
  type AgentRunTarget,
  type ConsultationReviewGatePort,
  type TarvenHostRuntime,
} from '../base.ts';
import {
  parseMarkdownDocument,
  serializeMarkdownDocument,
  writeFileAtomic,
} from '../workspace.ts';
import type { CharacterProposal } from '../workspace/staging.ts';
import type {
  ConsultationReviewRow,
  SceneProposalPublic,
  SubjectRecord,
  TarvenRpcMap,
} from '../../ui/remote.ts';
import { resolveDesignerAgentContext } from '../../tools/designer-tools.ts';
import type { CharacterDesignerAgent } from './character.ts';
import type { SceneDesignerAgent } from './scene.ts';

/**
 * Polymorphic base class for Designer subagents (`CharacterDesignerAgent`, `SceneDesignerAgent`).
 * Each execution operates inside an isolated staging directory (`games/<gameId>/.staging/<reviewId>/`)
 * using DSH built-in `bash` and file-edit tools to author `PROPOSAL.md`.
 */
export abstract class DesignerAgent<TPublic, TRecord = TPublic> extends TarvenAgent {
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;

  resolveCwd(target: AgentRunTarget): string {
    if (!target.reviewId) {
      throw new Error(`${this.role} 需要提供 reviewId 以分配独立的暂存目录`);
    }
    const dir = this.runtime().workspace.stagingDir(target.gameId, target.reviewId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  abstract parseProposal(gameId: string, reviewId: string): TRecord;
  abstract toPublicProposal(record: TRecord): TPublic;

  protected validateAgentExecution?(agent: Agent, gameId: string, reviewId: string): string | undefined;

  override validateTurnStop(agent: Agent): string | undefined {
    const host = this.runtime();
    let target: { gameId: string; reviewId?: string };
    try {
      target = resolveDesignerAgentContext(host, agent);
    } catch {
      return undefined;
    }
    if (!target.reviewId) return undefined;

    const extraProblem = this.validateAgentExecution?.(agent, target.gameId, target.reviewId);
    if (extraProblem) return extraProblem;

    try {
      this.parseProposal(target.gameId, target.reviewId);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }
}

export interface CharacterReviewRequest {
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  callId: string;
  gender: string;
  ageRange: string;
  subjectId?: string;
  constraints?: string;
  operationSeq?: number;
  signal: AbortSignal;
}

interface PendingCharacterTask {
  kind: 'design_character';
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  callId: string;
  gender: string;
  ageRange: string;
  subjectId?: string;
  expectedSubjectSnapshot?: SubjectRecord;
  constraints?: string;
  operationSeq?: number;
}

interface PendingSceneTask {
  kind: 'consult_scene';
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  callId: string;
  name: string;
  spaceType: string;
  parentSceneId: string | null;
  spatialConstraints?: string;
  expectedSceneRevision: number;
  operationSeq?: number;
}

interface LiveReviewEntry {
  row: ConsultationReviewRow;
  task: PendingCharacterTask | PendingSceneTask;
  lastRecord?: CharacterProposal | SceneProposalPublic;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal;
}

/**
 * Transactional player confirmation gate (`接受 / 重试 / 拒绝`) over Designer staging directories.
 * Keeps live world Markdown untouched until the player explicitly accepts a proposal.
 */
export class ConsultationReviewGate implements ConsultationReviewGatePort {
  private readonly entries = new Map<string, LiveReviewEntry>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly runtime: () => TarvenHostRuntime,
    private readonly characterDesigner: () => CharacterDesignerAgent,
    private readonly sceneDesigner: () => SceneDesignerAgent,
  ) {
    this.recoverInterruptedStagingReviews();
  }

  private recoverInterruptedStagingReviews(): void {
    const ws = this.runtime().workspace;
    for (const game of ws.listGames()) {
      const stagingRoot = path.join(ws.gameDir(game.gameId), '.staging');
      if (!fs.existsSync(stagingRoot)) continue;
      for (const entry of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const reviewFile = path.join(stagingRoot, entry.name, 'REVIEW.md');
        if (!fs.existsSync(reviewFile)) continue;
        try {
          const doc = parseMarkdownDocument(fs.readFileSync(reviewFile, 'utf-8'));
          const savedRow = doc.frontmatter.row as ConsultationReviewRow | undefined;
          if (savedRow && savedRow.id) {
            const interrupted: ConsultationReviewRow =
              savedRow.status === 'pending' || savedRow.status === 'generating'
                ? { ...savedRow, status: 'failed', error: '服务已重启，先前未完成的构思确认已中断' }
                : savedRow;
            this.entries.set(interrupted.id, {
              row: interrupted,
              task: (doc.frontmatter.task as PendingCharacterTask | PendingSceneTask) ?? ({} as any),
              resolve: () => {},
              reject: () => {},
              signal: this.shutdown.signal,
            });
          }
        } catch {
          // Ignore malformed leftover staging dir
        }
      }
    }
  }

  private persistReviewSnapshot(entry: LiveReviewEntry): void {
    const ws = this.runtime().workspace;
    const dir = ws.stagingDir(entry.row.gameId, entry.row.id);
    if (!fs.existsSync(dir) && (entry.row.status === 'accepted' || entry.row.status === 'rejected')) {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(
      path.join(dir, 'REVIEW.md'),
      serializeMarkdownDocument({
        frontmatter: {
          row: entry.row,
          task: entry.task,
        },
        title: `构思审核 ${entry.row.id}`,
      }),
    );
  }

  state(sessionId: string): ConsultationReviewRow[] {
    return [...this.entries.values()]
      .filter((e) => e.row.sessionId === sessionId)
      .map((e) => structuredClone(e.row));
  }

  forgetGame(gameId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.row.gameId === gameId) this.entries.delete(id);
    }
  }

  async runCharacterReview(params: CharacterReviewRequest): Promise<unknown> {
    const gender = params.gender.trim();
    const ageRange = params.ageRange.trim();
    if (!gender) {
      throw new Error('发起人物设计需要提供性别（gender）');
    }
    if (!ageRange) {
      throw new Error('发起人物设计需要提供大致年龄（ageRange）');
    }

    const ws = this.runtime().workspace;
    let expectedSubjectSnapshot: SubjectRecord | undefined;
    if (params.subjectId) {
      if (params.subjectId === 'protagonist') {
        throw new Error('玩家自身角色资料由玩家直接维护，无需调用人物设计');
      }
      if (ws.hasCharacter(params.gameId, params.subjectId)) {
        throw new Error(`人物 ${params.subjectId} 已有完整人物档案，请直接通过 read_entity 读取复用`);
      }
      expectedSubjectSnapshot = ws.getSubject(params.gameId, params.subjectId);
    }

    const reviewId = `rev-char-${crypto.randomUUID().slice(0, 8)}`;
    const task: PendingCharacterTask = {
      kind: 'design_character',
      gameId: params.gameId,
      chapterId: params.chapterId,
      parentSessionId: params.parentSessionId,
      callId: params.callId,
      gender,
      ageRange,
      ...(params.subjectId ? { subjectId: params.subjectId, expectedSubjectSnapshot } : {}),
      ...(params.constraints ? { constraints: params.constraints } : {}),
      ...(params.operationSeq !== undefined ? { operationSeq: params.operationSeq } : {}),
    };

    return this.executeInitialAndAwaitDecision(reviewId, task, params.signal);
  }

  async runSceneReview(params: {
    gameId: string;
    chapterId: string;
    parentSessionId: string;
    callId: string;
    name: string;
    spaceType: string;
    parentSceneId?: string | null;
    spatialConstraints?: string;
    operationSeq?: number;
    signal: AbortSignal;
  }): Promise<unknown> {
    const ws = this.runtime().workspace;
    const reviewId = `rev-scene-${crypto.randomUUID().slice(0, 8)}`;
    const task: PendingSceneTask = {
      kind: 'consult_scene',
      gameId: params.gameId,
      chapterId: params.chapterId,
      parentSessionId: params.parentSessionId,
      callId: params.callId,
      name: params.name,
      spaceType: params.spaceType,
      parentSceneId: params.parentSceneId ?? null,
      ...(params.spatialConstraints ? { spatialConstraints: params.spatialConstraints } : {}),
      expectedSceneRevision: ws.sceneRevision(params.gameId),
      ...(params.operationSeq !== undefined ? { operationSeq: params.operationSeq } : {}),
    };

    return this.executeInitialAndAwaitDecision(reviewId, task, params.signal);
  }

  private async executeInitialAndAwaitDecision(
    reviewId: string,
    task: PendingCharacterTask | PendingSceneTask,
    callerSignal: AbortSignal,
  ): Promise<unknown> {
    const combinedSignal = AbortSignal.any([callerSignal, this.shutdown.signal]);
    combinedSignal.throwIfAborted();

    const waiter = Promise.withResolvers<unknown>();
    const row: ConsultationReviewRow = {
      id: reviewId,
      gameId: task.gameId,
      sessionId: task.parentSessionId,
      callId: task.callId,
      tool: task.kind,
      version: 1,
      status: 'generating',
      output: null,
      history: [],
    };
    const entry: LiveReviewEntry = {
      row,
      task,
      resolve: waiter.resolve,
      reject: waiter.reject,
      signal: combinedSignal,
    };
    this.entries.set(reviewId, entry);
    this.persistReviewSnapshot(entry);

    const onAbort = () => {
      if (
        entry.row.status === 'generating' ||
        entry.row.status === 'pending' ||
        entry.row.status === 'failed'
      ) {
        entry.row.status = 'failed';
        entry.row.error = '调用已取消';
        fs.rmSync(this.runtime().workspace.stagingDir(task.gameId, reviewId), { recursive: true, force: true });
        waiter.reject(new Error('构思确认已取消'));
      }
    };
    combinedSignal.addEventListener('abort', onAbort, { once: true });

    try {
      await this.generateRevision(entry);
      return await waiter.promise;
    } finally {
      combinedSignal.removeEventListener('abort', onAbort);
    }
  }

  private async generateRevision(entry: LiveReviewEntry, latestPreference?: string): Promise<void> {
    const ws = this.runtime().workspace;
    const proposalPath = path.join(ws.stagingDir(entry.row.gameId, entry.row.id), 'PROPOSAL.md');
    fs.rmSync(proposalPath, { force: true });
    entry.row.status = 'generating';
    entry.row.output = null;
    delete entry.row.error;
    this.persistReviewSnapshot(entry);

    try {
      if (entry.task.kind === 'design_character') {
        const designer = this.characterDesigner();
        const record = await designer.generateProposal({
          reviewId: entry.row.id,
          gameId: entry.task.gameId,
          chapterId: entry.task.chapterId,
          parentSessionId: entry.task.parentSessionId,
          gender: entry.task.gender,
          ageRange: entry.task.ageRange,
          subjectId: entry.task.subjectId,
          ...(entry.task.constraints ? { constraints: entry.task.constraints } : {}),
          history: entry.row.history,
          latestPreference,
          signal: entry.signal,
        });
        entry.lastRecord = record;
        entry.row.output = designer.toPublicProposal(record) as unknown as ConsultationReviewRow['output'];
      } else {
        const designer = this.sceneDesigner();
        const record = await designer.generateProposal({
          reviewId: entry.row.id,
          gameId: entry.task.gameId,
          chapterId: entry.task.chapterId,
          parentSessionId: entry.task.parentSessionId,
          name: entry.task.name,
          spaceType: entry.task.spaceType,
          parentSceneId: entry.task.parentSceneId,
          spatialConstraints: entry.task.spatialConstraints,
          history: entry.row.history,
          latestPreference,
          signal: entry.signal,
        });
        entry.lastRecord = record;
        entry.row.output = designer.toPublicProposal(record);
      }
      entry.row.status = 'pending';
      delete entry.row.error;
    } catch (error) {
      entry.row.status = 'failed';
      entry.row.output = null;
      entry.row.error = (error as Error).message;
    }
    this.persistReviewSnapshot(entry);
  }

  async decide(input: TarvenRpcMap['consultationsDecide']['input']): Promise<ConsultationReviewRow> {
    const entry = this.entries.get(input.id);
    if (!entry || entry.row.sessionId !== input.dshSessionId) {
      throw new Error('未找到对应的构思确认记录');
    }
    if (entry.row.status === 'generating') {
      throw new Error('正在生成候选设定，请稍候再操作');
    }
    if (entry.row.version !== input.version) {
      throw new Error('提案版本已更新，请查看最新内容后操作');
    }
    if (entry.row.status !== 'pending' && entry.row.status !== 'failed') {
      throw new Error('该构思提案已完成处理');
    }

    const host = this.runtime();
    const ws = host.workspace;
    const prefText = input.preference?.trim() ?? '';

    if (input.action === 'accept') {
      if (entry.row.status !== 'pending' || !entry.row.output) {
        throw new Error('当前提案尚未生成有效内容，无法接受');
      }
      if (entry.task.kind === 'design_character') {
        const card = ws.promoteCharacterProposal(entry.row.gameId, entry.row.id, {
          fromSubjectId: entry.task.subjectId,
          expectedSubjectSnapshot: entry.task.expectedSubjectSnapshot,
        });
        const record = entry.lastRecord as CharacterProposal | undefined;
        ws.appendObservationEvent(entry.row.gameId, {
          kind: 'Exposure',
          domain: 'character',
          chapterId: entry.task.chapterId,
          sourceRefs: [entry.row.callId],
          target: { type: 'character', id: card.id },
          payload: {
            status: 'accepted',
            explorationKeywords: record?.explorationKeywords ?? [],
          },
        });
        if (prefText) {
          const fb = ws.recordFeedback({
            gameId: entry.row.gameId,
            chapterId: entry.task.chapterId,
            uiEntry: 'consultation_review',
            target: { type: 'character', id: card.id },
            domain: 'character',
            polarity: 'like',
            freeText: prefText,
          });
          host.observers.enqueueFeedback(fb, input.dshSessionId);
        }
        entry.row.status = 'accepted';
        entry.row.preference = prefText || undefined;
        entry.resolve({ reviewStatus: 'accepted', character: card });
      } else {
        const scene = ws.promoteSceneProposal(entry.row.gameId, entry.row.id, {
          chapterId: entry.task.chapterId,
          expectedSceneRevision: entry.task.expectedSceneRevision,
          operationSeq: entry.task.operationSeq,
        });
        ws.appendObservationEvent(entry.row.gameId, {
          kind: 'Exposure',
          domain: 'scene',
          chapterId: entry.task.chapterId,
          sourceRefs: [entry.row.callId],
          target: { type: 'location', id: scene.id },
          payload: { status: 'accepted', spaceType: scene.spaceType },
        });
        if (prefText) {
          const fb = ws.recordFeedback({
            gameId: entry.row.gameId,
            chapterId: entry.task.chapterId,
            uiEntry: 'consultation_review',
            target: { type: 'location', id: scene.id },
            domain: 'scene',
            polarity: 'like',
            freeText: prefText,
          });
          host.observers.enqueueFeedback(fb, input.dshSessionId);
        }
        entry.row.status = 'accepted';
        entry.row.preference = prefText || undefined;
        entry.resolve({ reviewStatus: 'accepted', scene });
      }
      return structuredClone(entry.row);
    }

    if (input.action === 'reject') {
      fs.rmSync(ws.stagingDir(entry.row.gameId, entry.row.id), { recursive: true, force: true });
      if (prefText) {
        const domain = entry.task.kind === 'design_character' ? 'character' : 'scene';
        const fb = ws.recordFeedback({
          gameId: entry.row.gameId,
          chapterId: entry.task.chapterId,
          uiEntry: 'consultation_review',
          target: {
            type: entry.task.kind === 'design_character' ? 'character' : 'location',
            id: entry.row.id,
          },
          domain,
          polarity: 'dislike',
          freeText: prefText,
        });
        host.observers.enqueueFeedback(fb, input.dshSessionId);
      }
      entry.row.status = 'rejected';
      entry.row.preference = prefText || undefined;
      entry.resolve({
        reviewStatus: 'rejected',
        instruction:
          '玩家已拒绝本次设定提案。请勿采用该候选设定，也不要在同一回合自动重新发起设计调用，顺应对话自然推进即可。',
      });
      return structuredClone(entry.row);
    }

    // `retry`
    if (entry.row.output) {
      entry.row.history.push({
        version: entry.row.version,
        output: structuredClone(entry.row.output),
        ...(prefText ? { preference: prefText } : {}),
      });
    }
    entry.row.preference = prefText || undefined;
    entry.row.version += 1;
    entry.row.status = 'generating';
    entry.row.output = null;
    delete entry.row.error;
    if (prefText) {
      entry.row.processingPreference = true;
    }
    this.persistReviewSnapshot(entry);

    if (prefText) {
      const domain = entry.task.kind === 'design_character' ? 'character' : 'scene';
      const fb = ws.recordFeedback({
        gameId: entry.row.gameId,
        chapterId: entry.task.chapterId,
        uiEntry: 'consultation_review',
        target: {
          type: entry.task.kind === 'design_character' ? 'character' : 'location',
          id: entry.row.id,
        },
        domain,
        polarity: 'undetermined',
        freeText: prefText,
      });
      try {
        await host.observers.processFeedback(fb, {
          parentSessionId: input.dshSessionId,
          signal: entry.signal,
        });
      } catch (error) {
        entry.row.processingPreference = false;
        entry.row.status = 'failed';
        entry.row.output = null;
        entry.row.error = (error as Error).message;
        this.persistReviewSnapshot(entry);
        return structuredClone(entry.row);
      }
      entry.row.processingPreference = false;
    }

    if (entry.task.kind === 'consult_scene') {
      entry.task.expectedSceneRevision = ws.sceneRevision(entry.row.gameId);
    }
    await this.generateRevision(entry, prefText || undefined);
    return structuredClone(entry.row);
  }

  dispose(): void {
    this.shutdown.abort(new Error('插件已停止'));
  }
}
