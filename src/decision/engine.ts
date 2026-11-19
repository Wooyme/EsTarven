import {
  LlmJsonDecisionDriver,
  type LlmJsonDecisionDriverOptions,
} from './llm-driver.ts';
import {
  OpenRouterDecisionsDriver,
  type OpenRouterDecisionsDriverOptions,
} from './openrouter-driver.ts';
import type {
  DecisionBatchResult,
  DecisionContext,
  DecisionDriver,
  DecisionErrorRecord,
  DecisionEvaluationResult,
  DecisionHook,
  DecisionLogger,
  DecisionMode,
  DecisionQuestion,
  DecisionQuestionKind,
  DecisionSpec,
  DecisionSpecOutcome,
  DecisionStateField,
  DecisionThreshold,
  DecisionVerdict,
} from './types.ts';

export interface DecisionEngineOptions {
  primaryDriver?: DecisionDriver;
  fallbackDriver?: DecisionDriver;
  /** Optional explicit driver chain in priority order (overrides `primaryDriver` / `fallbackDriver`). */
  drivers?: DecisionDriver[];
  logger?: DecisionLogger;
  onError?: (
    error: unknown,
    detail: {
      phase: DecisionErrorRecord['phase'];
      specId?: string;
      driver?: string;
    },
  ) => void;
  /** Maximum retained error records for inspection. Defaults to `50`. */
  maxErrorHistory?: number;
}

export interface DecisionEvaluateOptions {
  /** Optionally restrict evaluation to only `'async'` or `'blocking'` rules on this hook. */
  mode?: DecisionMode;
}

export function passesDecisionThreshold(
  verdict: DecisionVerdict,
  threshold?: DecisionThreshold,
): boolean {
  if (!threshold) return true;

  if (threshold.minConfidence !== undefined && verdict.confidence < threshold.minConfidence) {
    return false;
  }

  if (verdict.type === 'noul') {
    if (threshold.minProb !== undefined && verdict.noul < threshold.minProb) {
      return false;
    }
    return true;
  }

  if (verdict.type === 'choice') {
    if (threshold.minProb !== undefined && verdict.probability < threshold.minProb) {
      return false;
    }
    return true;
  }

  if (verdict.type === 'score') {
    if (threshold.minScore !== undefined && verdict.score < threshold.minScore) {
      return false;
    }
    if (
      threshold.minProb !== undefined
      && verdict.probabilities.length > 0
      && Math.max(...verdict.probabilities) < threshold.minProb
    ) {
      return false;
    }
    return true;
  }

  return true;
}

function readStateField(ctx: DecisionContext, field: DecisionStateField): unknown {
  switch (field) {
    case 'playerInput':
      return ctx.playerInput;
    case 'agentOutput':
      return ctx.agentOutput;
    case 'recentTurns':
      return ctx.recentTurns;
    case 'activeDirection':
      return ctx.activeDirection;
    case 'activeFlow':
      return ctx.activeFlow;
    case 'characters':
      return ctx.characters;
    case 'writingPrefs':
      return ctx.writingPrefs;
    default:
      return ctx.extraState?.[field];
  }
}

function buildUnionState(
  specs: ReadonlyArray<DecisionSpec>,
  ctx: DecisionContext,
): Record<string, unknown> {
  const fields = new Set<DecisionStateField>();
  for (const spec of specs) {
    for (const field of spec.stateFields) {
      fields.add(field);
    }
  }

  const state: Record<string, unknown> = {};
  for (const field of fields) {
    const value = readStateField(ctx, field);
    if (value !== undefined && value !== null) {
      state[field] = value;
    }
  }
  return state;
}

