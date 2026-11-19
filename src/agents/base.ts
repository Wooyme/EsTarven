import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent';
import {
  ToolArgsError,
  validateJsonSchemaValue,
  type ObjectJsonSchema,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools';
import * as BashTool from '@deepseek-ai/dsh-tool-bash';
import * as FileTools from '@deepseek-ai/dsh-tool-fs';
import z from '@deepseek-ai/schemastery';
import {
  MODEL_ROLES,
  type FeedbackFailureNotice,
  type FeedbackPolarity,
  type GamePhase,
  type ModelRole,
  type ModelRoute,
  type ModelRoutes,
} from '../ui/remote.ts';
import { STORY_PRESET_IDS, type StoryPresetId } from './story/presets.ts';
import type { GameWorkspace, ObservationEnvelope } from './workspace.ts';

export interface TavernPluginConfig {
  observerTimeoutMs: number;
  decisionModel?: string;
  decisionTimeoutMs?: number;
  workspaceDirectory: string;
  personaCapsDirectory: string;
  storyPreset: { get(): StoryPresetId };
  models: { get(): ModelRoutes };
}

export const Config = z.object({
  observerTimeoutMs: z.number().min(1).default(600000).description('Observer 超时毫秒数'),
  decisionModel: z
    .string()
    .default('google/gemini-decision-1')
    .description('OpenRouter Decisions API 默认决策模型 ID'),
  decisionTimeoutMs: z
    .number()
    .min(500)
    .default(10000)
    .description('决策判定模型超时毫秒数'),
  workspaceDirectory: z.string().required(),
  personaCapsDirectory: z.string().required(),
  storyPreset: z
    .union([
      z.const(STORY_PRESET_IDS[0]),
      z.const(STORY_PRESET_IDS[1]),
      z.const(STORY_PRESET_IDS[2]),
      z.const(STORY_PRESET_IDS[3]),
    ])
    .default(STORY_PRESET_IDS[0])
    .description('叙述预设。全年龄：AI助手、搭子。成人向：AI助手、成熟姐姐。保存后从下一轮对话生效。')
    .volatile(),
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
});

/**
 * Resolve model selection for a specific role at the call boundary without mutating persisted settings.
 */
export function resolveModelRoute(
  config: Partial<TavernPluginConfig> | undefined,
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
  cancelGame?(gameId: string): Promise<void>;
  buildTrailingPreferenceContext(gameId: string): string;
  getFailures(gameId: string, sessionId?: string): FeedbackFailureNotice[];
  dispose(): Promise<void> | void;
}

export interface TavernHostRuntime {
  readonly ctx: Context;
  readonly config: TavernPluginConfig;
  readonly workspace: GameWorkspace;
  readonly observers: ObserverCoordinatorPort;
  resolveSession(sessionId: string): SessionBinding;
  tryResolveSession(sessionId: string): SessionBinding | undefined;
  getAgentByRole(role: ModelRole): TavernAgent;
  onPlayerInput?(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
  }): Promise<void> | void;
  onAgentOutput?(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    playerInput: string;
    assistantText: string;
    latestSeq: number;
    advancedFlowInTurn: boolean;
  }): Promise<void> | void;
  peekStoryMicroAnchor?(gameId: string, chapterId: string): string | undefined;
  clearStoryMicroAnchor?(gameId: string, chapterId: string): void;
  onChapterArchived?(gameId: string, chapterId: string, summaryHint?: string): Promise<void> | void;
  scheduleFlowObserverTimeout?(params: {
    gameId: string;
    chapterId: string;
    sessionId?: string;
  }): Promise<unknown> | void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tavern: TavernHostRuntime;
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

/** One preset agent run: a prompt executed once inside a dedicated `cwd`. */
export interface PresetRun {
  cwd: string;
  label: string;
  prompt: string;
  /**
   * Present: the run is a `ctx.subagents.startActivation` child of this live agent
   * (`delivery: 'caller'`), listed in its subagent catalog without notifying its model.
   * Absent: the run is a standalone background session created with `ctx.agents.create`,
   * for work that has no open session to attach to.
   */
  parent?: Agent;
  /** Structured result the run must submit through `structured_output`. */
  outputSchema?: ObjectJsonSchema;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PresetRunResult<S> {
  childSessionId: string;
  structured?: S;
}

/**
 * First-class polymorphic Agent base class.
 *
 * Subclasses declare their model role, sandbox/workspace policy, dedicated `cwd`,
 * prompt/context builders, cross-agent `extraTools`, and optional turn-stop validation.
 */
export abstract class TavernAgent {
  abstract readonly role: ModelRole;
  abstract readonly presetId?: string;
  abstract readonly useBuiltinWorkspaceTools: boolean;
  abstract readonly sandboxMode: 'read-only' | 'workspace-write';
  readonly defaultTimeoutMs: number = 180_000;
  readonly maxValidationRetries: number = 3;

  constructor(protected readonly runtime: () => TavernHostRuntime) {}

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
   * Optional domain check for `structured_output` arguments; throw an actionable message to reject them.
   */
  validateStructuredOutput?(args: unknown): void;

