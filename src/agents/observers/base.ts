import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  ToolArgsError,
  validateJsonSchemaValue,
  type ObjectJsonSchema,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools';
import {
  MODEL_ROLES,
  OBSERVER_DOMAINS,
  type FeedbackFailureNotice,
  type FeedbackPolarity,
  type ModelRole,
  type ObserverDomain,
} from '../../ui/remote.ts';
import {
  TarvenAgent,
  getOptionalService,
  resolveModelRoute,
  type AgentRunTarget,
  type CharacterHypothesisItem,
  type ObserverAnalysisResult,
  type ObserverCoordinatorPort,
  type ObserverRunContext,
  type SubagentSpawnParams,
  type SubagentSpawnResult,
  type TarvenHostRuntime,
} from '../base.ts';
import { parseMarkdownDocument, writeFileAtomic, type ObservationEnvelope } from '../workspace.ts';
import { OBSERVER_DOMAIN_READ_TOOLS, createObserverReadTools } from '../../tools/observer-tools.ts';
import {
  DEFAULT_LEAK_CATEGORIES,
  firstMetadataLeakMessage,
  stripMetadataLeaks,
} from '../../validators/metadata-leak.ts';

export type UncertaintyLevel = 'low' | 'medium' | 'high' | 'insufficient_evidence';

export interface ExtendedCharacterHypothesis extends CharacterHypothesisItem {
  applicableConditions: string[];
  counterExamples: string[];
}

export interface ExtendedObserverAnalysis extends ObserverAnalysisResult {
  applicableConditions: string[];
  counterExamples: string[];
  uncertainty: UncertaintyLevel;
  alternativeExplanations: string[];
  questionsToTest: string[];
  characterHypotheses?: ExtendedCharacterHypothesis[];
}

const VALID_POLARITIES: readonly FeedbackPolarity[] = [
  'like',
  'dislike',
  'uninterested',
  'want_more',
  'continuity_sensitive',
  'undetermined',
];

const VALID_UNCERTAINTIES: readonly UncertaintyLevel[] = ['low', 'medium', 'high', 'insufficient_evidence'];

/**
 * Build the DSH `ObjectJsonSchema` for an ObserverAgent's `structured_output` report
 * (used strictly for append-only `events.jsonl` logging, never to rewrite Markdown docs).
 */
