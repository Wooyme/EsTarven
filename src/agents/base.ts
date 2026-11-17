import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent';
import type { ObjectJsonSchema, ToolDefinition } from '@deepseek-ai/dsh-tools';
import * as BashTool from '@deepseek-ai/dsh-tool-bash';
import * as FileTools from '@deepseek-ai/dsh-tool-fs';
import z from '@deepseek-ai/schemastery';
import {
  MODEL_ROLES,
  TONE_ROLES,
  resolveChatScenePrompt,
  resolveTonePrompt,
  type ConsultationReviewRow,
  type FeedbackFailureNotice,
  type FeedbackPolarity,
  type GamePhase,
  type ModelRole,
  type ModelRoute,
  type ModelRoutes,
  type TarvenRpcMap,
  type ToneRole,
  type ToneRoutes,
} from '../ui/remote.ts';
import type { GameWorkspace, ObservationEnvelope } from './workspace.ts';

export interface TarvenPluginConfig {
  observerTimeoutMs: number;
  workspaceDirectory: string;
  personaCapsDirectory: string;
  models: { get(): ModelRoutes };
  tones?: { get(): ToneRoutes } | ToneRoutes;
  coCreationScene?: { get(): string } | string;
}

export const Config = z.object({
  observerTimeoutMs: z.number().min(1).default(600000).description('Observer 超时毫秒数'),
  workspaceDirectory: z.string().required(),
  personaCapsDirectory: z.string().required(),
  models: z
    .object(
      Object.fromEntries(
        Object.entries(MODEL_ROLES).map(([key, label]) => [
          key,
          z
            .object({
              provider: z.string().description('DSH 中已配置的 Provider ID；留空沿用默认提供方'),
              model: z.string().description('模型 ID；留空沿用默认模型'),
            })
            .description(label),
        ]),
      ),
    )
    .default({})
    .description('各 Agent 的模型；留空时沿用当前或父会话模型')
    .volatile(),
  tones: z
    .object(
      Object.fromEntries(
        Object.entries(TONE_ROLES).map(([key, label]) => [
          key,
          z.string().description(`${label}语气（可填预设 ID 或自定义一句话语气；留空沿用默认中性语气）`),
        ]),
      ),
    )
    .default({})
    .description('开篇共创与正式叙事 Agent 的语气（Tone）配置')
    .volatile(),
  coCreationScene: z
    .string()
    .default('')
    .description('开篇共创对话场景与方式（可填场景预设 ID 如 qq-chat / reddit-thread / offline-room，或自定义一句话场景特征；留空沿用默认交谈方式）')
    .volatile(),
});

/**
 * Resolve model selection for a specific role at the call boundary without mutating persisted settings.
 */