  /** The live agent of `sessionId`, if that session is currently open. */
  liveAgent(sessionId: string | undefined): Agent | undefined {
    return sessionId ? (this.runtime().ctx as any).agents.get(sessionId) : undefined;
  }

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
          source: { kind: 'tavern-validation' } as any,
        }),
      );
    });
  }

  /**
   * Reject `structured_output` calls that fail `validateStructuredOutput`, so the model corrects them.
   */
  private installStructuredOutputGuard(agent: Agent): void {
    if (!this.validateStructuredOutput) return;
    agent.ctx.tools.guard((exec: any) => {
      if (exec.name !== 'structured_output') return undefined;
      try {
        this.validateStructuredOutput!(exec.arguments);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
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
      name: `tavern-preset-${this.role}`,
      order: 0,
      complete: true,
      interpolate: false,
      text: () => this.buildSystemPrompt(),
    });

    presetCtx.on('agent/created', ({ agent }) => {
      (agent.session as any).append('sandbox/mode', { mode: this.sandboxMode });
      this.applyToolMask(presetCtx, agent, extraNames);
      this.installTurnValidation(agent);
      this.installStructuredOutputGuard(agent);
    });
  }

  /**
   * Configure a top-level chat `Agent` (`CoCreationAgent` or `StoryAgent`) once bound to a game/chapter.
   */
  async configureTopLevelSession(ctx: Context, agent: Agent, target: AgentRunTarget): Promise<() => void> {
    await (ctx as any).workingDirectory.set(agent, this.resolveCwd(target));
    (agent.session as any).append('sandbox/mode', { mode: this.sandboxMode });
    const extraNames = this.extraTools(ctx).map((d) => d.name);
    const unmask = this.applyToolMask(ctx, agent, extraNames);
    this.installTurnValidation(agent);
    return unmask;
  }

  /**
   * Run this agent's preset once and await its completion (see {@link PresetRun.parent}
   * for the two placement modes).
   */
  async runPreset<S = unknown>(run: PresetRun): Promise<PresetRunResult<S>> {
    const presetId = this.presetId;
    if (!presetId) {
      throw new Error(`${this.role} 未配置 presetId，无法作为预设子任务启动`);
    }
    const host = this.runtime();
    const ctx = host.ctx as any;
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error(`${MODEL_ROLES[this.role]} 执行超时`)),
      run.timeoutMs ?? this.defaultTimeoutMs,
    );
    const signal = run.signal ? AbortSignal.any([timeout.signal, run.signal]) : timeout.signal;
    const agentOptions = resolveModelRoute(
      host.config,
      this.role,
      run.parent?.model.current() ?? ctx.agentDefaultModel.currentSelection(),
    );

    try {
      signal.throwIfAborted();
      return run.parent
        ? await this.runAsSubagent<S>(run, run.parent, presetId, agentOptions, signal)
        : await this.runStandalone<S>(run, presetId, agentOptions, signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runAsSubagent<S>(
    run: PresetRun,
    parent: Agent,
    presetId: string,
    agentOptions: AgentOptions,
    signal: AbortSignal,
  ): Promise<PresetRunResult<S>> {
    const activation: SubagentActivation = await (this.runtime().ctx as any).subagents.startActivation({
      provider: 'spawn',
      parent,
      name: `${presetId.replace(/^tavern-/, '')}-${crypto.randomUUID().slice(0, 8)}`,
      label: run.label,
      cwd: run.cwd,
      agentPreset: presetId,
      agentOptions,
      prompt: [{ type: 'text', text: run.prompt }],
      ...(run.outputSchema ? { outputSchema: run.outputSchema } : {}),
      delivery: 'caller',
      signal,
    });
    let disposal: Promise<void> | undefined;
    const dispose = () => (disposal ??= activation.dispose());
    const cancel = () => void dispose().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      const result = await activation.result;
      signal.throwIfAborted();
      if (result.stopReason !== 'completed') {
        throw new Error(
          `${MODEL_ROLES[this.role]} 未正常完成${result.diagnostic ? `：${result.diagnostic}` : ''}`,
        );
      }
      if (run.outputSchema && result.structured === undefined) {
        throw new Error(`${MODEL_ROLES[this.role]} 未提交有效结构化结果`);
      }
      return {
        childSessionId: activation.childId,
        ...(result.structured !== undefined ? { structured: result.structured as S } : {}),
      };
    } finally {
      signal.removeEventListener('abort', cancel);
      await dispose();
    }
  }

  private async runStandalone<S>(
    run: PresetRun,
    presetId: string,
    agentOptions: AgentOptions,
    signal: AbortSignal,
  ): Promise<PresetRunResult<S>> {
    const ctx = this.runtime().ctx as any;
    const childSessionId = crypto.randomUUID();
    let structured: S | undefined;
    const handle = await ctx.agents.create({
      sessionId: childSessionId,
      meta: { cwd: run.cwd, origin: 'subagent', agentPreset: presetId },
      agentOptions,
      signal,
      setup: async (agentCtx: Context) => {
        await ctx.agentPresets.mount(agentCtx, presetId);
        if (!run.outputSchema) return;
        const schema = run.outputSchema;
        const validate = this.validateStructuredOutput?.bind(this);
        agentCtx.tools.register({
          name: 'structured_output',
          description: '提交本次任务的结构化结果（仅调用一次）',
          parameters: { ...schema } as any,
          output: {
            schema: { type: 'string' },
            render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
          },
          async execute(args: unknown, exec: ToolRunContext) {
            const violations = validateJsonSchemaValue(schema, args);
            if (violations.length > 0) throw new ToolArgsError(violations);
            validate?.(args);
            structured = args as S;
            exec.concludeTurn();
            return '已记录';
          },
        });
      },
    });

    const onAbort = () => handle.agent.cancel({ kind: 'user' });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      handle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: run.prompt }],
          source: { kind: 'user' } as any,
        }),
      );
      await handle.agent.whenIdle();
      signal.throwIfAborted();
      if (run.outputSchema && structured === undefined) {
        throw new Error(`${MODEL_ROLES[this.role]} 未提交有效结构化结果`);
      }
      return { childSessionId, ...(structured !== undefined ? { structured } : {}) };
    } finally {
      signal.removeEventListener('abort', onAbort);
      await handle.dispose();
    }
  }
}
