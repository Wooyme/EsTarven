import { getOptionalService } from '../agents/base.ts';
import {
  DecisionDriverError,
  combineAbortSignals,
  isAbortOrTimeoutError,
  normalizeVerdict,
  type DecisionBatchRequest,
  type DecisionBatchResult,
  type DecisionDriver,
  type DecisionQuestion,
  type DecisionVerdict,
} from './types.ts';

export const DEFAULT_OPENROUTER_DECISIONS_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
export const DEFAULT_OPENROUTER_DECISION_MODEL = 'google/gemini-decision-1';
export const DEFAULT_OPENROUTER_TIMEOUT_MS = 10_000;

export interface CredentialsServiceLike {
  resolve?: (ref: string) => Promise<{ value?: string } | undefined> | { value?: string } | undefined;
  readRecord?: (
    key: string,
  ) => Promise<{ type?: string; key?: string } | undefined> | { type?: string; key?: string } | undefined;
}

export interface OpenRouterKeyResolutionOptions {
  /** Optional Cordis/DSH Context carrying the optional `credentials` service. */
  ctx?: unknown;
  /** Explicit API key or async/sync resolver (takes precedence when non-empty). */
  apiKey?: string | (() => Promise<string | undefined> | string | undefined);
  /** Optional env map override (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
}

/**
 * Resolve OpenRouter API key following DSH credential hierarchy:
 * 1. Explicit `apiKey` option (if provided)
 * 2. Optional DSH `credentials` service (`resolve('OPENROUTER_API_KEY')`, then `readRecord('llm-pi-ai/openrouter')`)
 * 3. Environment variable `OPENROUTER_API_KEY`
 */
export async function resolveOpenRouterApiKey(
  options: OpenRouterKeyResolutionOptions = {},
): Promise<string | undefined> {
  if (typeof options.apiKey === 'string') {
    const trimmed = options.apiKey.trim();
    if (trimmed) return trimmed;
  } else if (typeof options.apiKey === 'function') {
    const resolved = (await options.apiKey())?.trim();
    if (resolved) return resolved;
  }

  const creds = getOptionalService<CredentialsServiceLike>(options.ctx, 'credentials');
  if (creds) {
    try {
      const resolved = (await creds.resolve?.('OPENROUTER_API_KEY'))?.value?.trim();
      if (resolved) return resolved;
    } catch {
      // Ignore credential lookup failure and try secondary sources.
    }
    try {
      const rec = await creds.readRecord?.('llm-pi-ai/openrouter');
      if (rec?.type === 'api_key' && typeof rec.key === 'string') {
        const key = rec.key.trim();
        if (key) return key;
      }
    } catch {
      // Ignore secondary lookup failure and fall through to env.
    }
  }

  const env = options.env ?? process.env;
  const fromEnv = env.OPENROUTER_API_KEY?.trim();
  return fromEnv || undefined;
}

export interface OpenRouterDecisionsDriverOptions extends OpenRouterKeyResolutionOptions {
  /** OpenRouter Decisions endpoint. Defaults to `https://openrouter.ai/api/alpha/decisions`. */
  endpoint?: string;
  /** Decision model ID or dynamic resolver. Defaults to `google/gemini-decision-1`. */
  model?: string | (() => string | undefined);
  /** Request timeout in milliseconds. Defaults to `10000`. */
  timeoutMs?: number;
  /** Additional HTTP headers (e.g. `HTTP-Referer`, `X-Title`). */
  headers?: Record<string, string>;
  /** Injectable `fetch` implementation for unit testing. */
  fetchImpl?: typeof fetch;
}

function extractRawAnswerMap(
  payload: unknown,
  questionIds: string[],
): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  for (const wrapperKey of ['answers', 'results', 'decisions', 'verdicts', 'questions']) {
    const candidate = root[wrapperKey];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  if (questionIds.some((id) => Object.hasOwn(root, id))) {
    return root;
  }
  return undefined;
}

function serializeQuestion(question: DecisionQuestion): Record<string, unknown> {
  if (question.type === 'noul') {
    return {
      type: 'noul',
      instructions: question.instructions,
      ...(question.criteria ? { criteria: question.criteria } : {}),
    };
  }
  if (question.type === 'choice') {
    return {
      type: 'choice',
      instructions: question.instructions,
      criteria: question.criteria,
    };
  }
  return {
    type: 'score',
    instructions: question.instructions,
    criteria: question.criteria,
  };
}

/**
 * Primary Decision Layer driver calling OpenRouter's System-1 Decisions API
 * (`POST /api/alpha/decisions`) in a single forward pass over shared `state`.
 */
export class OpenRouterDecisionsDriver implements DecisionDriver {
  readonly name = 'openrouter-decisions';