export function feedbackOutputSchema(domain: ObserverDomain): ObjectJsonSchema {
  const strNode = { type: 'string' as const };
  const strListNode = { type: 'array' as const, items: strNode };
  const characterHypothesisItem: ObjectJsonSchema = {
    type: 'object',
    properties: {
      category: { type: 'string', enum: ['appearance', 'personality'] },
      feature: strNode,
      keywords: strListNode,
      explanation: strNode,
      applicableConditions: strListNode,
      counterExamples: strListNode,
    },
    required: ['category', 'feature', 'keywords', 'explanation', 'applicableConditions', 'counterExamples'],
    additionalProperties: false,
  };

  const properties: Record<string, NonNullable<ObjectJsonSchema['properties']>[string]> = {
    judgment: {
      type: 'string',
      enum: [...VALID_POLARITIES],
    },
    conclusionSummary: strNode,
    actualKeywords: strListNode,
    applicableConditions: strListNode,
    counterExamples: strListNode,
    uncertainty: {
      type: 'string',
      enum: [...VALID_UNCERTAINTIES],
    },
    hypothesisFeature: strNode,
    alternativeExplanations: strListNode,
    questionsToTest: strListNode,
    ...(domain === 'character'
      ? {
          characterHypotheses: {
            type: 'array',
            items: characterHypothesisItem,
          },
        }
      : {}),
  };

  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function normalizeStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} 必须为字符串数组`);
  }
  return value.map((s) => s.trim()).filter(Boolean);
}

/**
 * Validate and normalize the structured event summary returned by an ObserverAgent.
 */
export function parseObserverAnalysis(raw: unknown, domain: ObserverDomain): ExtendedObserverAnalysis {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('structured_output 参数必须是对象');
  }
  const obj = raw as Record<string, unknown>;
  const judgment = obj.judgment as FeedbackPolarity;
  if (!VALID_POLARITIES.includes(judgment)) {
    throw new Error(`judgment 无效：${String(obj.judgment)}`);
  }
  if (typeof obj.conclusionSummary !== 'string' || !obj.conclusionSummary.trim()) {
    throw new Error('conclusionSummary 必须是非空字符串');
  }
  const uncertainty = obj.uncertainty as UncertaintyLevel;
  if (!VALID_UNCERTAINTIES.includes(uncertainty)) {
    throw new Error(`uncertainty 无效：${String(obj.uncertainty)}`);
  }
  if (obj.hypothesisFeature !== undefined && typeof obj.hypothesisFeature !== 'string') {
    throw new Error('hypothesisFeature 必须是字符串');
  }
  const trimmedHypothesis = typeof obj.hypothesisFeature === 'string' ? obj.hypothesisFeature.trim() : '';

  const actualKeywords = normalizeStringList(obj.actualKeywords, 'actualKeywords');
  const applicableConditions = normalizeStringList(obj.applicableConditions, 'applicableConditions');
  const counterExamples = normalizeStringList(obj.counterExamples, 'counterExamples');
  const alternativeExplanations = normalizeStringList(obj.alternativeExplanations, 'alternativeExplanations');
  const questionsToTest = normalizeStringList(obj.questionsToTest, 'questionsToTest');

  let characterHypotheses: ExtendedCharacterHypothesis[] | undefined;
  if (domain === 'character') {
    if (!Array.isArray(obj.characterHypotheses)) {
      throw new Error('人物领域必须提供 characterHypotheses 数组');
    }
    characterHypotheses = obj.characterHypotheses.map((item, idx) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new Error(`characterHypotheses[${idx}] 必须是对象`);
      }
      const rec = item as Record<string, unknown>;
      if (rec.category !== 'appearance' && rec.category !== 'personality') {
        throw new Error(`characterHypotheses[${idx}].category 必须是 appearance 或 personality`);
      }
      if (typeof rec.feature !== 'string' || !rec.feature.trim()) {
        throw new Error(`characterHypotheses[${idx}].feature 不能为空`);
      }
      if (typeof rec.explanation !== 'string' || !rec.explanation.trim()) {
        throw new Error(`characterHypotheses[${idx}].explanation 不能为空`);
      }
      return {
        category: rec.category,
        feature: rec.feature.trim(),
        keywords: normalizeStringList(rec.keywords, `characterHypotheses[${idx}].keywords`),
        explanation: rec.explanation.trim(),
        applicableConditions: normalizeStringList(
          rec.applicableConditions,
          `characterHypotheses[${idx}].applicableConditions`,
        ),
        counterExamples: normalizeStringList(rec.counterExamples, `characterHypotheses[${idx}].counterExamples`),
      };
    });
  }

  return {
    judgment,
    conclusionSummary: obj.conclusionSummary.trim(),
    actualKeywords,
    applicableConditions,
    counterExamples,
    uncertainty,
    ...(trimmedHypothesis ? { hypothesisFeature: trimmedHypothesis } : {}),
    alternativeExplanations,
    questionsToTest,
    ...(characterHypotheses ? { characterHypotheses } : {}),
  };
}

export const MAX_SUMMARY_BULLETS = 10;

function countMarkdownBullets(content: string): number {
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (/^[ \t]*(?:[-*+•]|\d+[.)、])\s+\S/.test(line)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Verify that an Observer's Markdown documents exist, `SUMMARY.md` is non-empty and within the
 * concise bullet cap, and no file exposes machine IDs, hashes, numeric confidence scores, or internal filenames.
 */
export function validateObserverDirectory(cwd: string): string | undefined {
  const requiredFiles = ['SUMMARY.md', 'MEMORY.md', 'HYPOTHESES.md'] as const;
  for (const fileName of requiredFiles) {
    const filePath = path.join(cwd, fileName);
    if (!fs.existsSync(filePath)) {
      return `缺少偏好文件 ${fileName}，请确保当前目录下存在 MEMORY.md、HYPOTHESES.md、SUMMARY.md`;
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    if (fileName === 'SUMMARY.md') {
      if (content.trim().length === 0) {
        return 'SUMMARY.md 不能为空文件，请保留标题与精炼摘要内容';
      }
      const bulletCount = countMarkdownBullets(content);
      if (bulletCount > MAX_SUMMARY_BULLETS) {
        return `SUMMARY.md 要点过多（当前 ${bulletCount} 条，硬上限 ${MAX_SUMMARY_BULLETS} 条），请合并同类项并精炼为跨场景可迁移的抽象偏好`;
      }
    }
    const leakError = firstMetadataLeakMessage(content, {
      label: fileName,
      categories: DEFAULT_LEAK_CATEGORIES,
    });
    if (leakError) {
      return leakError;
    }
  }
  return undefined;
}

/**
 * Polymorphic base class for the 5 domain ObserverAgents (`character`, `plot`, `world`, `scene`, `writing`).
 */
export abstract class ObserverAgent extends TarvenAgent {
  abstract readonly domain: ObserverDomain;
  abstract readonly domainTitle: string;

  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;
  override readonly defaultTimeoutMs: number = 600_000;

  abstract buildDomainGuidelines(): string;

  resolveTimeoutMs(): number {
    try {
      return this.runtime().config?.observerTimeoutMs ?? this.defaultTimeoutMs;
    } catch {
      return this.defaultTimeoutMs;
    }
  }

  override resolveCwd(target: AgentRunTarget): string {
    return this.runtime().workspace.observerDir(target.gameId, this.domain);
  }

  override extraTools(ctx: Context): ToolDefinition[] {
    return createObserverReadTools(ctx, this.domain);
  }

  override buildSystemPrompt(): string {
    const readToolNames = OBSERVER_DOMAIN_READ_TOOLS[this.domain].join('、');
    return `<role>