export function resolveModelRoute(
  config: Partial<TarvenPluginConfig> | undefined,
  role: ModelRole,
  fallback: ModelRoute = {},
): AgentOptions {
  const routes: ModelRoutes = config?.models?.get?.() ?? {};
  const configured = routes[role];
  const provider = configured?.provider?.trim() || fallback.provider;
  const model = configured?.model?.trim() || fallback.model;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Resolve the concise single-sentence tone directive for `coCreation` or `story`.
 * Explicit instance `tone` override (`!== undefined`) takes precedence over `config.tones`.
 */
export function resolveAgentTone(
  config: Partial<TarvenPluginConfig> | undefined,
  role: ToneRole,
  instanceTone?: string,
): string {
  if (instanceTone !== undefined) {
    return resolveTonePrompt(instanceTone);
  }
  const rawTones = config?.tones;
  const routes: ToneRoutes =
    rawTones && typeof (rawTones as { get?: unknown }).get === 'function'
      ? ((rawTones as { get(): ToneRoutes }).get() ?? {})
      : ((rawTones as ToneRoutes | undefined) ?? {});
  return resolveTonePrompt(routes[role]);
}

/**
 * Resolve the orthogonal co-creation conversation scene & medium directive.
 * Explicit instance `instanceScene` override (`!== undefined`) takes precedence over `config.coCreationScene`.
 */
export function resolveCoCreationScene(
  config: Partial<TarvenPluginConfig> | undefined,
  instanceScene?: string,
): string {
  if (instanceScene !== undefined) {
    return resolveChatScenePrompt(instanceScene);
  }
  const rawScene = config?.coCreationScene;
  const value =
    rawScene && typeof (rawScene as { get?: unknown }).get === 'function'
      ? (rawScene as { get(): string }).get()
      : (rawScene as string | undefined);
  return resolveChatScenePrompt(value);
}

export interface SessionBinding {
  gameId: string;
  chapterId?: string;
  phase: GamePhase;
  isSummarySession?: boolean;
}

export interface AgentRunTarget {
  gameId: string;
  chapterId?: string;
  reviewId?: string;
  sessionId?: string;
  parentSessionId?: string;
}

export interface ObserverRunContext {
  parentSessionId?: string;
  signal?: AbortSignal;
}

export interface CharacterHypothesisItem {
  category: 'appearance' | 'personality';
  feature: string;
  keywords: string[];
  explanation: string;
}

export interface ObserverAnalysisResult {
  judgment: FeedbackPolarity;
  conclusionSummary: string;
  actualKeywords: string[];
  hypothesisFeature?: string;
  characterHypotheses?: CharacterHypothesisItem[];
}

export interface ObserverCoordinatorPort {
  processFeedback(
    feedback: ObservationEnvelope,
    context?: ObserverRunContext,
  ): Promise<{ updatedSummary: boolean; nativeSessionId?: string }>;
  enqueueFeedback(
    feedback: ObservationEnvelope,
    sessionId?: string,
  ): { accepted: true; feedbackEventId: string };
  withStablePlayer<T>(gameId: string, fn: () => Promise<T> | T): Promise<T>;
  buildTrailingPreferenceContext(gameId: string): string;
  getFailures(gameId: string, sessionId?: string): FeedbackFailureNotice[];
  dispose(): Promise<void> | void;
}

export interface ConsultationReviewGatePort {
  runCharacterReview(params: {
    gameId: string;
    chapterId: string;
    parentSessionId: string;
    callId: string;
    worldContext: string;
    roleInStory: string;
    subjectId?: string;
    constraints?: string;
    operationSeq?: number;
    signal: AbortSignal;
  }): Promise<unknown>;
  runSceneReview(params: {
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
  }): Promise<unknown>;
  state(sessionId: string): ConsultationReviewRow[];
  decide(input: TarvenRpcMap['consultationsDecide']['input']): Promise<ConsultationReviewRow>;
  dispose(): void;
}

export interface TarvenHostRuntime {
  readonly ctx: Context;
  readonly config: TarvenPluginConfig;
  readonly workspace: GameWorkspace;
  readonly observers: ObserverCoordinatorPort;
  readonly reviews: ConsultationReviewGatePort;
  resolveSession(sessionId: string): SessionBinding;
  tryResolveSession(sessionId: string): SessionBinding | undefined;
  getAgentByRole(role: ModelRole): TarvenAgent;
  scheduleFlowObserverTimeout?(params: {
    gameId: string;
    chapterId: string;
    sessionId?: string;
  }): Promise<unknown> | void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tarven: TarvenHostRuntime;
  }
}

export const BUILTIN_WORKSPACE_TOOL_NAMES = ['bash', 'read', 'write', 'edit', 'apply_patch'] as const;

/**
 * Safely resolve a service from either a real Cordis `Context` (`ctx.get(key)`) or a unit-test own property
 * without triggering Cordis's un-injected property proxy throw.
 */
export function getOptionalService<T = any>(ctx: unknown, key: string): T | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (Object.hasOwn(ctx, key)) return (ctx as Record<string, T>)[key];
  const maybeGet = (ctx as { get?: (name: string) => T | undefined }).get;
  return typeof maybeGet === 'function' ? maybeGet.call(ctx, key) : undefined;
}

export interface SubagentSpawnParams {
  parentSessionId?: string;
  namePrefix: string;
  label: string;
  cwd: string;
  prompt: string;
  outputSchema?: ObjectJsonSchema;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAgentCreated?: (agentId: string) => void;
}

export interface SubagentSpawnResult<TStructured = unknown> {
  childSessionId: string;
  structured?: TStructured;
}

/**
 * First-class polymorphic Agent base class.
 *
 * Subclasses declare their model role, sandbox/workspace policy, dedicated `cwd`,
 * prompt/context builders, cross-agent `extraTools`, and optional turn-stop validation.
 */