  private readonly endpoint: string;
  private readonly modelOption: string | (() => string | undefined);
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly keyOptions: OpenRouterKeyResolutionOptions;

  constructor(options: OpenRouterDecisionsDriverOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_OPENROUTER_DECISIONS_ENDPOINT;
    this.modelOption = options.model ?? DEFAULT_OPENROUTER_DECISION_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENROUTER_TIMEOUT_MS;
    this.extraHeaders = {
      'X-Title': 'Tavern DSH Plugin',
      ...(options.headers ?? {}),
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.keyOptions = {
      ctx: options.ctx,
      apiKey: options.apiKey,
      env: options.env,
    };
  }

  private resolveModel(): string {
    const candidate = typeof this.modelOption === 'function' ? this.modelOption() : this.modelOption;
    const trimmed = candidate?.trim();
    return trimmed || DEFAULT_OPENROUTER_DECISION_MODEL;
  }

  async isAvailable(): Promise<boolean> {
    if (typeof this.fetchImpl !== 'function') return false;
    const key = await resolveOpenRouterApiKey(this.keyOptions);
    return Boolean(key);
  }

  async evaluateBatch(request: DecisionBatchRequest): Promise<DecisionBatchResult> {
    const startedAt = Date.now();
    const apiKey = await resolveOpenRouterApiKey(this.keyOptions);
    if (!apiKey) {
      throw new DecisionDriverError(
        'MISSING_API_KEY',
        'OpenRouter API key not found in credentials service or OPENROUTER_API_KEY environment variable',
      );
    }

    if (typeof this.fetchImpl !== 'function') {
      throw new DecisionDriverError('UNAVAILABLE', 'No fetch implementation available');
    }

    const questionEntries = Object.entries(request.questions);
    const model = this.resolveModel();
    if (questionEntries.length === 0) {
      return {
        driver: this.name,
        model,
        verdicts: {},
        latencyMs: Date.now() - startedAt,
      };
    }

    const serializedQuestions: Record<string, Record<string, unknown>> = {};
    for (const [id, question] of questionEntries) {
      serializedQuestions[id] = serializeQuestion(question);
    }

    const body = JSON.stringify({
      model,
      state: request.state,
      questions: serializedQuestions,
    });

    const signal = combineAbortSignals(this.timeoutMs, request.signal);
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...this.extraHeaders,
        },
        body,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      const abortInfo = isAbortOrTimeoutError(err);
      if (abortInfo.timeout) {
        throw new DecisionDriverError(
          'TIMEOUT',
          `OpenRouter Decisions request timed out after ${this.timeoutMs}ms`,
          { cause: err },
        );
      }
      if (abortInfo.aborted || request.signal?.aborted) {
        throw new DecisionDriverError('ABORTED', 'OpenRouter Decisions request aborted', { cause: err });
      }
      throw new DecisionDriverError(
        'NETWORK_ERROR',
        `OpenRouter Decisions network error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 300);
      } catch {
        // Ignore body read error.
      }
      throw new DecisionDriverError(
        'HTTP_ERROR',
        `OpenRouter Decisions API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        { status: response.status },
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (err) {
      throw new DecisionDriverError(
        'INVALID_RESPONSE',
        `OpenRouter Decisions API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const questionIds = questionEntries.map(([id]) => id);
    const rawMap = extractRawAnswerMap(payload, questionIds);
    if (!rawMap) {
      throw new DecisionDriverError(
        'INVALID_RESPONSE',
        'OpenRouter Decisions API response did not contain a recognizable verdict map',
      );
    }

    const verdicts: Record<string, DecisionVerdict> = {};
    for (const [id, question] of questionEntries) {
      if (!Object.hasOwn(rawMap, id)) continue;
      const normalized = normalizeVerdict(question, rawMap[id]);
      if (normalized) {
        verdicts[id] = normalized;
      }
    }

    if (Object.keys(verdicts).length === 0) {
      throw new DecisionDriverError(
        'INVALID_RESPONSE',
        'OpenRouter Decisions API response contained zero valid verdicts for requested questions',
      );
    }

    return {
      driver: this.name,
      model,
      verdicts,
      latencyMs: Date.now() - startedAt,
    };
  }
}