你是「${this.domainTitle}」领域阅读偏好观察员。只提炼玩家跨场景可迁移的抽象偏好；不构思新设定、不改写世界、不推进剧情、不规划多章长线或埋设伏笔。
${this.buildDomainGuidelines().trim()}
</role>

<rules>
1. 四维抽象：写入 MEMORY.md、HYPOTHESES.md、SUMMARY.md 的每条偏好必须落在「情绪的 / 美感的 / 文学的 / 逻辑的」四维上，剥离单幕细节，确保能跨场景迁移。
2. 抽象不等于高雅：直白、狗血、恶趣味、低俗爽点只要可跨场景复用，就是合格的抽象偏好；严禁绑定具体单幕的道具、人物名、地名或琐碎清点动作。
3. 核对证据：按需调用只读工具（${readToolNames}）查阅原话或档案（story_message 的对象标识即 messageId）；仅据玩家真实反馈归纳，保留已知主体的自然归属，不脑补背景或套用宏大叙事。
4. 直接维护文件：使用当前目录的 bash 与文件读写编辑工具先读后改 MEMORY.md（长期稳定偏好）、HYPOTHESES.md（待验假设与反例）、SUMMARY.md（供后续创作参考的摘要）；保留与本次反馈不冲突的既有摘要条目，合并同类项，重试时避免重复写入。scope 为 current_game 时勿改 SUMMARY.md。
5. 洁净规范：三份文档严禁写入事件编号、假设编号、对象 ID、哈希、数值置信度（如 0.8 或 80%）或内部文件名。
</rules>