export abstract class TarvenAgent {
  abstract readonly role: ModelRole;
  abstract readonly presetId?: string;
  abstract readonly useBuiltinWorkspaceTools: boolean;
  abstract readonly sandboxMode: 'read-only' | 'workspace-write';
  readonly defaultTimeoutMs: number = 180_000;
  readonly maxValidationRetries: number = 3;

  constructor(protected readonly runtime: () => TarvenHostRuntime) {}

  abstract resolveCwd(target: AgentRunTarget): string;
  abstract buildSystemPrompt(target?: AgentRunTarget): string;

  buildRuntimeContext(_target: AgentRunTarget): string {
    return '';
  }

  extraTools(_ctx: Context): ToolDefinition[] {
    return [];
  }

  /**
   * Optional validation hook run at `agent/turn-stopping`.
   * Return an actionable Chinese error message to steer the agent to fix its output before finishing,
   * or `undefined` when valid.
   */
  validateTurnStop?(_agent: Agent): Promise<string | undefined> | string | undefined;

  /**
   * Restrict visible inherited tools on an agent scope so ONLY allowed built-in workspace tools
   * and this agent's `extraTools` remain exposed to the model.
   */
  protected applyToolMask(ctx: Context, agent: Agent, extraToolNames: readonly string[]): () => void {
    const allowed = new Set<string>(extraToolNames);
    if (this.useBuiltinWorkspaceTools) {
      for (const name of BUILTIN_WORKSPACE_TOOL_NAMES) allowed.add(name);
    }
    const visibleInherited = ctx.tools
      .definitions(agent)
      .map((def) => def.name)
      .filter((name) => name !== 'run_code' && name !== 'structured_output' && !allowed.has(name));

    const disposers: (() => void)[] = [];
    if (visibleInherited.length > 0) {
      disposers.push(agent.ctx.tools.restrict({ deny: visibleInherited }));
    }
    disposers.push(
      agent.ctx.tools.guard((exec: any) => {
        const requestedMode = exec.arguments?.sandbox_permissions;
        if (requestedMode && requestedMode !== this.sandboxMode) {
          return `${MODEL_ROLES[this.role]} 不允许升级沙箱权限`;
        }
        return undefined;
      }),
    );
    return () => {
      for (const dispose of disposers) dispose();
    };
  }

