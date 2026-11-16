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

const MACHINE_ID_PATTERN = /\b(?:evt|hyp|obs|turn|msg|char|subj|scene|ch)-[A-Za-z0-9_-]{3,}\b/i;
const HASH_SIGNATURE_PATTERN = /\b(?:sha256|sha1|hash)\s*[:=]\s*[0-9a-f]{6,}\b|\b[0-9a-f]{24,64}\b/i;
const CONFIDENCE_SCORE_PATTERN =
  /(?:置信度|把握度|confidence)\s*[:：=]?\s*(?:\d+(?:\.\d+)?%?)|(?:\b0\.\d{2,}\b|\b\d{1,3}%\b)\s*(?:置信度|把握度|confidence)/i;
const INTERNAL_FILENAME_PATTERN = /\b(?:PROFILE|MEMORY|HYPOTHESES|SUMMARY|DIRECTION|AGENT)\.md\b|events\.jsonl/i;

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

/**
 * Verify that an Observer's Markdown documents exist, `SUMMARY.md` is non-empty,
 * and no file exposes machine IDs, hashes, numeric confidence scores, or internal filenames.
 */
export function validateObserverDirectory(cwd: string): string | undefined {
  const requiredFiles = ['SUMMARY.md', 'MEMORY.md', 'HYPOTHESES.md'] as const;
  for (const fileName of requiredFiles) {
    const filePath = path.join(cwd, fileName);
    if (!fs.existsSync(filePath)) {
      return `缺少偏好文件 ${fileName}，请确保当前目录下存在 MEMORY.md、HYPOTHESES.md、SUMMARY.md`;
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    if (fileName === 'SUMMARY.md' && content.trim().length === 0) {
      return 'SUMMARY.md 不能为空文件，请保留标题与精炼摘要内容';
    }
    const idMatch = MACHINE_ID_PATTERN.exec(content);
    if (idMatch) {
      return `${fileName} 中包含内部机器编号 "${idMatch[0]}"，请改用自然语言描述，删除所有事件/假设/对象编号`;
    }
    const hashMatch = HASH_SIGNATURE_PATTERN.exec(content);
    if (hashMatch) {
      return `${fileName} 中包含哈希或机器签名 "${hashMatch[0]}"，请移除`;
    }
    const confMatch = CONFIDENCE_SCORE_PATTERN.exec(content);
    if (confMatch) {
      return `${fileName} 中包含数值置信度 "${confMatch[0]}"，请改用自然语言条件与强弱表述，不要写数值分数`;
    }
    const fileRefMatch = INTERNAL_FILENAME_PATTERN.exec(content);
    if (fileRefMatch) {
      return `${fileName} 中引用了内部文件名 "${fileRefMatch[0]}"，请移除内部文件名`;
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
    return [
      `你是负责「${this.domainTitle}」领域的阅读偏好观察员。`,
      this.buildDomainGuidelines().trim(),
      `## 工作边界与文件维护规范
1. 本次仅分析玩家在本领域提交的显式反馈；不构思新设定、不改写故事世界、不推进剧情。
2. 可按需调用只读工具（${readToolNames}）查阅当前篇章的消息快照或对应设定资料。评价对象为 story_message 时，messageId 即其对象 ID；设定资料反映当前状态，分析玩家感受时以实际曝光与玩家原话为准。
3. 保留证据中已知人物、店铺、群体或其他具体主体的自然归属语境；情况不明时保持留白，绝不自行编造背景或套用宏大阵营叙事。
4. 不要求、不建议任何多章节长线规划或埋设伏笔；偏好结论聚焦当下情境体验、具体条件、反例与适用语境。
5. 使用当前工作目录下的 bash、read、write、edit、apply_patch 工具直接维护 MEMORY.md（精炼长期结论）、HYPOTHESES.md（待验证假设与反证）、SUMMARY.md（供后续创作参考的简短摘要）。
   - 先读取现有文件再修改，保留与本次反馈无关的有效经验，合并同类项并精炼篇幅，避免无限追加；若是重试运行，请核对现有内容避免重复写入。
   - 若本次反馈的 scope 为 current_game（仅限本局调整），请只记录或校准参考假设，不要修改 SUMMARY.md。
   - 三份 Markdown 文档严禁写入任何事件编号（如 evt-...）、假设编号（如 hyp-...）、对象 ID、哈希值、数值化置信度（如 0.8 或 80%）或内部文件名（如 MEMORY.md、SUMMARY.md、PROFILE.md）。
6. 完成文件检查与更新后，调用一次 structured_output 提交本次分析摘要（仅用于追加事件日志，宿主不会用返回值覆盖你维护的 Markdown 文件）。`,
    ].join('\n\n');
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
    const parent: Agent | undefined = params.parentSessionId ? ctx.agents?.get?.(params.parentSessionId) : undefined;

    if (parent && ctx.subagents) {
      return super.runOneShotSubagent<TStructured>({ ...params, timeoutMs: effectiveTimeoutMs });
    }

    // Cold-parent execution with full ObjectJsonSchema registration & turn conclusion on structured_output
    if (!this.presetId) {
      throw new Error(`${this.role} 未配置 presetId`);
    }
    const timeoutController = new AbortController();
    const signal = AbortSignal.any([timeoutController.signal, ...(params.signal ? [params.signal] : [])]);
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`${MODEL_ROLES[this.role]} 执行超时`)),
      effectiveTimeoutMs,
    );

    try {
      signal.throwIfAborted();
      const childSessionId = crypto.randomUUID() as any;
      const fallbackModel = ctx.agentDefaultModel?.currentSelection?.() ?? {};
      let capturedStructured: TStructured | undefined;

      const domain = this.domain;
      const handle = await ctx.agents.create({
        sessionId: childSessionId,
        meta: {
          cwd: params.cwd,
          origin: 'subagent',
          agentPreset: this.presetId,
          ...(params.parentSessionId ? { parentSession: params.parentSessionId } : {}),
        },
        agentOptions: resolveModelRoute(host.config, this.role, fallbackModel),
        signal,
        setup: async (agentCtx: Context) => {
          if (ctx.agentPresets) {
            await ctx.agentPresets.mount(agentCtx, this.presetId);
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
  return parts
    .join('\n\n')
    .replace(INTERNAL_FILENAME_PATTERN, '')
    .replace(MACHINE_ID_PATTERN, '')
    .trim();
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
    '请先使用工具按需查阅上下文并更新当前目录下的偏好文档，确认无编号、无哈希、无数值置信度后，调用 structured_output 提交分析结果。',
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

    return this.enqueueDomainTask(feedback.gameId, domain, async () => {
      const host = this.runtime();
      const ws = host.workspace;
      const gameId = feedback.gameId;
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
      const combinedSignal = context.signal
        ? AbortSignal.any([context.signal, this.shutdownController.signal])
        : this.shutdownController.signal;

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