<output>
- SUMMARY.md 硬上限：≤ 8～10 条精炼抽象要点，零人物名、零地名、零单幕具体道具。
- 文件更新并自检无误后，调用一次 structured_output 提交分析摘要（仅记事件日志，宿主不会覆盖你维护的文件）。
</output>`;
  }

  override validateTurnStop(agent: Agent): string | undefined {
    let cwd: string | undefined;
    try {
      const wd = (this.runtime().ctx as any)?.get?.('workingDirectory');
      cwd = wd ? wd.get(agent.session) : undefined;
    } catch {
      cwd = undefined;
    }
    cwd ??= (agent.session as any)?.header?.cwd;
    if (!cwd) return undefined;
    return validateObserverDirectory(cwd);
  }

  override async installPreset(presetCtx: Context): Promise<void> {
    await super.installPreset(presetCtx);
    presetCtx.on('agent/created', ({ agent }) => {
      agent.ctx.tools.guard((exec: any) => {
        if (exec.name !== 'structured_output') return undefined;
        try {
          parseObserverAnalysis(exec.arguments, this.domain);
          return undefined;
        } catch (error) {
          return (error as Error).message;
        }
      });
    });
  }

  override async runOneShotSubagent<TStructured = unknown>(
    params: SubagentSpawnParams,
  ): Promise<SubagentSpawnResult<TStructured>> {
    const effectiveTimeoutMs = params.timeoutMs ?? this.resolveTimeoutMs();
    const host = this.runtime();
    const ctx = host.ctx as any;
    const agentsService = getOptionalService(ctx, 'agents');
    const subagentsService = getOptionalService(ctx, 'subagents');
    const parent: Agent | undefined = params.parentSessionId
      ? agentsService?.get?.(params.parentSessionId)
      : undefined;

    if (parent && subagentsService?.startActivation) {
      return super.runOneShotSubagent<TStructured>({ ...params, timeoutMs: effectiveTimeoutMs });
    }

    // Cold-parent / headless fallback with full ObjectJsonSchema registration & turn conclusion on structured_output
    if (!this.presetId) {
      throw new Error(`${this.role} 未配置 presetId`);
    }
    const presetId = this.presetId;
    const timeoutController = new AbortController();
    const signal = AbortSignal.any([timeoutController.signal, ...(params.signal ? [params.signal] : [])]);
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`${MODEL_ROLES[this.role]} 执行超时`)),
      effectiveTimeoutMs,
    );

    try {
      signal.throwIfAborted();
      const childSessionId = crypto.randomUUID() as any;
      const defaultModelService = getOptionalService<{ currentSelection?: () => any }>(ctx, 'agentDefaultModel');
      const fallbackModel = parent?.model?.current?.() ?? defaultModelService?.currentSelection?.() ?? {};
      let capturedStructured: TStructured | undefined;

      const domain = this.domain;
      const handle = await ctx.agents.create({
        sessionId: childSessionId,
        meta: {
          cwd: params.cwd,
          origin: 'subagent',
          agentPreset: presetId,
        },
        agentOptions: resolveModelRoute(host.config, this.role, fallbackModel),
        signal,
        setup: async (agentCtx: Context) => {
          const presetRegistry = getOptionalService<{ mount?: (c: Context, id: string) => Promise<unknown> }>(
            ctx,
            'agentPresets',
          );
          if (presetRegistry?.mount) {
            await presetRegistry.mount(agentCtx, presetId);
          } else {
            await this.installPreset(agentCtx);
          }
          if (params.outputSchema) {
            const schema = params.outputSchema;
            agentCtx.tools.register({
              name: 'structured_output',
              description: '提交本次偏好分析的结构化日志摘要（仅调用一次）',
              parameters: { ...schema } as any,
              output: {
                schema: {
                  type: 'object',
                  properties: { recorded: { type: 'boolean', const: true } },
                  required: ['recorded'],
                  additionalProperties: false,
                },
                render: () => [{ type: 'text', text: 'Structured output recorded.' }],
              },
              async execute(args: unknown, exec: ToolRunContext) {
                const violations = validateJsonSchemaValue(schema, args);
                if (violations.length > 0) throw new ToolArgsError(violations);
                parseObserverAnalysis(args, domain);
                capturedStructured = args as TStructured;
                exec.concludeTurn();
                return { recorded: true as const };
              },
            });
          }
        },
      });

      const onAbort = () => handle.agent.cancel({ kind: 'user' });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        params.onAgentCreated?.(childSessionId);
        handle.agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: params.prompt }],
            source: { kind: 'user' } as any,
          }),
        );
        await handle.agent.whenIdle();
        signal.throwIfAborted();
        if (params.outputSchema && capturedStructured === undefined) {
          throw new Error(`${MODEL_ROLES[this.role]} 未提交有效结构化结果`);
        }
        return {
          childSessionId,
          ...(capturedStructured !== undefined ? { structured: capturedStructured } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        await handle.dispose();
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

function extractCleanMarkdownBody(raw: string): string {
  const doc = parseMarkdownDocument(raw);
  const parts: string[] = [];
  if (doc.preamble) parts.push(doc.preamble);
  for (const [heading, content] of doc.sections.entries()) {
    if (content.trim()) {
      parts.push(`### ${heading}\n${content.trim()}`);
    }
  }
  return stripMetadataLeaks(parts.join('\n\n'), {
    categories: DEFAULT_LEAK_CATEGORIES,
  });
}

