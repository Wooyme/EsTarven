/**
 * Tarven — Five Independent Domain Observers & Tool Consultation Engine
 *
 * Implements:
 * - CharacterObserver, PlotObserver, WorldObserver, SceneObserver, WritingObserver
 * - Independent file memory (AGENT.md, MEMORY.md, HYPOTHESES.md, SUMMARY.md, observations/)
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

  observerDir(playerId: string, domain: ObserverDomain): string {
    return path.join(this.workspaceRoot, 'players', playerId, 'observers', domain);
  }

  private sessionStatePath(playerId: string, domain: ObserverDomain): string {
    return path.join(this.observerDir(playerId, domain), 'session-state.json');
  }

  /**
   * Initialize player directory, PROFILE.md, and all 5 Observer directories if absent.
   * Only AGENT.md system prompts are preset; memory, hypotheses, and summaries start empty.
   */
  ensurePlayerInitialized(playerId: string): void {
    const playerDir = path.join(this.workspaceRoot, 'players', playerId);
    fs.mkdirSync(playerDir, { recursive: true });
    this.eventStore.ensureDirs(playerId);

    for (const domain of OBSERVER_DOMAINS) {
      const dir = this.observerDir(playerId, domain);
      const obsArchiveDir = path.join(dir, 'observations');
      fs.mkdirSync(obsArchiveDir, { recursive: true });

      const agentMd = path.join(dir, 'AGENT.md');
      if (!fs.existsSync(agentMd)) {
        fs.writeFileSync(agentMd, OBSERVER_AGENT_PROMPTS[domain], 'utf8');
      }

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

      const stateFile = this.sessionStatePath(playerId, domain);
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
      this.rebuildProfileIndex(playerId);
    }
  }

  private renderHypothesesMarkdown(domain: ObserverDomain, items: HypothesisPayload[]): string {
    if (items.length === 0) return '';
    const lines = [`# ${domain.toUpperCase()} 待验证偏好假设\n`];
    for (const item of items) {
      lines.push(`## ${item.category === 'appearance' ? '外貌' : item.category === 'personality' ? '性格' : ''} [${item.hypothesisId}] ${item.feature} (${item.status})`);
      lines.push(`- **特征**：${item.keywords.join('、')}`);
      lines.push(`- **假设说明**：${item.explanation}`);
      lines.push(`- **适用条件**：${item.applicableConditions.join('；')}`);
      lines.push(`- **反例/排除**：${item.counterExamples.join('；')}`);
      lines.push(`- **替代解释**：${item.alternativeExplanations.join('；')}`);
      lines.push(`- **待验证问题**：${item.questionsToTest.join('；')}`);
      lines.push(`- **证据引用**：${item.evidenceRefs.join(', ')}\n`);
    }
    return lines.join('\n');
  }

  getSessionState(playerId: string, domain: ObserverDomain): ObserverSessionState {
    this.ensurePlayerInitialized(playerId);
    const file = this.sessionStatePath(playerId, domain);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ObserverSessionState;
  }

  private saveSessionState(
    playerId: string,
    domain: ObserverDomain,
    state: ObserverSessionState,
  ): void {
    const file = this.sessionStatePath(playerId, domain);
    assertFilePermission(
      this.workspaceRoot,
      { kind: 'observer', playerId, domain },
      file,
      'write',
    );
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  }

  readObserverFiles(
    playerId: string,
    domain: ObserverDomain,
  ): {
    agentMd: string;
    memoryMd: string;
    hypothesesMd: string;
    summaryMd: string;
    sessionState: ObserverSessionState;
  } {
    this.ensurePlayerInitialized(playerId);
    const dir = this.observerDir(playerId, domain);
    return {
      agentMd: fs.readFileSync(path.join(dir, 'AGENT.md'), 'utf8'),
      memoryMd: fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'),
      hypothesesMd: fs.readFileSync(path.join(dir, 'HYPOTHESES.md'), 'utf8'),
      summaryMd: fs.readFileSync(path.join(dir, 'SUMMARY.md'), 'utf8').trim(),
      sessionState: this.getSessionState(playerId, domain),
    };
  }

  /**
   * Re-aggregate the 5 domain SUMMARY.md files into players/<player-id>/PROFILE.md
   */
  rebuildProfileIndex(playerId: string): string {
    const playerDir = path.join(this.workspaceRoot, 'players', playerId);
    fs.mkdirSync(playerDir, { recursive: true });
    const sections: string[] = [`# 玩家跨局阅读偏好画像\n`];

    const labels: Record<ObserverDomain, string> = {
      character: '人物审美与关系偏好',
      plot: '剧情节奏与走向偏好',
      world: '世界观与背景设定偏好',
      scene: '场景空间与感官氛围偏好',
      writing: '行文风格与叙述质感偏好',
    };

    for (const domain of OBSERVER_DOMAINS) {
      const summaryPath = path.join(this.observerDir(playerId, domain), 'SUMMARY.md');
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
    playerId: string,
    domain: ObserverDomain,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${playerId}:${domain}`;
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

  rotateSessionIfNeeded(
    playerId: string,
    domain: ObserverDomain,
    addedBytes: number,
    lastEventId?: string,
    forceReason?: 'max_turns' | 'max_bytes' | 'batch_compaction' | 'manual',
  ): { state: ObserverSessionState; rotated: boolean } {
    const state = this.getSessionState(playerId, domain);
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
      this.saveSessionState(playerId, domain, state);
      return { state, rotated: false };
    }

    const dir = this.observerDir(playerId, domain);
    const memoryPath = path.join(dir, 'MEMORY.md');
    assertFilePermission(
      this.workspaceRoot,
      { kind: 'observer', playerId, domain },
      memoryPath,
      'write',
    );
    const currentMemory = fs.readFileSync(memoryPath, 'utf8');
    const lines = currentMemory.split('\n').filter(Boolean);
    const consolidatedLines = lines.slice(-16);
    const nowIso = new Date().toISOString();

    const archiveFile = path.join(
      dir,
      'observations',
      `compaction-gen-${state.generation}-${Date.now()}.md`,
    );
    assertFilePermission(
      this.workspaceRoot,
      { kind: 'observer', playerId, domain },
      archiveFile,
      'write',
    );
    fs.writeFileSync(
      archiveFile,
      `# Session Rotation Archive (${state.sessionId})\n- RotatedAt: ${nowIso}\n- Reason: ${reason}\n\n${currentMemory}`,
      'utf8',
    );

    const rewrittenMemory = [
      `# ${domain.toUpperCase()} 长期精炼结论 (Gen ${state.generation + 1})`,
      ...consolidatedLines.filter((l) => !l.startsWith('# ')),
    ].join('\n');
    fs.writeFileSync(memoryPath, rewrittenMemory + '\n', 'utf8');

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

    this.saveSessionState(playerId, domain, state);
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
    const playerId = feedbackEnvelope.playerId;

    return this.enqueueDomainTask(playerId, domain, async () => {
      this.ensurePlayerInitialized(playerId);
      const stateBefore = this.getSessionState(playerId, domain);

      const dir = this.observerDir(playerId, domain);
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
        playerId,
        domain,
        gameId: feedbackEnvelope.gameId,
      };

      if (fb.polarity === 'undetermined' && fb.freeText.trim().length < 2) {
        processedSet.push(feedbackEnvelope.eventId);
        assertFilePermission(this.workspaceRoot, actor, processedLedgerPath, 'write');
        fs.writeFileSync(processedLedgerPath, JSON.stringify(processedSet, null, 2), 'utf8');
        const rot = this.rotateSessionIfNeeded(playerId, domain, 256, feedbackEnvelope.eventId);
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

      const exposures = this.eventStore.listEvents(playerId, {
        kind: 'Exposure',
        targetId: feedbackEnvelope.target.id,
      }) as ObservationEnvelope<ExposurePayload>[];

      const matchedExposure =
        exposures[exposures.length - 1] ??
        (
          this.eventStore.listEvents(playerId, {
            kind: 'Exposure',
            gameId: feedbackEnvelope.gameId,
          }) as ObservationEnvelope<ExposurePayload>[]
        ).find((e) => e.payload.messageId === feedbackEnvelope.target.id);

      let exposureExcerpt: string | undefined;
      if (matchedExposure) {
        const snapshot = this.eventStore.readTextSnapshot(
          playerId,
          matchedExposure.payload.contentVersion,
        );
        exposureExcerpt = snapshot?.text || matchedExposure.payload.contentExcerpt;
      }

      const files = this.readObserverFiles(playerId, domain);
      const analysisParams = {
        domain,
        agentPrompt: files.agentMd + '\n' + OBSERVER_AGENT_PROMPTS[domain],
        currentMemory: files.memoryMd,
        currentHypotheses: files.hypothesesMd,
        currentSummary: files.summaryMd,
        target: feedbackEnvelope.target,
        feedback: fb,
        feedbackEventId: feedbackEnvelope.eventId,
        exposureExcerpt,
        plannedKeywords: matchedExposure?.payload.plannedKeywords,
      };
      const native = this.options.feedbackAnalysisRunner
        ? await this.options.feedbackAnalysisRunner(analysisParams, execution)
        : undefined;
      const analysis = native?.analysis ?? await this.llmDriver.analyzeFeedback(analysisParams);
      execution.signal?.throwIfAborted();

      if (matchedExposure) {
        this.eventStore.updateExposure({
          playerId,
          exposureId: matchedExposure.payload.exposureId,
          actualKeywords: analysis.actualKeywords,
          annotatedByObserver: true,
          sourceRef: feedbackEnvelope.eventId,
        });
      }

      const inferenceId = `inf-${domain}-${crypto.randomUUID().slice(0, 8)}`;
      const inferenceEnv = this.eventStore.recordInference({
        playerId,
        domain,
        ...(feedbackEnvelope.gameId ? { gameId: feedbackEnvelope.gameId } : {}),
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
          playerId,
          domain,
          ...(feedbackEnvelope.gameId ? { gameId: feedbackEnvelope.gameId } : {}),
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
          `# 观测记录 ${inferenceId}`,
          `- **关联反馈事件**：${feedbackEnvelope.eventId}`,
          `- **关联曝光事件**：${matchedExposure?.eventId ?? 'none'}`,
          `- **计划特征**：${matchedExposure?.payload.plannedKeywords?.join('、') || '无'}`,
          `- **实际特征**：${analysis.actualKeywords.join('、')}`,
          `- **判断结论**：${analysis.conclusionSummary}`,
          `- **适用条件**：${analysis.applicableConditions.join('；')}`,
          `- **不确定性**：${analysis.uncertainty}`,
        ].join('\n') + '\n',
        'utf8',
      );

      const hypothesesPath = path.join(dir, 'HYPOTHESES.md');
      assertFilePermission(this.workspaceRoot, actor, hypothesesPath, 'write');
      const existingHyps = this.eventStore
        .listEvents(playerId, { kind: 'Hypothesis', domain })
        .map((e) => e.payload as HypothesisPayload);
      const retained = domain === 'character' ? ['appearance', 'personality'].flatMap(category => existingHyps.filter(h => h.category === category).slice(-5)) : existingHyps.slice(-5);
      fs.writeFileSync(
        hypothesesPath,
        this.renderHypothesesMarkdown(domain, retained),
        'utf8',
      );

      const memoryPath = path.join(dir, 'MEMORY.md');
      assertFilePermission(this.workspaceRoot, actor, memoryPath, 'write');
      const recentInferences = this.eventStore
        .listEvents(playerId, { kind: 'Inference', domain })
        .map((e) => e.payload as InferencePayload)
        .slice(-6);
      const memoryMdContent = [
        `# ${domain.toUpperCase()} 长期精炼结论`,
        `- **最新更新时间**：${new Date().toISOString()}`,
        `## 已验证偏好与条件边界`,
        ...recentInferences.map(
          (inf) =>
            `- **[${inf.judgment.toUpperCase()} | 不确定性:${inf.uncertainty}]** ${inf.summary} （适用条件：${inf.applicableConditions.join('、')}；反例：${inf.counterExamples.join('、')}；证据：${inf.evidenceRefs.join(',')}）`,
        ),
      ].join('\n');
      fs.writeFileSync(memoryPath, memoryMdContent + '\n', 'utf8');

      let summaryChanged = false;
      if (fb.scope !== 'current_game') {
        const summaryPath = path.join(dir, 'SUMMARY.md');
        assertFilePermission(this.workspaceRoot, actor, summaryPath, 'write');
        const concisePoints = recentInferences
          .slice(-3)
          .map(
            (inf) =>
              `- [${inf.judgment}] ${inf.summary}（条件：${inf.applicableConditions[0] ?? '通用'}）`,
          );
        const nextSummary = concisePoints.join('\n') + '\n';
        fs.writeFileSync(summaryPath, nextSummary, 'utf8');
        summaryChanged = true;
        this.rebuildProfileIndex(playerId);
      }

      processedSet.push(feedbackEnvelope.eventId);
      assertFilePermission(this.workspaceRoot, actor, processedLedgerPath, 'write');
      fs.writeFileSync(processedLedgerPath, JSON.stringify(processedSet, null, 2), 'utf8');

      const addedBytes =
        Buffer.byteLength(analysis.conclusionSummary + fb.freeText, 'utf8') + 512;
      const rot = this.rotateSessionIfNeeded(
        playerId,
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
    const playerId = input.playerId ?? 'default-player';
    return this.enqueueDomainTask(playerId, 'character', async () => {
      this.ensurePlayerInitialized(playerId);
      const files = this.readObserverFiles(playerId, 'character');
      const toolCallId = `call-char-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.characterDesignRunner ?? this.llmDriver.designCharacter.bind(this.llmDriver))({
        agentPrompt: files.agentMd,
        summaryMd: files.summaryMd,
        hypothesesMd: files.hypothesesMd,
        input,
      });

      const knownHypotheses = new Set(this.eventStore.listEvents(playerId, { kind: 'Hypothesis', domain: 'character' }).map(e => (e.payload as HypothesisPayload).hypothesisId));
      if (llmRes.hypothesisRefs.some(ref => !knownHypotheses.has(ref))) throw new Error('人物设计引用了不存在的假设');

      const exposureEnv = this.eventStore.recordExposure({
        playerId,
        domain: 'character',
        gameId: input.gameId ?? 'game-default',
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

      this.rotateSessionIfNeeded(playerId, 'character', 640, exposureEnv.eventId);

      const output = { toolCallId, exposureId: exposureEnv.payload.exposureId, ...llmRes };
      if (!input.deferPersistence) this.options.onCharacterDesigned?.(input, output);
      return output;
    });
  }

  async consultWorld(input: ConsultWorldInput): Promise<ConsultWorldOutput> {
    const playerId = input.playerId ?? 'default-player';
    return this.enqueueDomainTask(playerId, 'world', async () => {
      this.ensurePlayerInitialized(playerId);
      const files = this.readObserverFiles(playerId, 'world');
      const charSummary = this.readObserverFiles(playerId, 'character').summaryMd;
      const plotSummary = this.readObserverFiles(playerId, 'plot').summaryMd;
      const toolCallId = `call-world-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.consultationRunners ?? this.llmDriver).consultWorld({
        agentPrompt: files.agentMd,
        worldSummary: files.summaryMd,
        characterSummary: charSummary,
        plotSummary,
        input,
      });

      this.rotateSessionIfNeeded(playerId, 'world', 512);

      return {
        toolCallId,
        ...llmRes,
      };
    });
  }

  async consultScene(input: ConsultSceneInput): Promise<ConsultSceneOutput> {
    const playerId = input.playerId ?? 'default-player';
    return this.enqueueDomainTask(playerId, 'scene', async () => {
      this.ensurePlayerInitialized(playerId);
      const files = this.readObserverFiles(playerId, 'scene');
      const toolCallId = `call-scene-${crypto.randomUUID().slice(0, 8)}`;

      const llmRes = await (this.options.consultationRunners ?? this.llmDriver).consultScene({
        agentPrompt: files.agentMd,
        sceneSummary: files.summaryMd,
        input,
      });

      this.rotateSessionIfNeeded(playerId, 'scene', 384);

      const output = {
        toolCallId,
        ...llmRes,
      };
      if (!input.deferPersistence) this.options.onSceneConsulted?.(input, output);
      return output;
    });
  }
}
