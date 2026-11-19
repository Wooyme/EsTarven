import {
  BlockAssembler,
  type ContentBlock,
  type GenerateOptions,
  type RequestUserInput,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import { getOptionalService } from '../agents/base.ts';
import type { ModelRoute } from '../ui/remote.ts';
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

export const DEFAULT_LLM_DECISION_TIMEOUT_MS = 15_000;
export const DEFAULT_LLM_DECISION_MAX_TOKENS = 512;

export interface LlmRuntimeLike {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

export interface AgentDefaultModelLike {
  currentSelection?: () => ModelRoute | undefined;
}

export interface LlmJsonDecisionDriverOptions {
  /** Cordis/DSH Context carrying `llm` (and optionally `agentDefaultModel`). */
  ctx?: unknown;
  /** Direct `LlmRuntime` override (primarily for unit tests). */
  llm?: LlmRuntimeLike;
  /** Static or dynamic `{ provider, model }` route. Falls back to `agentDefaultModel.currentSelection()`. */
  route?: ModelRoute | (() => ModelRoute | undefined);
  /** Timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Sampling temperature. Defaults to `0`. */
  temperature?: number;
  /** Maximum output tokens. Defaults to `512`. */
  maxTokens?: number;
}

const LLM_DECISION_SYSTEM_PROMPT = [
  '<role>你是严格的分类与判定引擎，只依据给定 state 对每道封闭问题给出校准概率，不写推理过程，不输出任何额外说明。</role>',
  '<contract>',
  '输出必须是单个合法 JSON 对象，格式为 {"verdicts": { "<id>": <verdict> }}：',
  '- noul 题：{"type":"noul","noul":0.01~0.99,"confidence":0~1}',
  '- choice 题：{"type":"choice","choice":"<criteria 中的某个 key>","probabilities":{"<key>":0~1},"confidence":0~1}',
  '- score 题：{"type":"score","score":0~(N-1),"probabilities":[...],"confidence":0~1}',
  '禁止输出 Markdown 代码块标记以外的文字，禁止编造 criteria 之外的 choice key。',
  '</contract>',
].join('\n');

function buildDecisionUserPrompt(
  state: Record<string, unknown>,
  questions: Record<string, DecisionQuestion>,
): string {
  return JSON.stringify({ state, questions });
}

function extractFirstJsonObject(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  // Strip fenced ```json ... ``` blocks if present.
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;

  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    return candidate;
  }

  const start = candidate.indexOf('{');
  if (start === -1) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return undefined;
}

/**
 * Strictly parse and validate JSON verdicts returned by a chat LLM fallback call.
 */
export function parseLlmJsonVerdicts(
  rawText: string,
  questions: Record<string, DecisionQuestion>,
): Record<string, DecisionVerdict> {
  const jsonText = extractFirstJsonObject(rawText);
  if (!jsonText) {
    throw new DecisionDriverError('INVALID_RESPONSE', 'LLM decision output did not contain a JSON object');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new DecisionDriverError(
      'INVALID_RESPONSE',
      `Failed to parse LLM decision JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DecisionDriverError('INVALID_RESPONSE', 'LLM decision JSON root must be an object');
  }

  const root = parsed as Record<string, unknown>;
  let rawMap: Record<string, unknown> | undefined;
  for (const wrapperKey of ['verdicts', 'answers', 'results', 'decisions']) {
    const candidate = root[wrapperKey];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      rawMap = candidate as Record<string, unknown>;
      break;
    }
  }
  if (!rawMap) {
    rawMap = root;
  }

  const verdicts: Record<string, DecisionVerdict> = {};
  for (const [id, question] of Object.entries(questions)) {
    if (!Object.hasOwn(rawMap, id)) continue;
    const normalized = normalizeVerdict(question, rawMap[id]);
    if (normalized) {
      verdicts[id] = normalized;
    }
  }

  if (Object.keys(verdicts).length === 0) {
    throw new DecisionDriverError(
      'INVALID_RESPONSE',
      'LLM decision JSON contained zero valid verdicts matching requested questions',
    );
  }

  return verdicts;
}

/**
 * Fallback Decision Layer driver using DSH's direct `ctx.llm.stream(...)` + `BlockAssembler`.
 * Never declares `tools` and never touches any DSH Session log.
 */
export class LlmJsonDecisionDriver implements DecisionDriver {
  readonly name = 'dsh-llm-json';

  private readonly ctx?: unknown;
  private readonly explicitLlm?: LlmRuntimeLike;
  private readonly routeOption?: ModelRoute | (() => ModelRoute | undefined);
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number;

  constructor(options: LlmJsonDecisionDriverOptions = {}) {
    this.ctx = options.ctx;
    this.explicitLlm = options.llm;
    this.routeOption = options.route;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LLM_DECISION_TIMEOUT_MS;
    this.temperature = options.temperature ?? 0;
    this.maxTokens = options.maxTokens ?? DEFAULT_LLM_DECISION_MAX_TOKENS;
  }

  private resolveLlm(): LlmRuntimeLike | undefined {
    if (this.explicitLlm) return this.explicitLlm;
    return getOptionalService<LlmRuntimeLike>(this.ctx, 'llm');
  }

  private resolveTargetRoute(): { provider: string; model: string } | undefined {
    const configured = typeof this.routeOption === 'function' ? this.routeOption() : this.routeOption;
    const fallback = getOptionalService<AgentDefaultModelLike>(this.ctx, 'agentDefaultModel')?.currentSelection?.();
    const provider = configured?.provider?.trim() || fallback?.provider?.trim();
    const model = configured?.model?.trim() || fallback?.model?.trim();
    if (!provider || !model) return undefined;
    return { provider, model };
  }

  isAvailable(): boolean {
    const llm = this.resolveLlm();
    if (!llm || typeof llm.stream !== 'function') return false;
    return this.resolveTargetRoute() !== undefined;
  }

  async evaluateBatch(request: DecisionBatchRequest): Promise<DecisionBatchResult> {
    const startedAt = Date.now();
    const llm = this.resolveLlm();
    if (!llm || typeof llm.stream !== 'function') {
      throw new DecisionDriverError('UNAVAILABLE', 'DSH ctx.llm.stream service is unavailable');
    }

    const target = this.resolveTargetRoute();
    if (!target) {
      throw new DecisionDriverError(
        'UNAVAILABLE',
        'No provider/model route configured for LlmJsonDecisionDriver',
      );
    }

    if (Object.keys(request.questions).length === 0) {
      return {
        driver: this.name,
        model: `${target.provider}/${target.model}`,
        verdicts: {},
        latencyMs: Date.now() - startedAt,
      };
    }

    const userMessage: RequestUserInput = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: buildDecisionUserPrompt(request.state, request.questions),
        },
      ],
    };

    const signal = combineAbortSignals(this.timeoutMs, request.signal);
    const generateOptions: GenerateOptions = {
      provider: target.provider,
      model: target.model,
      system: LLM_DECISION_SYSTEM_PROMPT,
      messages: [userMessage],
      temperature: this.temperature,
      maxTokens: this.maxTokens,
      ...(signal ? { signal } : {}),
    };

    const assembler = new BlockAssembler();
    try {
      for await (const chunk of llm.stream(generateOptions)) {
        assembler.push(chunk);
      }
    } catch (err) {
      const abortInfo = isAbortOrTimeoutError(err);
      if (abortInfo.timeout) {
        throw new DecisionDriverError(
          'TIMEOUT',
          `LLM JSON decision call timed out after ${this.timeoutMs}ms`,
          { cause: err },
        );
      }
      if (abortInfo.aborted || request.signal?.aborted) {
        throw new DecisionDriverError('ABORTED', 'LLM JSON decision call aborted', { cause: err });
      }
      throw new DecisionDriverError(
        'LLM_ERROR',
        `LLM JSON decision stream failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const finish = assembler.finish;
    if (finish.kind === 'error') {
      throw new DecisionDriverError(
        'LLM_ERROR',
        `LLM JSON decision stream ended with error: ${finish.failure?.message ?? finish.failure?.code ?? 'unknown'}`,
      );
    }
    if (finish.kind === 'aborted') {
      const isTimeout = Boolean(signal?.aborted && !request.signal?.aborted);
      throw new DecisionDriverError(
        isTimeout ? 'TIMEOUT' : 'ABORTED',
        isTimeout
          ? `LLM JSON decision call timed out after ${this.timeoutMs}ms`
          : 'LLM JSON decision stream aborted',
      );
    }

    const blocks = assembler.blocks();
    const rawText = blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    if (!rawText) {
      throw new DecisionDriverError('INVALID_RESPONSE', 'LLM JSON decision stream produced empty text');
    }

    const verdicts = parseLlmJsonVerdicts(rawText, request.questions);

    return {
      driver: this.name,
      model: `${target.provider}/${target.model}`,
      verdicts,
      latencyMs: Date.now() - startedAt,
    };
  }
}