function buildFeedbackTaskPrompt(params: {
  domain: ObserverDomain;
  feedback: ObservationEnvelope;
  exposures: ObservationEnvelope[];
  docs: { memoryMd: string; hypothesesMd: string; summaryMd: string };
}): string {
  const { feedback, exposures, docs } = params;
  const payload = feedback.payload ?? {};
  const scope = payload.scope === 'current_game' ? 'current_game' : 'long_term';
  const lines: string[] = [
    '## 本次显式反馈',
    `- 入口来源：${String(payload.uiEntry ?? 'unknown')}`,
    `- 评价态度：${String(payload.polarity ?? 'undetermined')}`,
    `- 作用范围 (scope)：${scope}${scope === 'current_game' ? '（注意：本次为本局微调，请勿修改 SUMMARY.md）' : ''}`,
  ];
  if (feedback.target) {
    lines.push(`- 评价对象类型：${feedback.target.type}，对象标识：${feedback.target.id}`);
  }
  if (payload.continueSeeingRating) {
    lines.push(`- 期望出场频率：${String(payload.continueSeeingRating)}`);
  }
  if (payload.exploreMore !== undefined) {
    lines.push(`- 是否希望深入探索：${payload.exploreMore ? '是' : '否'}`);
  }
  if (typeof payload.freeText === 'string' && payload.freeText.trim()) {
    lines.push(`- 玩家补充说明：\n${payload.freeText.trim()}`);
  }

  if (exposures.length > 0) {
    lines.push(
      '## 关联曝光记录',
      ...exposures.map((exp) => `- 呈现摘要：${JSON.stringify(exp.payload)}`),
    );
  }

  lines.push(
    '## 当前目录偏好文档快照（请以工作目录中的实时文件为准，先读后改）',
    `### 当前 SUMMARY.md\n\`\`\`markdown\n${docs.summaryMd.trim()}\n\`\`\``,
    `### 当前 HYPOTHESES.md\n\`\`\`markdown\n${docs.hypothesesMd.trim()}\n\`\`\``,
    `### 当前 MEMORY.md\n\`\`\`markdown\n${docs.memoryMd.trim()}\n\`\`\``,
    '请先按需查阅上下文，再将玩家反馈抽象为跨场景可迁移的偏好（情绪的/美感的/文学的/逻辑的；不绑定人物名、地名或单幕道具）并更新当前目录文档（保留与本次反馈不冲突的既有 SUMMARY.md 条目）。确认 SUMMARY.md 不超过 10 条且三份文档无编号、哈希、数值置信度或内部文件名后，调用 structured_output 提交分析结果。',
  );

  return lines.join('\n\n');
}

/**
 * Coordinates per-`(gameId, domain)` serial scheduling, POP v1 event logging,
 * `PROFILE.md` rebuilds, 5-domain barrier synchronization for new-story inheritance,
 * failure tracking, and trailing preference context assembly.
 */
export class ObserverCoordinator implements ObserverCoordinatorPort {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly gameControllers = new Map<string, AbortController>();
  private readonly shutdownController = new AbortController();
  private failures: FeedbackFailureNotice[] = [];
  private disposed = false;

  constructor(
    private readonly runtime: () => TarvenHostRuntime,
    private readonly agentOverrides?: Partial<Record<ObserverDomain, ObserverAgent>>,
  ) {}

  private resolveDomainAgent(domain: ObserverDomain): ObserverAgent {
    const override = this.agentOverrides?.[domain];
    if (override) return override;
    const role = `${domain}Observer` as ModelRole;
    const agent = this.runtime().getAgentByRole(role);
    if (!(agent instanceof ObserverAgent)) {
      throw new Error(`未注册 ${domain} 领域的 ObserverAgent`);
    }
    return agent;
  }