  /**
   * Attach turn-stop validation steering (bounded by `maxValidationRetries` per turn).
   */
  protected installTurnValidation(agent: Agent): void {
    if (!this.validateTurnStop) return;
    let lastTurn = -1;
    let retriesInTurn = 0;
    agent.ctx.on('agent/turn-stopping', async ({ turn }) => {
      if (turn !== lastTurn) {
        lastTurn = turn;
        retriesInTurn = 0;
      }
      if (retriesInTurn >= this.maxValidationRetries) return;
      const problem = await this.validateTurnStop!(agent);
      if (!problem) return;
      retriesInTurn += 1;
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: `校验未通过，请先修正后再结束本轮：\n${problem}` }],
          source: { kind: 'tarven-validation' } as any,
        }),
      );
    });
  }

  /**
   * Install this agent's capabilities inside a dedicated DSH `@deepseek-ai/dsh-agent-preset` scope.
   */
  async installPreset(presetCtx: Context): Promise<void> {
    if (this.useBuiltinWorkspaceTools) {
      await presetCtx.plugin(BashTool, { enableRunInBackground: false, promoteOnTimeout: false });
      await presetCtx.plugin(FileTools, { readImage: false, applyPatch: true });
    }
    const extra = this.extraTools(presetCtx);
    for (const def of extra) {
      presetCtx.tools.register(def);
    }
    const extraNames = extra.map((d) => d.name);

    presetCtx.systemPrompt.suppressRuntimeContext();
    presetCtx.systemPrompt.section({
      name: `tarven-preset-${this.role}`,
      order: 0,
      complete: true,
      interpolate: false,
      text: () => this.buildSystemPrompt(),
    });

    presetCtx.on('agent/created', ({ agent }) => {
      (agent.session as any).append('sandbox/mode', { mode: this.sandboxMode });
      this.applyToolMask(presetCtx, agent, extraNames);
      this.installTurnValidation(agent);
    });
  }

  /**
   * Configure a top-level chat `Agent` (`CoCreationAgent` or `StoryAgent`) once bound to a game/chapter.
   */
  async configureTopLevelSession(ctx: Context, agent: Agent, target: AgentRunTarget): Promise<() => void> {
    const cwd = this.resolveCwd(target);
    const workingDirService = getOptionalService(ctx, 'workingDirectory');
    if (workingDirService?.set) {
      await workingDirService.set(agent, cwd).catch(() => undefined);
    }
    (agent.session as any).append('sandbox/mode', { mode: this.sandboxMode });
    const extraNames = this.extraTools(ctx).map((d) => d.name);
    const unmask = this.applyToolMask(ctx, agent, extraNames);
    this.installTurnValidation(agent);
    return unmask;
  }

  /**
   * Spawn a one-shot managed subagent execution with dedicated `cwd`, timeout, and clean disposal.
   * Uses `ctx.subagents.startActivation` when `parentSessionId` resolves to a live `Agent`,
   * and falls back cleanly to `ctx.agents.create` + `agentPresets.mount` when no live parent is open.
   */
  async runOneShotSubagent<TStructured = unknown>(
    params: SubagentSpawnParams,
  ): Promise<SubagentSpawnResult<TStructured>> {
    if (!this.presetId) {
      throw new Error(`${this.role} 未配置 presetId，无法作为预设子任务启动`);
    }
    const host = this.runtime();
    const ctx = host.ctx as any;
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const timeoutController = new AbortController();
    const signals = [timeoutController.signal, ...(params.signal ? [params.signal] : [])];
    const signal = AbortSignal.any(signals);
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`${MODEL_ROLES[this.role]} 执行超时`)),
      timeoutMs,
    );

    const parent: Agent | undefined = params.parentSessionId ? ctx.agents?.get(params.parentSessionId) : undefined;

    try {
      signal.throwIfAborted();
      if (parent && ctx.subagents) {
        let activation: SubagentActivation | undefined;
        let disposal: Promise<void> | undefined;
        const cancel = () => {
          if (!activation) return;
          disposal ??= activation.dispose();
          void disposal.catch(() => undefined);
        };
        try {
          const fallbackModel = parent.model?.current?.() ?? ctx.agentDefaultModel?.currentSelection?.() ?? {};
          const started: SubagentActivation = await ctx.subagents.startActivation({
            provider: 'spawn',
            parent,
            name: `${params.namePrefix}-${crypto.randomUUID().slice(0, 8)}`,
            label: params.label,
            cwd: params.cwd,
            agentPreset: this.presetId,
            agentOptions: resolveModelRoute(host.config, this.role, fallbackModel),
            prompt: [{ type: 'text', text: params.prompt }],
            ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
            delivery: 'caller',
            signal,
          });
          activation = started;
          params.onAgentCreated?.(started.childId);
          signal.addEventListener('abort', cancel, { once: true });
          if (signal.aborted) cancel();
          const result = await started.result;
          signal.throwIfAborted();
          if (result.stopReason !== 'completed') {
            throw new Error(
              `${MODEL_ROLES[this.role]} 未正常完成${result.diagnostic ? `：${result.diagnostic}` : ''}`,
            );
          }
          if (params.outputSchema && result.structured === undefined) {
            throw new Error(`${MODEL_ROLES[this.role]} 未提交有效结构化结果`);
          }
          return {
            childSessionId: started.childId,
            ...(result.structured !== undefined ? { structured: result.structured as TStructured } : {}),
          };
        } finally {
          signal.removeEventListener('abort', cancel);
          if (activation) {
            await (disposal ?? activation.dispose());
          }
        }
      }

      // Cold-parent fallback: create standalone scoped subagent directly via `ctx.agents.create`
      const childSessionId = crypto.randomUUID() as any;
      const fallbackModel = ctx.agentDefaultModel?.currentSelection?.() ?? {};
      let capturedStructured: TStructured | undefined;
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
          const presetRegistry = getOptionalService(ctx, 'agentPresets');
          if (presetRegistry?.mount) {
            await presetRegistry.mount(agentCtx, this.presetId);
          } else {
            await this.installPreset(agentCtx);
          }
          if (params.outputSchema) {
            agentCtx.tools.register({
              name: 'structured_output',
              description: '提交结构化分析结果',
              parameters: (params.outputSchema.properties ?? {}) as any,
              output: {
                schema: { type: 'string' },
                render: (_a: unknown, v: string) => [{ type: 'text', text: v }],
              },
              async execute(args: unknown) {
                capturedStructured = args as TStructured;
                return '已记录';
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
