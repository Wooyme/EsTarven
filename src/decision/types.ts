export type DecisionHook = 'onPlayerInput' | 'onAgentOutput';

export type DecisionMode = 'async' | 'blocking';

export type DecisionQuestionKind = 'noul' | 'choice' | 'score';

export const STANDARD_DECISION_STATE_FIELDS = [
  'playerInput',
  'agentOutput',
  'recentTurns',
  'activeDirection',
  'activeFlow',
  'characters',
  'writingPrefs',
] as const;

export type StandardDecisionStateField = (typeof STANDARD_DECISION_STATE_FIELDS)[number];

/**
 * State field selector for a DecisionSpec.
 * Standard fields are pulled from typed properties on `DecisionContext`;
 * any custom string key is pulled from `DecisionContext.extraState`.
 */
export type DecisionStateField = StandardDecisionStateField | (string & {});

export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: {
    true: string;
    false: string;
  };
}

export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export interface DecisionQuestionMap {
  noul: NoulQuestion;
  choice: ChoiceQuestion;
  score: ScoreQuestion;
}

export type DecisionQuestion<TKind extends DecisionQuestionKind = DecisionQuestionKind> =
  DecisionQuestionMap[TKind];

export interface NoulVerdict {
  type: 'noul';
  /** Calibrated probability of true in [0, 1]. */
  noul: number;
  /** Convenience boolean (`noul >= 0.5`). */
  value: boolean;
  /** Calibrated confidence in [0, 1]. */
  confidence: number;
}

export interface ChoiceVerdict {
  type: 'choice';
  /** Winning option key from `ChoiceQuestion.criteria`. */
  choice: string;
  /** Per-option probabilities in [0, 1]. */
  probabilities: Record<string, number>;
  /** Probability of the winning choice (`probabilities[choice]`). */
  probability: number;
  /** Calibrated confidence in [0, 1]. */
  confidence: number;
}

export interface ScoreVerdict {
  type: 'score';
  /** Expected or chosen rubric score in `[0, criteria.length - 1]`. */
  score: number;
  /** Per-level probabilities ordered by rubric index. */
  probabilities: number[];
  /** Calibrated confidence in [0, 1]. */
  confidence: number;
}

export interface DecisionVerdictMap {
  noul: NoulVerdict;
  choice: ChoiceVerdict;
  score: ScoreVerdict;
}

export type DecisionVerdict<TKind extends DecisionQuestionKind = DecisionQuestionKind> =
  DecisionVerdictMap[TKind];

export interface DecisionTurnSnippet {
  role: 'player' | 'story';
  text: string;
}

export interface DecisionCharacterInfo {
  id: string;
  name: string;
  summary?: string;
  present?: boolean;
}

export interface DecisionDirectionSnapshot {
  leadId?: string;
  leadName?: string;
  relationshipArc?: string;
  curiosityHook?: string;
  selfActualization?: string;
  directionBrief?: string;
}

export interface DecisionFlowNodeSnapshot {
  index: number;
  totalNodes?: number;
  title?: string;
  goal: string;
  owners?: string[];
  turnCounter?: number;
  maxTurns?: number;
}

export interface DecisionContext {
  /** Scope key for cooldown isolation (defaults to `${gameId}:${chapterId}` or `sessionId` or `'default'`). */
  scopeKey?: string;
  gameId?: string;
  chapterId?: string;
  sessionId?: string;
  /** Monotonic turn number in the current scope; if omitted, engine tracks an implicit per-hook counter. */
  turnNumber?: number;
  playerInput?: string;
  agentOutput?: string;
  recentTurns?: DecisionTurnSnippet[];
  activeDirection?: DecisionDirectionSnapshot | null;
  activeFlow?: DecisionFlowNodeSnapshot | null;
  characters?: DecisionCharacterInfo[];
  writingPrefs?: string;
  /** Arbitrary custom state fields referenced by extension rules. */
  extraState?: Record<string, unknown>;
  /** Optional caller abort signal. */
  signal?: AbortSignal;
}

