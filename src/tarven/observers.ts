import { playerDirectory } from './player-storage.ts';
/**
 * Tarven — Five Independent Domain Observers & Tool Consultation Engine
 *
 * Implements:
 * - CharacterObserver, PlotObserver, WorldObserver, SceneObserver, WritingObserver
 * - Agent-maintained file memory (MEMORY.md, HYPOTHESES.md, SUMMARY.md, observations/)
 * - Per-domain serial task queue + cross-domain concurrency isolation
 * - Configurable context budget & safe Session rotation after durable disk commit
 * - Pure prompt-driven LLM reasoning via LlmDriver (no preset keywords, no preset hypotheses, no regex matching)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  OBSERVER_DOMAINS,
  type ConsultSceneInput,
  type ConsultSceneOutput,
  type ConsultWorldInput,
  type ConsultWorldOutput,
  type DesignCharacterInput,
  type DesignCharacterOutput,
  type ExposurePayload,
  type FeedbackPayload,
  type HypothesisPayload,
  type InferencePayload,
  type ObservationEnvelope,
  type ObserverDomain,
  type ObserverRunResult,
  type ObserverSessionState,
} from './types.ts';
import { assertFilePermission } from './permissions.ts';
import { ProtocolEventStore } from './protocol-store.ts';
import { OBSERVER_AGENT_PROMPTS } from './prompts.ts';
import { PromptDrivenLlmDriver, type LlmDriver, type CharacterDesignRunner, type ConsultationRunners, type FeedbackAnalysisRunner, type ObserverExecutionContext } from './llm-driver.ts';

export class ObserverManager {
  private readonly domainQueues = new Map<string, Promise<unknown>>();
  private readonly simulatedFailures = new Set<ObserverDomain>();
  private readonly llmDriver: LlmDriver;

  constructor(
    private readonly workspaceRoot: string,
    private readonly eventStore: ProtocolEventStore,
    private readonly options: {
      maxTurnsPerSession?: number;
      maxContextBytes?: number;
      llmDriver?: LlmDriver;
      characterDesignRunner?: CharacterDesignRunner;
      consultationRunners?: ConsultationRunners;
      feedbackAnalysisRunner?: FeedbackAnalysisRunner;
      onCharacterDesigned?: (input: DesignCharacterInput, output: DesignCharacterOutput) => void;
      onSceneConsulted?: (input: ConsultSceneInput, output: ConsultSceneOutput) => void;
    } = {},
  ) {
    this.llmDriver = options.llmDriver ?? new PromptDrivenLlmDriver();
  }

  setSimulatedFailure(domain: ObserverDomain, fail: boolean): void {
    if (fail) this.simulatedFailures.add(domain);
    else this.simulatedFailures.delete(domain);
  }

  observerDir(gameId: string, domain: ObserverDomain): string {
    return path.join(playerDirectory(this.workspaceRoot, gameId), 'observers', domain);
  }

  private sessionStatePath(gameId: string, domain: ObserverDomain): string {
    return path.join(this.observerDir(gameId, domain), 'session-state.json');
  }

  /**
   * Initialize player directory, PROFILE.md, and all 5 Observer directories if absent.
   * Prompts live in code; memory, hypotheses, and summaries start empty.
   */
  ensurePlayerInitialized(gameId: string): void {
    const playerDir = playerDirectory(this.workspaceRoot, gameId);
    fs.mkdirSync(playerDir, { recursive: true });
    this.eventStore.ensureDirs(gameId);

    for (const domain of OBSERVER_DOMAINS) {
      const dir = this.observerDir(gameId, domain);
      const obsArchiveDir = path.join(dir, 'observations');
      fs.mkdirSync(obsArchiveDir, { recursive: true });

      const summaryMd = path.join(dir, 'SUMMARY.md');
      if (!fs.existsSync(summaryMd)) {
        fs.writeFileSync(summaryMd, '', 'utf8');
      }

      const hypothesesMd = path.join(dir, 'HYPOTHESES.md');
      if (!fs.existsSync(hypothesesMd)) {
        fs.writeFileSync(hypothesesMd, '', 'utf8');
      }

      const memoryMd = path.join(dir, 'MEMORY.md');
      if (!fs.existsSync(memoryMd)) {
        fs.writeFileSync(memoryMd, '', 'utf8');
      }

      const stateFile = this.sessionStatePath(gameId, domain);
      if (!fs.existsSync(stateFile)) {
        const initialState: ObserverSessionState = {
          domain,
          sessionId: `obs-${domain}-gen-1-${crypto.randomUUID().slice(0, 6)}`,
          generation: 1,
          turnCount: 0,
          contextBytes: 0,
          maxTurns: this.options.maxTurnsPerSession ?? 5,
          maxContextBytes: this.options.maxContextBytes ?? 16384,
          rotationHistory: [],
        };
        fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2), 'utf8');
      }
    }

    const profilePath = path.join(playerDir, 'PROFILE.md');
    if (!fs.existsSync(profilePath)) {
      this.rebuildProfileIndex(gameId);
    }
  }

  getSessionState(gameId: string, domain: ObserverDomain): ObserverSessionState {
    this.ensurePlayerInitialized(gameId);
    const file = this.sessionStatePath(gameId, domain);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ObserverSessionState;
  }

  private saveSessionState(
    gameId: string,
    domain: ObserverDomain,
    state: ObserverSessionState,
  ): void {
    const file = this.sessionStatePath(gameId, domain);
    assertFilePermission(
      this.workspaceRoot,
      { kind: 'observer', gameId, domain },
      file,
      'write',
    );
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  }

  readObserverFiles(
    gameId: string,
    domain: ObserverDomain,
  ): {
    memoryMd: string;
    hypothesesMd: string;
    summaryMd: string;
    sessionState: ObserverSessionState;
  } {
    this.ensurePlayerInitialized(gameId);
    const dir = this.observerDir(gameId, domain);
    return {
      memoryMd: fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'),
      hypothesesMd: fs.readFileSync(path.join(dir, 'HYPOTHESES.md'), 'utf8'),
      summaryMd: fs.readFileSync(path.join(dir, 'SUMMARY.md'), 'utf8').trim(),
      sessionState: this.getSessionState(gameId, domain),
    };
  }

  /**
   * Re-aggregate the 5 domain SUMMARY.md files into games/<game-id>/player/PROFILE.md
   */
  rebuildProfileIndex(gameId: string): string {
    const playerDir = playerDirectory(this.workspaceRoot, gameId);
    fs.mkdirSync(playerDir, { recursive: true });
    const sections: string[] = [`# 阅读偏好\n`];

    const labels: Record<ObserverDomain, string> = {
      character: '人物审美与关系偏好',
      plot: '剧情节奏与走向偏好',
      world: '世界观与背景设定偏好',
      scene: '场景空间与感官氛围偏好',
      writing: '行文风格与叙述质感偏好',
    };

    for (const domain of OBSERVER_DOMAINS) {
      const summaryPath = path.join(this.observerDir(gameId, domain), 'SUMMARY.md');
      const summary = fs.existsSync(summaryPath)
        ? fs.readFileSync(summaryPath, 'utf8').trim()
        : '';
      sections.push(`## ${labels[domain]}\n${summary || '- （随阅读与互动逐步沉淀）'}\n`);
    }

    const content = sections.join('\n');
    fs.writeFileSync(path.join(playerDir, 'PROFILE.md'), content, 'utf8');
    return content;
  }

  private enqueueDomainTask<T>(
    gameId: string,
    domain: ObserverDomain,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${gameId}:${domain}`;
    const prev = this.domainQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    // Keep a settled queue tail; callers receive the original rejection below.
    // A detached rejecting finally() promise would crash the native host.
    const tail = next.then(() => {}, () => {}).then(() => {
      if (this.domainQueues.get(key) === tail) this.domainQueues.delete(key);
    });
    this.domainQueues.set(key, tail);
    return next;
  }

  async withStablePlayer<T>(gameId: string, copy: () => T): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready: Promise<void>[] = [];
    const tasks = OBSERVER_DOMAINS.map(domain => {
      let arrived!: () => void;
      ready.push(new Promise<void>(resolve => { arrived = resolve; }));
      return this.enqueueDomainTask(gameId, domain, async () => { arrived(); await gate; });
    });
    await Promise.all(ready);
    try { return copy(); } finally { release(); await Promise.all(tasks); }
  }

  rotateSessionIfNeeded(
    gameId: string,
    domain: ObserverDomain,
    addedBytes: number,
    lastEventId?: string,
    forceReason?: 'max_turns' | 'max_bytes' | 'batch_compaction' | 'manual',
  ): { state: ObserverSessionState; rotated: boolean } {
    const state = this.getSessionState(gameId, domain);
    state.turnCount += 1;
    state.contextBytes += addedBytes;
    if (lastEventId) {
      state.lastCursorEventId = lastEventId;
    }

    const reason =
      forceReason ??
      (state.turnCount >= state.maxTurns
        ? 'max_turns'
        : state.contextBytes >= state.maxContextBytes
          ? 'max_bytes'
          : undefined);

    if (!reason) {
      this.saveSessionState(gameId, domain, state);
      return { state, rotated: false };
    }

    const dir = this.observerDir(gameId, domain);
    const memoryPath = path.join(dir, 'MEMORY.md');
    assertFilePermission(
      this.workspaceRoot,
      { kind: 'observer', gameId, domain },
      memoryPath,
      'write',
    );
    const currentMemory = fs.readFileSync(memoryPath, 'utf8');
    const nowIso = new Date().toISOString();
    const rewrittenMemory = currentMemory;
    const oldSessionId = state.sessionId;
    const nextGen = state.generation + 1;
    const newSessionId = `obs-${domain}-gen-${nextGen}-${crypto.randomUUID().slice(0, 6)}`;

    state.generation = nextGen;
    state.sessionId = newSessionId;
    state.turnCount = 0;
    state.contextBytes = Buffer.byteLength(rewrittenMemory, 'utf8');
    state.rotatedAt = nowIso;
    state.rotationHistory.push({
      oldSessionId,
      newSessionId,
      reason,
      memoryCommittedAt: nowIso,
    });

    this.saveSessionState(gameId, domain, state);
    return { state, rotated: true };
  }

  /**
   * Process an explicit Feedback envelope directed to its bound Observer domain.
   */
  async processFeedback(
    feedbackEnvelope: ObservationEnvelope<FeedbackPayload>,
    execution: ObserverExecutionContext = {},
  ): Promise<ObserverRunResult | null> {
    if (feedbackEnvelope.domain === 'shared') {
      return null;
    }

    const domain = feedbackEnvelope.domain;
    const gameId = feedbackEnvelope.gameId;

    return this.enqueueDomainTask(gameId, domain, async () => {
      execution.signal?.throwIfAborted();
      this.ensurePlayerInitialized(gameId);
      const stateBefore = this.getSessionState(gameId, domain);

      const dir = this.observerDir(gameId, domain);
      const processedLedgerPath = path.join(dir, 'processed-events.json');
      const processedSet: string[] = fs.existsSync(processedLedgerPath)
        ? JSON.parse(fs.readFileSync(processedLedgerPath, 'utf8'))
        : [];

      if (processedSet.includes(feedbackEnvelope.eventId)) {
        return {
          domain,
          sessionId: stateBefore.sessionId,
          sessionRotated: false,
          processedEventIds: [feedbackEnvelope.eventId],
          updatedHypotheses: [],
          newInferences: [],
          crossDomainHints: [],
          summaryChanged: false,
          result: 'no_update',
        };
      }

      if (this.simulatedFailures.has(domain)) {
        return {
          domain,
          sessionId: stateBefore.sessionId,
          sessionRotated: false,
          processedEventIds: [],
          updatedHypotheses: [],
          newInferences: [],
          crossDomainHints: [],
          summaryChanged: false,
          result: 'failed',
          errorMessage: `Simulated observer failure in domain "${domain}".`,
        };
      }

      const fb = feedbackEnvelope.payload;
      const actor = {
        kind: 'observer' as const,
        gameId,
        domain,

      };

      if (fb.polarity === 'undetermined' && fb.freeText.trim().length < 2) {
        processedSet.push(feedbackEnvelope.eventId);
        assertFilePermission(this.workspaceRoot, actor, processedLedgerPath, 'write');
        fs.writeFileSync(processedLedgerPath, JSON.stringify(processedSet, null, 2), 'utf8');
        const rot = this.rotateSessionIfNeeded(gameId, domain, 256, feedbackEnvelope.eventId);
        return {
          domain,
          sessionId: rot.state.sessionId,
          sessionRotated: rot.rotated,
          processedEventIds: [feedbackEnvelope.eventId],
          updatedHypotheses: [],
          newInferences: [],
          crossDomainHints: [],
          summaryChanged: false,
          result: 'needs_more_evidence',
        };
      }

      const exposures = this.eventStore.listEvents(gameId, {
        kind: 'Exposure',
        targetId: feedbackEnvelope.target.id,
      }) as ObservationEnvelope<ExposurePayload>[];

      const matchedExposure =
        exposures[exposures.length - 1] ??
        (
          this.eventStore.listEvents(gameId, {
            kind: 'Exposure',

          }) as ObservationEnvelope<ExposurePayload>[]
        ).find((e) => e.payload.messageId === feedbackEnvelope.target.id);

      let exposureExcerpt: string | undefined;
      if (matchedExposure) {
        const snapshot = this.eventStore.readTextSnapshot(
          gameId,
          matchedExposure.payload.contentVersion,
        );
        exposureExcerpt = snapshot?.text || matchedExposure.payload.contentExcerpt;
      }

      const files = this.readObserverFiles(gameId, domain);
      const analysisParams = {
        domain,
        agentPrompt: OBSERVER_AGENT_PROMPTS[domain],
        directory: dir,
        target: feedbackEnvelope.target,
        feedback: fb,
        feedbackEventId: feedbackEnvelope.eventId,
        exposureExcerpt,
        plannedKeywords: matchedExposure?.payload.plannedKeywords,
      };
      if (!this.options.feedbackAnalysisRunner) throw new Error('Observer 需要原生文件工具 Runner');
      let native: Awaited<ReturnType<FeedbackAnalysisRunner>>;
      try {
        native = await this.options.feedbackAnalysisRunner(analysisParams, execution);
      } finally {
        if (files.summaryMd !== this.readObserverFiles(gameId, domain).summaryMd) this.rebuildProfileIndex(gameId);
      }
      const analysis = native.analysis;
      execution.signal?.throwIfAborted();

      if (matchedExposure) {
        this.eventStore.updateExposure({
          gameId,
          exposureId: matchedExposure.payload.exposureId,
          actualKeywords: analysis.actualKeywords,
          annotatedByObserver: true,
          sourceRef: feedbackEnvelope.eventId,
        });
      }

      const inferenceId = `inf-${domain}-${crypto.randomUUID().slice(0, 8)}`;
      const inferenceEnv = this.eventStore.recordInference({
        gameId,
        domain,

        ...(feedbackEnvelope.turnId ? { turnId: feedbackEnvelope.turnId } : {}),
        sourceRefs: [
          feedbackEnvelope.eventId,
          ...(matchedExposure ? [matchedExposure.eventId] : []),
        ],
        target: feedbackEnvelope.target,
        payload: {
          inferenceId,
          judgment: analysis.judgment,
          summary: analysis.conclusionSummary,
          applicableConditions: analysis.applicableConditions,
          counterExamples: analysis.counterExamples,
          uncertainty: analysis.uncertainty,
          relationToPrior: 'refines',
          evidenceRefs: [feedbackEnvelope.eventId],
        },
      });

      const updatedHypotheses: string[] = [];
      const items = domain === 'character' ? analysis.characterHypotheses! : [{ category: undefined, feature: analysis.hypothesisFeature, keywords: analysis.actualKeywords, explanation: analysis.conclusionSummary, applicableConditions: analysis.applicableConditions, counterExamples: analysis.counterExamples }];
      for (const item of items) {
        const hypId = `hyp-${domain}-${crypto.randomUUID().slice(0, 6)}`;
        const newHypothesis: HypothesisPayload = {
          hypothesisId: hypId,
          feature: item.feature,
          ...(item.category ? { category: item.category } : {}),
          keywords: item.keywords,
          explanation: item.explanation,
          applicableConditions: item.applicableConditions,
          counterExamples: item.counterExamples,
          evidenceRefs: [feedbackEnvelope.eventId, inferenceEnv.eventId],
          alternativeExplanations: analysis.alternativeExplanations,
          questionsToTest: analysis.questionsToTest,
          status: 'revised',
        };
        this.eventStore.recordHypothesis({
          gameId,
          domain,

          ...(feedbackEnvelope.turnId ? { turnId: feedbackEnvelope.turnId } : {}),
          sourceRefs: [feedbackEnvelope.eventId, inferenceEnv.eventId],
          target: feedbackEnvelope.target,
          payload: newHypothesis,
        });

        updatedHypotheses.push(hypId);
      }

      const obsNotePath = path.join(dir, 'observations', `${inferenceId}.md`);
      assertFilePermission(this.workspaceRoot, actor, obsNotePath, 'write');
      fs.writeFileSync(
        obsNotePath,
        [
          '# 观测记录',
          `- **计划特征**：${matchedExposure?.payload.plannedKeywords?.join('、') || '无'}`,
          `- **实际特征**：${analysis.actualKeywords.join('、')}`,
          `- **判断结论**：${analysis.conclusionSummary}`,
          `- **适用条件**：${analysis.applicableConditions.join('；')}`,
          `- **不确定性**：${analysis.uncertainty}`,
        ].join('\n') + '\n',
        'utf8',
      );

      const summaryChanged = files.summaryMd !== this.readObserverFiles(gameId, domain).summaryMd;
      processedSet.push(feedbackEnvelope.eventId);
      assertFilePermission(this.workspaceRoot, actor, processedLedgerPath, 'write');
      fs.writeFileSync(processedLedgerPath, JSON.stringify(processedSet, null, 2), 'utf8');

      const addedBytes =
        Buffer.byteLength(analysis.conclusionSummary + fb.freeText, 'utf8') + 512;
      const rot = this.rotateSessionIfNeeded(
        gameId,
        domain,
        addedBytes,
        feedbackEnvelope.eventId,
      );

      return {
        domain,
        sessionId: rot.state.sessionId,
        sessionRotated: rot.rotated,
        processedEventIds: [feedbackEnvelope.eventId],
        updatedHypotheses,
        newInferences: [inferenceId],
        crossDomainHints: analysis.crossDomainHints,
        summaryChanged,
        result: 'updated',
        ...(native ? { nativeSessionId: native.nativeSessionId } : {}),
      };
    });
  }

  async designCharacter(input: DesignCharacterInput): Promise<DesignCharacterOutput> {
    const gameId = input.gameId;
    return this.enqueueDomainTask(gameId, 'character', async () => {
      this.ensurePlayerInitialized(gameId);
      const files = this.readObserverFiles(gameId, 'character');
      const toolCallId = `call-char-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.characterDesignRunner ?? this.llmDriver.designCharacter.bind(this.llmDriver))({
        agentPrompt: OBSERVER_AGENT_PROMPTS.character,
        summaryMd: files.summaryMd,
        hypothesesMd: files.hypothesesMd,
        input,
      });

      const exposureEnv = this.eventStore.recordExposure({
        gameId,
        domain: 'character',

        turnId: input.turnId ?? 'turn-tool',
        messageId: `tool-msg-${toolCallId}`,
        contentVersion: `ver-${toolCallId}`,
        contentExcerpt: JSON.stringify(llmRes.template),
        status: 'shown',
        toolCallId,
        plannedKeywords: [...llmRes.candidateKeywords, ...llmRes.explorationKeywords],
        sourceRefs: [toolCallId],
        target: {
          type: 'character',
          id: input.entityId || toolCallId,
          version: `ver-${toolCallId}`,
        },
      });

      this.rotateSessionIfNeeded(gameId, 'character', 640, exposureEnv.eventId);

      const output = { toolCallId, exposureId: exposureEnv.payload.exposureId, ...llmRes };
      if (!input.deferPersistence) this.options.onCharacterDesigned?.(input, output);
      return output;
    });
  }

  async consultWorld(input: ConsultWorldInput): Promise<ConsultWorldOutput> {
    const gameId = input.gameId;
    return this.enqueueDomainTask(gameId, 'world', async () => {
      this.ensurePlayerInitialized(gameId);
      const files = this.readObserverFiles(gameId, 'world');
      const charSummary = this.readObserverFiles(gameId, 'character').summaryMd;
      const plotSummary = this.readObserverFiles(gameId, 'plot').summaryMd;
      const toolCallId = `call-world-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.consultationRunners ?? this.llmDriver).consultWorld({
        agentPrompt: OBSERVER_AGENT_PROMPTS.world,
        worldSummary: files.summaryMd,
        characterSummary: charSummary,
        plotSummary,
        input,
      });

      this.rotateSessionIfNeeded(gameId, 'world', 512);

      return {
        toolCallId,
        ...llmRes,
      };
    });
  }

  async consultScene(input: ConsultSceneInput): Promise<ConsultSceneOutput> {
    const gameId = input.gameId;
    return this.enqueueDomainTask(gameId, 'scene', async () => {
      this.ensurePlayerInitialized(gameId);
      const files = this.readObserverFiles(gameId, 'scene');
      const toolCallId = `call-scene-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.consultationRunners ?? this.llmDriver).consultScene({
        agentPrompt: OBSERVER_AGENT_PROMPTS.scene,
        sceneSummary: files.summaryMd,
        input,
      });

      this.rotateSessionIfNeeded(gameId, 'scene', 384);

      const output = {
        toolCallId,
        ...llmRes,
      };
      if (!input.deferPersistence) this.options.onSceneConsulted?.(input, output);
      return output;
    });
  }
}