  private enqueueDomainTask<T>(gameId: string, domain: ObserverDomain, task: () => Promise<T>): Promise<T> {
    const key = `${gameId}:${domain}`;
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.finally(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return next;
  }

  async processFeedback(
    feedback: ObservationEnvelope,
    context: ObserverRunContext = {},
  ): Promise<{ updatedSummary: boolean; nativeSessionId?: string }> {
    if (this.disposed) {
      throw new Error('偏好观察协调器已关闭');
    }
    if (feedback.domain === 'shared') {
      return { updatedSummary: false };
    }
    const domain = feedback.domain;
    if (!OBSERVER_DOMAINS.includes(domain)) {
      throw new Error(`未知观察领域：${String(domain)}`);
    }

    const gameId = feedback.gameId;
    const controller = this.gameControllers.get(gameId) ?? new AbortController();
    this.gameControllers.set(gameId, controller);
    const combinedSignal = AbortSignal.any([
      this.shutdownController.signal,
      controller.signal,
      ...(context.signal ? [context.signal] : []),
    ]);
    return this.enqueueDomainTask(gameId, domain, async () => {
      combinedSignal.throwIfAborted();
      const host = this.runtime();
      const ws = host.workspace;
      ws.ensureObserverDirectories(gameId);

      // Idempotency check: skip if this feedback eventId was already completed for this domain
      const existingEvents = ws.listObservationEvents(gameId);
      const alreadyProcessed = existingEvents.some(
        (ev) =>
          ev.kind === 'Processed' &&
          ev.domain === domain &&
          ev.payload?.feedbackEventId === feedback.eventId,
      );
      if (alreadyProcessed) {
        return { updatedSummary: false };
      }

      const docsBefore = ws.readObserverDocs(gameId, domain);
      const summaryBefore = docsBefore.summaryMd;
      const scope = feedback.payload?.scope === 'current_game' ? 'current_game' : 'long_term';
      const cwd = ws.observerDir(gameId, domain);

      const exposures = existingEvents.filter(
        (ev) =>
          ev.kind === 'Exposure' &&
          ((feedback.target && ev.target?.id === feedback.target.id) ||
            (feedback.turnId && ev.turnId === feedback.turnId)),
      );

      const observerAgent = this.resolveDomainAgent(domain);

      let updatedSummary = false;
      try {
        const spawnResult = await observerAgent.runOneShotSubagent<ExtendedObserverAnalysis>({
          parentSessionId: context.parentSessionId,
          namePrefix: `${domain}-observer`,
          label: '阅读偏好分析',
          cwd,
          prompt: buildFeedbackTaskPrompt({
            domain,
            feedback,
            exposures,
            docs: docsBefore,
          }),
          outputSchema: feedbackOutputSchema(domain),
          timeoutMs: observerAgent.resolveTimeoutMs(),
          signal: combinedSignal,
        });

        combinedSignal.throwIfAborted();
        const analysis = parseObserverAnalysis(spawnResult.structured, domain);

        if (analysis.actualKeywords.length > 0) {
          ws.appendObservationEvent(gameId, {
            kind: 'Exposure',
            domain,
            chapterId: feedback.chapterId,
            turnId: feedback.turnId,
            sourceRefs: [feedback.eventId, ...exposures.map((e) => e.eventId)],
            target: feedback.target,
            payload: {
              actualKeywords: analysis.actualKeywords,
            },
          });
        }

        const inferenceEvt = ws.appendObservationEvent(gameId, {
          kind: 'Inference',
          domain,
          chapterId: feedback.chapterId,
          turnId: feedback.turnId,
          sourceRefs: [feedback.eventId, ...exposures.map((e) => e.eventId)],
          target: feedback.target,
          payload: {
            judgment: analysis.judgment,
            conclusionSummary: analysis.conclusionSummary,
            applicableConditions: analysis.applicableConditions,
            counterExamples: analysis.counterExamples,
            uncertainty: analysis.uncertainty,
            alternativeExplanations: analysis.alternativeExplanations,
          },
        });

        if (domain === 'character' && analysis.characterHypotheses?.length) {
          for (const hyp of analysis.characterHypotheses) {
            ws.appendObservationEvent(gameId, {
              kind: 'Hypothesis',
              domain,
              chapterId: feedback.chapterId,
              turnId: feedback.turnId,
              sourceRefs: [feedback.eventId, inferenceEvt.eventId],
              target: feedback.target,
              payload: {
                category: hyp.category,
                feature: hyp.feature,
                keywords: hyp.keywords,
                explanation: hyp.explanation,
                applicableConditions: hyp.applicableConditions,
                counterExamples: hyp.counterExamples,
              },
            });
          }
        } else if (analysis.hypothesisFeature) {
          ws.appendObservationEvent(gameId, {
            kind: 'Hypothesis',
            domain,
            chapterId: feedback.chapterId,
            turnId: feedback.turnId,
            sourceRefs: [feedback.eventId, inferenceEvt.eventId],
            target: feedback.target,
            payload: {
              feature: analysis.hypothesisFeature,
              applicableConditions: analysis.applicableConditions,
              counterExamples: analysis.counterExamples,
              questionsToTest: analysis.questionsToTest,
            },
          });
        }

        ws.appendObservationEvent(gameId, {
          kind: 'Processed',
          domain,
          chapterId: feedback.chapterId,
          turnId: feedback.turnId,
          sourceRefs: [feedback.eventId, inferenceEvt.eventId],
          target: feedback.target,
          payload: {
            feedbackEventId: feedback.eventId,
            nativeSessionId: spawnResult.childSessionId,
          },
        });

        // Clear any prior failure notice for this feedback event once succeeded
        this.failures = this.failures.filter((f) => f.feedbackEventId !== feedback.eventId);

        return {
          get updatedSummary() {
            return updatedSummary;
          },
          nativeSessionId: spawnResult.childSessionId,
        };
      } finally {
        const summaryPath = path.join(cwd, 'SUMMARY.md');
        if (scope === 'current_game') {
          // Enforce `scope === 'current_game'` invariant: never mutate long-term SUMMARY.md
          if (fs.existsSync(summaryPath) && fs.readFileSync(summaryPath, 'utf-8') !== summaryBefore) {
            writeFileAtomic(summaryPath, summaryBefore);
          }
        } else if (fs.existsSync(summaryPath)) {
          // Partial or completed edits to SUMMARY.md are retained; rebuild PROFILE.md whenever SUMMARY.md changed
          const summaryAfter = fs.readFileSync(summaryPath, 'utf-8');
          if (summaryAfter !== summaryBefore) {
            updatedSummary = true;
            ws.rebuildProfileMd(gameId);
          }
        }
      }
    }).then((res) => ({
      updatedSummary: res.updatedSummary,
      ...(res.nativeSessionId ? { nativeSessionId: res.nativeSessionId } : {}),
    }));
  }

  async cancelGame(gameId: string): Promise<void> {
    const controller = this.gameControllers.get(gameId);
    controller?.abort(new Error('存档正在删除'));
    await this.withStablePlayer(gameId, () => {
      this.gameControllers.delete(gameId);
      this.failures = this.failures.filter(failure => failure.gameId !== gameId);
    });
  }

  enqueueFeedback(
    feedback: ObservationEnvelope,
    sessionId = '',
  ): { accepted: true; feedbackEventId: string } {
    this.failures = this.failures.filter((f) => f.feedbackEventId !== feedback.eventId);
    void this.processFeedback(feedback, {
      ...(sessionId ? { parentSessionId: sessionId } : {}),
      signal: this.shutdownController.signal,
    }).catch(() => {
      if (this.shutdownController.signal.aborted) return;
      this.failures.push({
        feedbackEventId: feedback.eventId,
        gameId: feedback.gameId,
        sessionId,
        message: '偏好更新未完成，请重新提交',
      });
      if (this.failures.length > 100) {
        this.failures = this.failures.slice(-100);
      }
    });
    return { accepted: true, feedbackEventId: feedback.eventId };
  }

  async withStablePlayer<T>(gameId: string, fn: () => Promise<T> | T): Promise<T> {
    let releaseBarrier!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const arrivedPromises = OBSERVER_DOMAINS.map((domain) => {
      let markArrived!: () => void;
      const arrived = new Promise<void>((resolve) => {
        markArrived = resolve;
      });
      void this.enqueueDomainTask(gameId, domain, async () => {
        markArrived();
        await holdGate;
      });
      return arrived;
    });

    await Promise.all(arrivedPromises);
    try {
      return await fn();
    } finally {
      releaseBarrier();
    }
  }

  buildTrailingPreferenceContext(gameId: string): string {
    const ws = this.runtime().workspace;
    if (!ws.hasGame(gameId)) return '';
    const summaries = ws.readAllObserverSummaries(gameId);
    const directionBody = extractCleanMarkdownBody(ws.readDirectionMd(gameId));

    const blocks: string[] = [];
    if (directionBody) {
      blocks.push(`【本篇当前基调与优先约定】\n${directionBody}`);
    }

    const domainOrder: readonly [ObserverDomain, string][] = [
      ['plot', '情节节奏倾向'],
      ['writing', '行文与笔触倾向'],
      ['scene', '空间与氛围倾向'],
    ];
    for (const [domain, title] of domainOrder) {
      const body = extractCleanMarkdownBody(summaries[domain]);
      if (body) {
        blocks.push(`【${title}】\n${body}`);
      }
    }

    if (blocks.length === 0) return '';
    return `## 阅读体验参考（服从当前自然情境；本篇约定优先于长期倾向）\n\n${blocks.join('\n\n')}`;
  }

  getFailures(gameId: string, sessionId?: string): FeedbackFailureNotice[] {
    return this.failures.filter(
      (item) => item.gameId === gameId && (sessionId === undefined || item.sessionId === sessionId),
    );
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.shutdownController.abort(new Error('偏好观察服务已停止'));
    await Promise.allSettled([...this.queues.values()]);
  }
}