export interface DecisionThreshold {
  /**
   * Minimum probability required before `onVerdict` fires:
   * - `noul`: `verdict.noul >= minProb`
   * - `choice`: `verdict.probability >= minProb`
   * - `score`: `max(verdict.probabilities) >= minProb` (when probabilities are present)
   */
  minProb?: number;
  /** Minimum calibrated confidence (`verdict.confidence >= minConfidence`). */
  minConfidence?: number;
  /** Minimum score for `score` verdicts (`verdict.score >= minScore`). */
  minScore?: number;
}

export interface DecisionSpec<TKind extends DecisionQuestionKind = DecisionQuestionKind> {
  id: string;
  hook: DecisionHook;
  /** Execution mode hint. Default `'async'`. */
  mode?: DecisionMode;
  /** Minimal state fields required by this rule; engine computes union across active rules. */
  stateFields: readonly DecisionStateField[];
  /** Cheap synchronous pre-filter to skip irrelevant evaluations. */
  when?: (ctx: DecisionContext) => boolean;
  /** Build the closed question dynamically. Return `null` or `undefined` to skip for this turn. */
  buildQuestion: (
    ctx: DecisionContext,
  ) => (DecisionQuestion<TKind> & { type: TKind }) | null | undefined;
  /** Calibrated hysteresis gates. */
  threshold?: DecisionThreshold;
  /**
   * Number of subsequent turns to skip after a cooldown stamp (e.g. `cooldownTurns: 3` after
   * firing on turn 1 skips turns 2, 3, 4 and allows turn 5).
   */
  cooldownTurns?: number;
  /** When to stamp cooldown: `'onTrigger'` (default, only when `onVerdict` acts) or `'onEvaluate'`. */
  cooldownMode?: 'onTrigger' | 'onEvaluate';
  /**
   * Verdict callback. Return `false` to mark the verdict as a no-op (skips `'onTrigger'` cooldown).
   */
  onVerdict: (verdict: DecisionVerdict<TKind>, ctx: DecisionContext) => Promise<boolean | void> | boolean | void;
}

export interface DecisionBatchRequest {
  state: Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
  signal?: AbortSignal;
}

export interface DecisionBatchResult {
  driver: string;
  model?: string;
  verdicts: Record<string, DecisionVerdict>;
  latencyMs: number;
}

export interface DecisionDriver {
  readonly name: string;
  isAvailable?(signal?: AbortSignal): Promise<boolean> | boolean;
  evaluateBatch(request: DecisionBatchRequest): Promise<DecisionBatchResult>;
}

export interface DecisionLogger {
  debug?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

export type DecisionSpecOutcomeStatus =
  | 'triggered'
  | 'noop'
  | 'below_threshold'
  | 'skipped_when'
  | 'skipped_cooldown'
  | 'skipped_question'
  | 'missing_verdict'
  | 'callback_error';

export interface DecisionSpecOutcome {
  id: string;
  kind?: DecisionQuestionKind;
  status: DecisionSpecOutcomeStatus;
  verdict?: DecisionVerdict;
  error?: string;
}

export interface DecisionEvaluationResult {
  hook: DecisionHook;
  driver?: string;
  model?: string;
  latencyMs: number;
  evaluatedIds: string[];
  triggeredIds: string[];
  outcomes: Record<string, DecisionSpecOutcome>;
  verdicts: Record<string, DecisionVerdict>;
  usedFallback: boolean;
  error?: string;
}

export interface DecisionErrorRecord {
  timestamp: string;
  phase: 'driver' | 'when' | 'buildQuestion' | 'callback';
  specId?: string;
  driver?: string;
  message: string;
}

export type DecisionDriverErrorCode =
  | 'MISSING_API_KEY'
  | 'UNAVAILABLE'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'NETWORK_ERROR'
  | 'LLM_ERROR'
  | 'INVALID_RESPONSE';

export class DecisionDriverError extends Error {
  readonly code: DecisionDriverErrorCode;
  readonly status?: number;