function resolveScopeKey(ctx: DecisionContext): string {
  if (ctx.scopeKey) return ctx.scopeKey;
  if (ctx.gameId) return `${ctx.gameId}:${ctx.chapterId ?? 'default'}`;
  if (ctx.sessionId) return ctx.sessionId;
  return 'default';
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Extensible, declarative Decision Layer engine.
 *
 * Pure classification/validation/routing over two hook points (`onPlayerInput`, `onAgentOutput`).
 * Batches all active rules on a hook into a SINGLE driver request with a minimal union `state`,
 * enforces calibrated thresholds and cooldowns, and NEVER throws uncaught errors into Story turns.
 */
export class DecisionEngine {
  private readonly drivers: DecisionDriver[];
  private readonly specs = new Map<string, DecisionSpec>();
  private readonly cooldowns = new Map<string, Map<string, number>>();
  private readonly implicitTurns = new Map<string, number>();
  private readonly logger?: DecisionLogger;
  private readonly onError?: DecisionEngineOptions['onError'];
  private readonly maxErrorHistory: number;
  private readonly errorHistory: DecisionErrorRecord[] = [];

  constructor(options: DecisionEngineOptions = {}) {
    if (options.drivers) {
      this.drivers = [...options.drivers];
    } else {
      this.drivers = [
        ...(options.primaryDriver ? [options.primaryDriver] : []),
        ...(options.fallbackDriver ? [options.fallbackDriver] : []),
      ];
    }
    this.logger = options.logger;
    this.onError = options.onError;
    this.maxErrorHistory = options.maxErrorHistory ?? 50;
  }

  /**
   * Register a declarative decision rule. Returns an unregister function.
   * Re-registering an existing `id` replaces the previous rule cleanly.
   */
  register<TKind extends DecisionQuestionKind = DecisionQuestionKind>(
    spec: DecisionSpec<TKind>,
  ): () => void {
    this.specs.set(spec.id, spec as unknown as DecisionSpec);
    return () => {
      if (this.specs.get(spec.id) === (spec as unknown as DecisionSpec)) {
        this.specs.delete(spec.id);
      }
    };
  }

  unregister(id: string): boolean {
    return this.specs.delete(id);
  }

  getSpecs(hook?: DecisionHook): readonly DecisionSpec[] {
    const all = Array.from(this.specs.values());
    return hook ? all.filter((spec) => spec.hook === hook) : all;
  }

  clearCooldowns(scopeKey?: string): void {
    if (scopeKey === undefined) {
      this.cooldowns.clear();
      this.implicitTurns.clear();
      return;
    }
    this.cooldowns.delete(scopeKey);
    this.implicitTurns.delete(`${scopeKey}:onPlayerInput`);
    this.implicitTurns.delete(`${scopeKey}:onAgentOutput`);
  }

  getRecentErrors(): readonly DecisionErrorRecord[] {
    return [...this.errorHistory];
  }

  private recordError(
    phase: DecisionErrorRecord['phase'],
    err: unknown,
    detail: { specId?: string; driver?: string } = {},
  ): string {
    const message = formatErrorMessage(err);
    const record: DecisionErrorRecord = {
      timestamp: new Date().toISOString(),
      phase,
      ...(detail.specId ? { specId: detail.specId } : {}),
      ...(detail.driver ? { driver: detail.driver } : {}),
      message,
    };
    this.errorHistory.push(record);
    if (this.errorHistory.length > this.maxErrorHistory) {
      this.errorHistory.splice(0, this.errorHistory.length - this.maxErrorHistory);
    }
    try {
      this.logger?.warn?.(
        `[decision:${phase}]${detail.specId ? ` spec=${detail.specId}` : ''}${detail.driver ? ` driver=${detail.driver}` : ''}: ${message}`,
      );
    } catch {
      // Never allow logger errors to escape.
    }
    try {
      this.onError?.(err, { phase, ...detail });
    } catch {
      // Never allow error hook failures to escape.
    }
    return message;
  }

  private resolveTurnNumber(scopeKey: string, hook: DecisionHook, ctx: DecisionContext): number {
    if (typeof ctx.turnNumber === 'number' && Number.isFinite(ctx.turnNumber)) {
      return ctx.turnNumber;
    }
    const counterKey = `${scopeKey}:${hook}`;
    const next = (this.implicitTurns.get(counterKey) ?? 0) + 1;
    this.implicitTurns.set(counterKey, next);
    return next;
  }

  private isInCooldown(
    scopeKey: string,
    spec: DecisionSpec,
    turnNumber: number,
  ): boolean {
    const cooldownTurns = spec.cooldownTurns ?? 0;
    if (cooldownTurns <= 0) return false;
    const scopeMap = this.cooldowns.get(scopeKey);
    if (!scopeMap) return false;
    const lastTurn = scopeMap.get(spec.id);
    if (lastTurn === undefined) return false;
    if (turnNumber < lastTurn) return false;
    return turnNumber - lastTurn <= cooldownTurns;
  }

  private stampCooldown(scopeKey: string, specId: string, turnNumber: number): void {
    let scopeMap = this.cooldowns.get(scopeKey);
    if (!scopeMap) {
      scopeMap = new Map<string, number>();
      this.cooldowns.set(scopeKey, scopeMap);
    }
    scopeMap.set(specId, turnNumber);
  }

  private async dispatchDrivers(
    state: Record<string, unknown>,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal,
  ): Promise<{ result?: DecisionBatchResult; usedFallback: boolean; error?: string }> {
    if (this.drivers.length === 0) {
      return {
        usedFallback: false,
        error: 'No decision drivers configured',
      };
    }

    let lastError: string | undefined;

    for (let i = 0; i < this.drivers.length; i += 1) {
      const driver = this.drivers[i];
      const usedFallback = i > 0;

      if (driver.isAvailable) {
        try {
          const available = await driver.isAvailable(signal);
          if (!available) {
            continue;
          }
        } catch (err) {
          lastError = this.recordError('driver', err, { driver: driver.name });
          continue;
        }
      }

      try {
        const result = await driver.evaluateBatch({ state, questions, signal });
        return { result, usedFallback };
      } catch (err) {
        lastError = this.recordError('driver', err, { driver: driver.name });
      }
    }

    return {
      usedFallback: this.drivers.length > 1,
      error: lastError ?? 'No decision driver was available',
    };
  }

  /**
   * Evaluate all active rules registered for `hook` in ONE batched driver call.
   * Guaranteed never to throw uncaught errors.
   */
  async evaluate(
    hook: DecisionHook,
    ctx: DecisionContext,
    options: DecisionEvaluateOptions = {},
  ): Promise<DecisionEvaluationResult> {
    const startedAt = Date.now();
    const outcomes: Record<string, DecisionSpecOutcome> = {};
    const verdicts: Record<string, DecisionVerdict> = {};
    const evaluatedIds: string[] = [];
    const triggeredIds: string[] = [];

    try {
      const scopeKey = resolveScopeKey(ctx);
      const turnNumber = this.resolveTurnNumber(scopeKey, hook, ctx);

      const candidateSpecs = this.getSpecs(hook).filter((spec) =>
        options.mode ? (spec.mode ?? 'async') === options.mode : true,
      );

      const activeSpecs: Array<{ spec: DecisionSpec; question: DecisionQuestion }> = [];
      const questions: Record<string, DecisionQuestion> = {};

      for (const spec of candidateSpecs) {
        if (this.isInCooldown(scopeKey, spec, turnNumber)) {
          outcomes[spec.id] = { id: spec.id, status: 'skipped_cooldown' };
          continue;
        }

        if (spec.when) {
          let allowed = false;
          try {
            allowed = Boolean(spec.when(ctx));
          } catch (err) {
            const message = this.recordError('when', err, { specId: spec.id });
            outcomes[spec.id] = { id: spec.id, status: 'skipped_when', error: message };
            continue;
          }
          if (!allowed) {
            outcomes[spec.id] = { id: spec.id, status: 'skipped_when' };
            continue;
          }
        }

        let question: DecisionQuestion | null | undefined;
        try {
          question = spec.buildQuestion(ctx);
        } catch (err) {
          const message = this.recordError('buildQuestion', err, { specId: spec.id });
          outcomes[spec.id] = { id: spec.id, status: 'skipped_question', error: message };
          continue;
        }

        if (!question) {
          outcomes[spec.id] = { id: spec.id, status: 'skipped_question' };
          continue;
        }

        activeSpecs.push({ spec, question });
        questions[spec.id] = question;
        evaluatedIds.push(spec.id);
      }

      if (activeSpecs.length === 0) {
        return {
          hook,
          latencyMs: Date.now() - startedAt,
          evaluatedIds,
          triggeredIds,
          outcomes,
          verdicts,
          usedFallback: false,
        };
      }

      const unionState = buildUnionState(
        activeSpecs.map((item) => item.spec),
        ctx,
      );

      const dispatch = await this.dispatchDrivers(unionState, questions, ctx.signal);
      if (!dispatch.result) {
        return {
          hook,
          latencyMs: Date.now() - startedAt,
          evaluatedIds,
          triggeredIds,
          outcomes,
          verdicts,
          usedFallback: dispatch.usedFallback,
          error: dispatch.error,
        };
      }

      const batch = dispatch.result;
      for (const { spec, question } of activeSpecs) {
        if ((spec.cooldownMode ?? 'onTrigger') === 'onEvaluate' && (spec.cooldownTurns ?? 0) > 0) {
          this.stampCooldown(scopeKey, spec.id, turnNumber);
        }

        const verdict = batch.verdicts[spec.id];
        if (!verdict || verdict.type !== question.type) {
          outcomes[spec.id] = {
            id: spec.id,
            kind: question.type,
            status: 'missing_verdict',
          };
          continue;
        }

        verdicts[spec.id] = verdict;

        if (!passesDecisionThreshold(verdict, spec.threshold)) {
          outcomes[spec.id] = {
            id: spec.id,
            kind: question.type,
            status: 'below_threshold',
            verdict,
          };
          continue;
        }

        try {
          const callbackResult = await spec.onVerdict(verdict, ctx);
          if (callbackResult === false) {
            outcomes[spec.id] = {
              id: spec.id,
              kind: question.type,
              status: 'noop',
              verdict,
            };
          } else {
            triggeredIds.push(spec.id);
            outcomes[spec.id] = {
              id: spec.id,
              kind: question.type,
              status: 'triggered',
              verdict,
            };
            if ((spec.cooldownMode ?? 'onTrigger') === 'onTrigger' && (spec.cooldownTurns ?? 0) > 0) {
              this.stampCooldown(scopeKey, spec.id, turnNumber);
            }
          }
        } catch (err) {
          const message = this.recordError('callback', err, { specId: spec.id });
          outcomes[spec.id] = {
            id: spec.id,
            kind: question.type,
            status: 'callback_error',
            verdict,
            error: message,
          };
        }
      }

      return {
        hook,
        driver: batch.driver,
        model: batch.model,
        latencyMs: Date.now() - startedAt,
        evaluatedIds,
        triggeredIds,
        outcomes,
        verdicts,
        usedFallback: dispatch.usedFallback,
      };
    } catch (err) {
      const message = this.recordError('driver', err);
      return {
        hook,
        latencyMs: Date.now() - startedAt,
        evaluatedIds,
        triggeredIds,
        outcomes,
        verdicts,
        usedFallback: false,
        error: message,
      };
    }
  }
}

export interface CreateDefaultDecisionEngineOptions {
  /** Cordis/DSH Context shared by OpenRouter credential lookup and DSH LLM fallback. */
  ctx?: unknown;
  openRouter?: Omit<OpenRouterDecisionsDriverOptions, 'ctx'>;
  llmFallback?: Omit<LlmJsonDecisionDriverOptions, 'ctx'>;
  logger?: DecisionLogger;
  onError?: DecisionEngineOptions['onError'];
}

/**
 * Convenience factory constructing a dual-driver DecisionEngine:
 * Primary `OpenRouterDecisionsDriver` (`google/gemini-decision-1`)
 * -> Fallback `LlmJsonDecisionDriver` (DSH `ctx.llm.stream`).
 */
export function createDefaultDecisionEngine(
  options: CreateDefaultDecisionEngineOptions = {},
): DecisionEngine {
  const primaryDriver = new OpenRouterDecisionsDriver({
    ctx: options.ctx,
    ...options.openRouter,
  });
  const fallbackDriver = new LlmJsonDecisionDriver({
    ctx: options.ctx,
    ...options.llmFallback,
  });
  return new DecisionEngine({
    primaryDriver,
    fallbackDriver,
    logger: options.logger,
    onError: options.onError,
  });
}