  constructor(
    code: DecisionDriverErrorCode,
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DecisionDriverError';
    this.code = code;
    this.status = options?.status;
  }
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function combineAbortSignals(
  timeoutMs: number | undefined,
  externalSignal?: AbortSignal,
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (externalSignal) signals.push(externalSignal);
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

export function isAbortOrTimeoutError(err: unknown): { aborted: boolean; timeout: boolean } {
  if (!err || typeof err !== 'object') return { aborted: false, timeout: false };
  const name = (err as { name?: unknown }).name;
  if (name === 'TimeoutError') return { aborted: true, timeout: true };
  if (name === 'AbortError') return { aborted: true, timeout: false };
  return { aborted: false, timeout: false };
}

/**
 * Normalize and strictly validate a raw driver answer object against its declared question.
 * Returns `undefined` if the answer does not match the question's contract.
 */
export function normalizeVerdict(
  question: DecisionQuestion,
  raw: unknown,
): DecisionVerdict | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;

  if (question.type === 'noul') {
    if (obj.type !== undefined && obj.type !== 'noul') return undefined;
    const rawProb = typeof obj.noul === 'number'
      ? obj.noul
      : typeof obj.probability === 'number'
        ? obj.probability
        : undefined;
    if (rawProb === undefined || !Number.isFinite(rawProb)) return undefined;
    const noul = clampUnit(rawProb);
    const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? clampUnit(obj.confidence)
      : clampUnit(Math.abs(noul - 0.5) * 2);
    return {
      type: 'noul',
      noul,
      value: noul >= 0.5,
      confidence,
    };
  }

  if (question.type === 'choice') {
    if (obj.type !== undefined && obj.type !== 'choice') return undefined;
    const choice = typeof obj.choice === 'string' ? obj.choice : undefined;
    if (!choice || !Object.hasOwn(question.criteria, choice)) return undefined;
    const probabilities: Record<string, number> = {};
    if (obj.probabilities && typeof obj.probabilities === 'object' && !Array.isArray(obj.probabilities)) {
      for (const [k, v] of Object.entries(obj.probabilities as Record<string, unknown>)) {
        if (Object.hasOwn(question.criteria, k) && typeof v === 'number' && Number.isFinite(v)) {
          probabilities[k] = clampUnit(v);
        }
      }
    }
    const probability = probabilities[choice] !== undefined
      ? probabilities[choice]
      : typeof obj.probability === 'number' && Number.isFinite(obj.probability)
        ? clampUnit(obj.probability)
        : 1;
    if (probabilities[choice] === undefined) {
      probabilities[choice] = probability;
    }
    const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? clampUnit(obj.confidence)
      : probability;
    return {
      type: 'choice',
      choice,
      probabilities,
      probability,
      confidence,
    };
  }

  if (question.type === 'score') {
    if (obj.type !== undefined && obj.type !== 'score') return undefined;
    const maxScore = Math.max(0, question.criteria.length - 1);
    if (typeof obj.score !== 'number' || !Number.isFinite(obj.score)) return undefined;
    const score = Math.min(maxScore, Math.max(0, obj.score));
    let probabilities: number[] = [];
    if (Array.isArray(obj.probabilities)) {
      probabilities = obj.probabilities
        .slice(0, question.criteria.length)
        .map((v) => (typeof v === 'number' && Number.isFinite(v) ? clampUnit(v) : 0));
    } else if (obj.probabilities && typeof obj.probabilities === 'object') {
      const record = obj.probabilities as Record<string, unknown>;
      const mapped: number[] = [];
      let foundAny = false;
      for (let i = 0; i < question.criteria.length; i += 1) {
        const v = record[String(i)];
        if (typeof v === 'number' && Number.isFinite(v)) {
          mapped.push(clampUnit(v));
          foundAny = true;
        } else {
          mapped.push(0);
        }
      }
      if (foundAny) probabilities = mapped;
    }
    const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? clampUnit(obj.confidence)
      : probabilities.length > 0
        ? Math.max(...probabilities)
        : 0.75;
    return {
      type: 'score',
      score,
      probabilities,
      confidence,
    };
  }

  return undefined;
}
