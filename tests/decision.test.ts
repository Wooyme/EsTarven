import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  DEFAULT_OPENROUTER_DECISIONS_ENDPOINT,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_STORY_DECISION_IDS,
  DecisionDriverError,
  DecisionEngine,
  LEAD_SHIFT_NONE_KEY,
  LEAD_SHIFT_STAY_KEY,
  LlmJsonDecisionDriver,
  OpenRouterDecisionsDriver,
  createDefaultDecisionEngine,
  parseLlmJsonVerdicts,
  registerDefaultStoryDecisions,
  resolveOpenRouterApiKey,
  type ArcPivotEvent,
  type DecisionBatchRequest,
  type DecisionBatchResult,
  type DecisionDriver,
  type FlowDerailedEvent,
  type FlowNodeReachedEvent,
  type LeadShiftEvent,
  type PaddingDetectedEvent,
  type StyleViolationEvent,
} from '../src/decision/index.ts';

function makeMockStream(
  chunks: StreamChunk[],
): {
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
  calls: GenerateOptions[];
} {
  const calls: GenerateOptions[] = [];
  return {
    calls,
    stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      calls.push(options);
      return {
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) {
            yield chunk;
          }
        },
      };
    },
  };
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

// ---------------------------------------------------------------------------
// 1. OpenRouter API key resolution (#9 §2b)
// ---------------------------------------------------------------------------

test('resolveOpenRouterApiKey follows credentials.resolve -> readRecord -> env precedence', async () => {
  const cordisStyleCtx = {
    get(key: string) {
      if (key !== 'credentials') return undefined;
      return {
        async resolve(ref: string) {
          return ref === 'OPENROUTER_API_KEY' ? { value: '  sk-or-from-resolve  ' } : undefined;
        },
        async readRecord() {
          return { type: 'api_key', key: 'sk-or-from-record' };
        },
      };
    },
  };

  assert.equal(
    await resolveOpenRouterApiKey({
      ctx: cordisStyleCtx,
      env: { OPENROUTER_API_KEY: 'sk-or-from-env' },
    }),
    'sk-or-from-resolve',
  );

  // Secondary pi-ai record check when resolve returns undefined
  const recordOnlyCtx = {
    credentials: {
      async resolve() {
        return undefined;
      },
      async readRecord(id: string) {
        return id === 'llm-pi-ai/openrouter' ? { type: 'api_key', key: 'sk-or-from-record' } : undefined;
      },
    },
  };
  assert.equal(
    await resolveOpenRouterApiKey({
      ctx: recordOnlyCtx,
      env: { OPENROUTER_API_KEY: 'sk-or-from-env' },
    }),
    'sk-or-from-record',
  );

  // Env fallback when credentials service absent
  assert.equal(
    await resolveOpenRouterApiKey({
      env: { OPENROUTER_API_KEY: 'sk-or-from-env' },
    }),
    'sk-or-from-env',
  );

  // Absent everywhere -> undefined
  assert.equal(await resolveOpenRouterApiKey({ env: {} }), undefined);
});

// ---------------------------------------------------------------------------
// 2. OpenRouterDecisionsDriver (noul / choice / score, auth, errors, timeout)
// ---------------------------------------------------------------------------

test('OpenRouterDecisionsDriver sends batched noul/choice/score with auth header and parses verdicts', async () => {
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    captured.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        answers: {
          q_noul: { type: 'noul', noul: 0.87, confidence: 0.91 },
          q_choice: {
            type: 'choice',
            choice: 'char_b',
            probabilities: { stay_current: 0.1, char_b: 0.84, none: 0.06 },
            confidence: 0.86,
          },
          q_score: {
            type: 'score',
            score: 2.4,
            probabilities: [0.05, 0.15, 0.55, 0.25],
            confidence: 0.8,
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const driver = new OpenRouterDecisionsDriver({
    apiKey: 'sk-or-test-key',
    fetchImpl,
  });

  assert.equal(await driver.isAvailable(), true);

  const result = await driver.evaluateBatch({
    state: { playerInput: '转身找林晚说话', agentOutput: '她抬头看了你一眼。' },
    questions: {
      q_noul: {
        type: 'noul',
        instructions: '是否偏离主线',
        criteria: { true: '偏离', false: '未偏离' },
      },
      q_choice: {
        type: 'choice',
        instructions: '焦点转向谁',
        criteria: { stay_current: '留原主角', char_b: '转向林晚', none: '无' },
      },
      q_score: {
        type: 'score',
        instructions: '水字数评分',
        criteria: ['紧凑', '正常', '微弱', '明显水'],
      },
    },
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, DEFAULT_OPENROUTER_DECISIONS_ENDPOINT);
  assert.equal(captured[0].init?.method, 'POST');
  const headers = captured[0].init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer sk-or-test-key');
  assert.equal(headers['Content-Type'], 'application/json');

  const sentBody = JSON.parse(String(captured[0].init?.body));
  assert.equal(sentBody.model, DEFAULT_OPENROUTER_DECISION_MODEL);
  assert.deepEqual(Object.keys(sentBody.questions).sort(), ['q_choice', 'q_noul', 'q_score']);

  assert.equal(result.driver, 'openrouter-decisions');
  assert.equal(result.model, DEFAULT_OPENROUTER_DECISION_MODEL);

  assert.deepEqual(result.verdicts.q_noul, {
    type: 'noul',
    noul: 0.87,
    value: true,
    confidence: 0.91,
  });
  assert.deepEqual(result.verdicts.q_choice, {
    type: 'choice',
    choice: 'char_b',
    probabilities: { stay_current: 0.1, char_b: 0.84, none: 0.06 },
    probability: 0.84,
    confidence: 0.86,
  });
  assert.deepEqual(result.verdicts.q_score, {
    type: 'score',
    score: 2.4,
    probabilities: [0.05, 0.15, 0.55, 0.25],
    confidence: 0.8,
  });
});

test('OpenRouterDecisionsDriver surfaces HTTP_ERROR, MISSING_API_KEY, INVALID_RESPONSE, and TIMEOUT', async () => {
  // Missing API key
  const noKeyDriver = new OpenRouterDecisionsDriver({ env: {}, fetchImpl: async () => new Response('{}') });
  assert.equal(await noKeyDriver.isAvailable(), false);
  await assert.rejects(
    () =>
      noKeyDriver.evaluateBatch({
        state: {},
        questions: { q: { type: 'noul', instructions: 'test' } },
      }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'MISSING_API_KEY',
  );

  // HTTP 503 error
  const httpErrDriver = new OpenRouterDecisionsDriver({
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('service overloaded', { status: 503 }),
  });
  await assert.rejects(
    () =>
      httpErrDriver.evaluateBatch({
        state: {},
        questions: { q: { type: 'noul', instructions: 'test' } },
      }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'HTTP_ERROR' && err.status === 503,
  );

  // Invalid JSON / invalid enum choice
  const badChoiceDriver = new OpenRouterDecisionsDriver({
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ answers: { q: { type: 'choice', choice: 'nonexistent_option', confidence: 0.9 } } }),
        { status: 200 },
      ),
  });
  await assert.rejects(
    () =>
      badChoiceDriver.evaluateBatch({
        state: {},
        questions: {
          q: { type: 'choice', instructions: 'pick', criteria: { a: 'A', b: 'B' } },
        },
      }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'INVALID_RESPONSE',
  );

  // Timeout via AbortSignal.timeout
  const timeoutDriver = new OpenRouterDecisionsDriver({
    apiKey: 'sk-test',
    timeoutMs: 30,
    fetchImpl: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (!sig) return;
        const onAbort = () => reject(sig.reason ?? Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
        if (sig.aborted) {
          onAbort();
          return;
        }
        sig.addEventListener('abort', onAbort, { once: true });
      }),
  });
  await assert.rejects(
    () =>
      timeoutDriver.evaluateBatch({
        state: {},
        questions: { q: { type: 'noul', instructions: 'slow' } },
      }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'TIMEOUT',
  );
});

// ---------------------------------------------------------------------------
// 3. LlmJsonDecisionDriver (ctx.llm.stream + BlockAssembler, zero tools)
// ---------------------------------------------------------------------------

test('LlmJsonDecisionDriver calls ctx.llm.stream with zero tools and parses fenced JSON verdicts', async () => {
  const payload = [
    '```json',
    JSON.stringify({
      verdicts: {
        reached: { type: 'noul', noul: 0.82, confidence: 0.85 },
        padding: { type: 'score', score: 2.5, probabilities: [0.05, 0.1, 0.35, 0.5], confidence: 0.78 },
      },
    }),
    '```',
  ].join('\n');

  const mockLlm = makeMockStream(textChunks(payload));
  const ctx = {
    llm: mockLlm,
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
  };

  const driver = new LlmJsonDecisionDriver({ ctx });
  assert.equal(driver.isAvailable(), true);

  const result = await driver.evaluateBatch({
    state: { agentOutput: '她收起匕首，终于说出了当年的真相。' },
    questions: {
      reached: { type: 'noul', instructions: '是否达成节点目标' },
      padding: { type: 'score', instructions: '水字数评分', criteria: ['0', '1', '2', '3'] },
    },
  });

  assert.equal(mockLlm.calls.length, 1);
  assert.equal(mockLlm.calls[0].provider, 'deepseek');
  assert.equal(mockLlm.calls[0].model, 'deepseek-chat');
  assert.equal(mockLlm.calls[0].tools, undefined);
  assert.equal(mockLlm.calls[0].sessionId, undefined);
  assert.equal(mockLlm.calls[0].messages.length, 1);
  assert.equal(mockLlm.calls[0].messages[0].role, 'user');

  assert.equal(result.driver, 'dsh-llm-json');
  assert.equal(result.verdicts.reached.type, 'noul');
  assert.equal(result.verdicts.reached.noul, 0.82);
  assert.equal(result.verdicts.padding.type, 'score');
  assert.equal(result.verdicts.padding.score, 2.5);
});

test('LlmJsonDecisionDriver rejects malformed JSON and handles stream finish errors', async () => {
  assert.throws(
    () => parseLlmJsonVerdicts('not json at all', { q: { type: 'noul', instructions: 'x' } }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'INVALID_RESPONSE',
  );

  const errStream = makeMockStream([
    {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'RATE_LIMIT',
          message: 'rate limited',
          retryable: true,
        } as never,
      },
    },
  ]);

  const driver = new LlmJsonDecisionDriver({
    llm: errStream,
    route: { provider: 'openrouter', model: 'google/gemini-2.5-flash' },
  });

  await assert.rejects(
    () =>
      driver.evaluateBatch({
        state: {},
        questions: { q: { type: 'noul', instructions: 'test' } },
      }),
    (err: unknown) => err instanceof DecisionDriverError && err.code === 'LLM_ERROR',
  );
});

// ---------------------------------------------------------------------------
// 4. Dual-driver fallback & zero-throw safety in DecisionEngine
// ---------------------------------------------------------------------------

test('createDefaultDecisionEngine falls back seamlessly from OpenRouter to LlmJsonDecisionDriver', async () => {
  const mockLlm = makeMockStream(
    textChunks(
      JSON.stringify({
        verdicts: {
          custom_check: { type: 'noul', noul: 0.9, confidence: 0.88 },
        },
      }),
    ),
  );

  const ctx = {
    llm: mockLlm,
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
  };

  // Case A: OpenRouter key absent -> fallback used cleanly without primary error noise
  const engineNoKey = createDefaultDecisionEngine({
    ctx,
    openRouter: { env: {} },
  });

  let fired = 0;
  engineNoKey.register({
    id: 'custom_check',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput'],
    buildQuestion: () => ({ type: 'noul', instructions: '测试' }),
    threshold: { minProb: 0.75, minConfidence: 0.7 },
    onVerdict: () => {
      fired += 1;
    },
  });

  const resA = await engineNoKey.evaluate('onAgentOutput', { agentOutput: '测试回复' });
  assert.equal(resA.driver, 'dsh-llm-json');
  assert.equal(resA.usedFallback, true);
  assert.equal(resA.error, undefined);
  assert.equal(fired, 1);
  assert.equal(engineNoKey.getRecentErrors().length, 0);

  // Case B: OpenRouter key present but endpoint returns HTTP 500 -> fallback recovers
  const enginePrimaryFail = createDefaultDecisionEngine({
    ctx,
    openRouter: {
      apiKey: 'sk-or-live',
      fetchImpl: async () => new Response('boom', { status: 500 }),
    },
  });
  enginePrimaryFail.register({
    id: 'custom_check',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput'],
    buildQuestion: () => ({ type: 'noul', instructions: '测试' }),
    threshold: { minProb: 0.75 },
    onVerdict: () => {
      fired += 1;
    },
  });

  const resB = await enginePrimaryFail.evaluate('onAgentOutput', { agentOutput: '测试回复' });
  assert.equal(resB.driver, 'dsh-llm-json');
  assert.equal(resB.usedFallback, true);
  assert.equal(resB.error, undefined);
  assert.equal(fired, 2);
  assert.equal(enginePrimaryFail.getRecentErrors().length, 1);
  assert.equal(enginePrimaryFail.getRecentErrors()[0].driver, 'openrouter-decisions');
});

test('DecisionEngine NEVER throws uncaught errors even when all drivers and callbacks fail', async () => {
  const brokenDriver: DecisionDriver = {
    name: 'broken',
    async evaluateBatch() {
      throw new Error('driver exploded');
    },
  };

  const engine = new DecisionEngine({ primaryDriver: brokenDriver });
  engine.register({
    id: 'r1',
    hook: 'onPlayerInput',
    stateFields: ['playerInput'],
    buildQuestion: () => ({ type: 'noul', instructions: 'test' }),
    onVerdict: () => {},
  });

  const res = await engine.evaluate('onPlayerInput', { playerInput: 'hello' });
  assert.match(res.error ?? '', /driver exploded/);
  assert.deepEqual(res.triggeredIds, []);
  assert.equal(engine.getRecentErrors().length, 1);

  // Also test callback throwing does not abort other callbacks or throw out of evaluate()
  const okDriver: DecisionDriver = {
    name: 'ok',
    async evaluateBatch(req) {
      const verdicts: DecisionBatchResult['verdicts'] = {};
      for (const id of Object.keys(req.questions)) {
        verdicts[id] = { type: 'noul', noul: 0.95, value: true, confidence: 0.95 };
      }
      return { driver: 'ok', verdicts, latencyMs: 1 };
    },
  };
  const cbEngine = new DecisionEngine({ primaryDriver: okDriver });
  let secondCalled = false;
  cbEngine.register({
    id: 'bad_cb',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput'],
    buildQuestion: () => ({ type: 'noul', instructions: 'a' }),
    onVerdict: () => {
      throw new Error('callback crash');
    },
  });
  cbEngine.register({
    id: 'good_cb',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput'],
    buildQuestion: () => ({ type: 'noul', instructions: 'b' }),
    onVerdict: () => {
      secondCalled = true;
    },
  });

  const cbRes = await cbEngine.evaluate('onAgentOutput', { agentOutput: 'reply' });
  assert.equal(cbRes.outcomes.bad_cb.status, 'callback_error');
  assert.equal(cbRes.outcomes.good_cb.status, 'triggered');
  assert.equal(secondCalled, true);
});

// ---------------------------------------------------------------------------
// 5. DecisionEngine filtering, minimal union state, thresholds, cooldowns
// ---------------------------------------------------------------------------

test('DecisionEngine filters via when(), builds minimal union state, checks thresholds, and enforces cooldowns', async () => {
  const requests: DecisionBatchRequest[] = [];
  let nextNoul = 0.85;
  let nextConf = 0.82;
  let returnNoop = false;

  const mockDriver: DecisionDriver = {
    name: 'mock',
    async evaluateBatch(req) {
      requests.push(req);
      const verdicts: DecisionBatchResult['verdicts'] = {};
      for (const id of Object.keys(req.questions)) {
        verdicts[id] = {
          type: 'noul',
          noul: nextNoul,
          value: nextNoul >= 0.5,
          confidence: nextConf,
        };
      }
      return { driver: 'mock', verdicts, latencyMs: 2 };
    },
  };

  const engine = new DecisionEngine({ primaryDriver: mockDriver });
  const triggers: string[] = [];

  engine.register({
    id: 'needs_prefs',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput', 'writingPrefs'],
    when: (ctx) => Boolean(ctx.writingPrefs),
    buildQuestion: () => ({ type: 'noul', instructions: 'check style' }),
    threshold: { minProb: 0.8, minConfidence: 0.75 },
    onVerdict: () => {
      triggers.push('needs_prefs');
    },
  });

  engine.register({
    id: 'cooled_rule',
    hook: 'onAgentOutput',
    stateFields: ['agentOutput', 'customTag'],
    buildQuestion: () => ({ type: 'noul', instructions: 'check custom' }),
    threshold: { minProb: 0.8, minConfidence: 0.75 },
    cooldownTurns: 2,
    onVerdict: () => {
      if (returnNoop) return false;
      triggers.push('cooled_rule');
      return true;
    },
  });

  // Turn 1: writingPrefs absent -> needs_prefs skipped; union state must NOT include writingPrefs or characters
  nextNoul = 0.72; // below minProb 0.8
  nextConf = 0.9;
  const r1 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 1,
    agentOutput: '正文内容',
    characters: [{ id: 'c1', name: '甲' }],
    extraState: { customTag: 'noir', unusedField: 'ignore-me' },
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(Object.keys(requests[0].questions), ['cooled_rule']);
  assert.deepEqual(Object.keys(requests[0].state).sort(), ['agentOutput', 'customTag']);
  assert.equal(r1.outcomes.needs_prefs.status, 'skipped_when');
  assert.equal(r1.outcomes.cooled_rule.status, 'below_threshold');
  assert.equal(triggers.length, 0);

  // Turn 2: prob high but confidence below minConfidence 0.75 -> blocked
  nextNoul = 0.92;
  nextConf = 0.6;
  const r2 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 2,
    agentOutput: '正文内容',
  });
  assert.equal(r2.outcomes.cooled_rule.status, 'below_threshold');
  assert.equal(triggers.length, 0);

  // Turn 3: passes threshold, but callback returns false (noop) -> MUST NOT stamp cooldown
  nextNoul = 0.92;
  nextConf = 0.85;
  returnNoop = true;
  const r3 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 3,
    agentOutput: '正文内容',
  });
  assert.equal(r3.outcomes.cooled_rule.status, 'noop');

  // Turn 4: still not in cooldown because turn 3 was a noop -> now triggers and stamps cooldown (2 turns: skips 5, 6)
  returnNoop = false;
  const r4 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 4,
    agentOutput: '正文内容',
  });
  assert.equal(r4.outcomes.cooled_rule.status, 'triggered');
  assert.deepEqual(triggers, ['cooled_rule']);

  // Turn 5 & 6: skipped by cooldown; zero active specs -> zero driver calls!
  const callsBeforeCooldown = requests.length;
  const r5 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 5,
    agentOutput: '正文内容',
  });
  const r6 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 6,
    agentOutput: '正文内容',
  });
  assert.equal(r5.outcomes.cooled_rule.status, 'skipped_cooldown');
  assert.equal(r6.outcomes.cooled_rule.status, 'skipped_cooldown');
  assert.equal(requests.length, callsBeforeCooldown);

  // Different scope is unaffected by g1:ch1 cooldown
  const rOtherScope = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch2',
    turnNumber: 5,
    agentOutput: '正文内容',
  });
  assert.equal(rOtherScope.outcomes.cooled_rule.status, 'triggered');

  // Turn 7 in g1:ch1: cooldown expired (7 - 4 = 3 > 2) -> runs again
  const r7 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'g1:ch1',
    turnNumber: 7,
    agentOutput: '正文内容',
  });
  assert.equal(r7.outcomes.cooled_rule.status, 'triggered');

  // Mode filtering: blocking vs async rules can be evaluated independently
  engine.register({
    id: 'blocking_gate',
    hook: 'onAgentOutput',
    mode: 'blocking',
    stateFields: ['agentOutput'],
    buildQuestion: () => ({ type: 'noul', instructions: 'blocking gate' }),
    onVerdict: () => {
      triggers.push('blocking_gate');
    },
  });
  const blockingOnly = await engine.evaluate(
    'onAgentOutput',
    { scopeKey: 'g1:ch3', turnNumber: 1, agentOutput: '正文内容' },
    { mode: 'blocking' },
  );
  assert.deepEqual(blockingOnly.evaluatedIds, ['blocking_gate']);
  assert.deepEqual(blockingOnly.triggeredIds, ['blocking_gate']);
});

// ---------------------------------------------------------------------------
// 6. All 6 default Story rules (registerDefaultStoryDecisions)
// ---------------------------------------------------------------------------

test('registerDefaultStoryDecisions wires all 6 rules with compact prompts, batching, and typed callbacks', async () => {
  const batches: DecisionBatchRequest[] = [];
  let verdictResponder: (req: DecisionBatchRequest) => Record<string, DecisionBatchResult['verdicts'][string]> =
    () => ({});

  const driver: DecisionDriver = {
    name: 'mock-story',
    async evaluateBatch(req) {
      batches.push(req);
      return {
        driver: 'mock-story',
        verdicts: verdictResponder(req),
        latencyMs: 5,
      };
    },
  };

  const leadShifts: LeadShiftEvent[] = [];
  const arcPivots: ArcPivotEvent[] = [];
  const nodeReached: FlowNodeReachedEvent[] = [];
  const flowDerailed: FlowDerailedEvent[] = [];
  const paddings: PaddingDetectedEvent[] = [];
  const styleViolations: StyleViolationEvent[] = [];

  const engine = new DecisionEngine({ primaryDriver: driver });
  const unregister = registerDefaultStoryDecisions(engine, {
    onLeadShift: (e) => {
      leadShifts.push(e);
    },
    onArcPivot: (e) => {
      arcPivots.push(e);
    },
    onFlowNodeReached: (e) => {
      nodeReached.push(e);
    },
    onFlowDerailed: (e) => {
      flowDerailed.push(e);
    },
    onPaddingDetected: (e) => {
      paddings.push(e);
    },
    onStyleViolation: (e) => {
      styleViolations.push(e);
    },
  });

  assert.deepEqual(
    engine.getSpecs().map((s) => s.id),
    [...DEFAULT_STORY_DECISION_IDS],
  );

  const baseCharacters = [
    { id: 'c_su', name: '苏砚' },
    { id: 'c_lin', name: '林晚' },
    { id: 'c_gu', name: '顾沉' },
  ];

  // --- onPlayerInput Turn 1: stay_current should NOT fire onLeadShift or stamp cooldown ---
  verdictResponder = () => ({
    lead_shift: {
      type: 'choice',
      choice: LEAD_SHIFT_STAY_KEY,
      probabilities: { [LEAD_SHIFT_STAY_KEY]: 0.9, c_lin: 0.05, c_gu: 0.03, [LEAD_SHIFT_NONE_KEY]: 0.02 },
      probability: 0.9,
      confidence: 0.9,
    },
    arc_stale_or_pivoted: { type: 'noul', noul: 0.12, value: false, confidence: 0.88 },
  });

  const p1 = await engine.evaluate('onPlayerInput', {
    scopeKey: 'game1:ch1',
    turnNumber: 1,
    playerInput: '我笑着替苏砚倒了杯茶。',
    activeDirection: { leadId: 'c_su', leadName: '苏砚', directionBrief: '试探苏砚的秘密' },
    characters: baseCharacters,
  });

  assert.equal(batches.length, 1);
  assert.deepEqual(Object.keys(batches[0].questions).sort(), ['arc_stale_or_pivoted', 'lead_shift']);
  const leadQuestion = batches[0].questions.lead_shift;
  assert.equal(leadQuestion.type, 'choice');
  // Current lead c_su is excluded from shift targets; stay_current, c_lin, c_gu, none exist
  assert.deepEqual(Object.keys(leadQuestion.criteria).sort(), [
    'c_gu',
    'c_lin',
    LEAD_SHIFT_NONE_KEY,
    LEAD_SHIFT_STAY_KEY,
  ]);
  assert.equal(p1.outcomes.lead_shift.status, 'noop');
  assert.equal(leadShifts.length, 0);
  assert.equal(arcPivots.length, 0);

  // --- onPlayerInput Turn 2: shift to 林晚 + arc pivot BOTH trigger in ONE batch ---
  verdictResponder = () => ({
    lead_shift: {
      type: 'choice',
      choice: 'c_lin',
      probabilities: { [LEAD_SHIFT_STAY_KEY]: 0.08, c_lin: 0.86, c_gu: 0.04, [LEAD_SHIFT_NONE_KEY]: 0.02 },
      probability: 0.86,
      confidence: 0.84,
    },
    arc_stale_or_pivoted: { type: 'noul', noul: 0.88, value: true, confidence: 0.81 },
  });

  const p2 = await engine.evaluate('onPlayerInput', {
    scopeKey: 'game1:ch1',
    turnNumber: 2,
    playerInput: '算了不聊茶馆了，我直接追出门叫住林晚问她昨晚去了哪。',
    activeDirection: { leadId: 'c_su', leadName: '苏砚', directionBrief: '试探苏砚的秘密' },
    characters: baseCharacters,
  });

  assert.equal(batches.length, 2);
  assert.deepEqual(p2.triggeredIds.sort(), ['arc_stale_or_pivoted', 'lead_shift']);
  assert.equal(leadShifts.length, 1);
  assert.equal(leadShifts[0].targetCharacterId, 'c_lin');
  assert.equal(leadShifts[0].targetCharacterName, '林晚');
  assert.equal(leadShifts[0].previousLeadId, 'c_su');
  assert.equal(arcPivots.length, 1);
  assert.equal(arcPivots[0].verdict.noul, 0.88);

  // --- onAgentOutput Turn 1: turnCounter < 2 skips flow_derailed, empty writingPrefs skips style_check ---
  verdictResponder = () => ({
    flow_node_reached: { type: 'noul', noul: 0.85, value: true, confidence: 0.82 },
    padding_check: { type: 'score', score: 2.2, probabilities: [0.05, 0.15, 0.6, 0.2], confidence: 0.78 },
  });

  const o1 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'game1:ch1',
    turnNumber: 1,
    agentOutput: '林晚停下脚步，回头扔给你一枚沾灰的钥匙，顺便又仔细擦了半天鞋。',
    activeFlow: { index: 0, totalNodes: 3, goal: '林晚交出旧钥匙', turnCounter: 1, maxTurns: 4 },
  });

  assert.equal(batches.length, 3);
  assert.deepEqual(Object.keys(batches[2].questions).sort(), ['flow_node_reached', 'padding_check']);
  assert.equal(o1.outcomes.flow_derailed.status, 'skipped_when');
  assert.equal(o1.outcomes.style_check.status, 'skipped_when');
  assert.equal(nodeReached.length, 1);
  assert.equal(nodeReached[0].nodeIndex, 0);
  assert.equal(nodeReached[0].goal, '林晚交出旧钥匙');
  assert.equal(paddings.length, 1);
  assert.equal(paddings[0].score, 2.2);
  assert.equal(paddings[0].severe, false);

  // --- onAgentOutput Turn 2: all 4 output rules run in ONE batched call ---
  verdictResponder = () => ({
    flow_node_reached: { type: 'noul', noul: 0.1, value: false, confidence: 0.9 },
    flow_derailed: { type: 'noul', noul: 0.86, value: true, confidence: 0.83 },
    padding_check: { type: 'score', score: 2.85, probabilities: [0.0, 0.05, 0.1, 0.85], confidence: 0.9 },
    style_check: { type: 'noul', noul: 0.89, value: true, confidence: 0.84 },
  });

  const o2 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'game1:ch1',
    turnNumber: 2,
    agentOutput: '你先捡起果子，又擦了擦哨子，心里泛起一阵难以言喻的复杂情绪——仿佛一切早已注定。',
    activeFlow: { index: 1, totalNodes: 3, goal: '潜入仓库核对账本', turnCounter: 3, maxTurns: 4 },
    writingPrefs: '短句白描，少破折号与内心总结升华。',
  });

  assert.equal(batches.length, 4);
  assert.deepEqual(Object.keys(batches[3].questions).sort(), [
    'flow_derailed',
    'flow_node_reached',
    'padding_check',
    'style_check',
  ]);
  assert.deepEqual(o2.triggeredIds.sort(), ['flow_derailed', 'padding_check', 'style_check']);
  assert.equal(flowDerailed.length, 1);
  assert.equal(flowDerailed[0].nodeIndex, 1);
  assert.equal(flowDerailed[0].turnCounter, 3);
  assert.equal(paddings.length, 2);
  assert.equal(paddings[1].score, 2.85);
  assert.equal(paddings[1].severe, true);
  assert.equal(styleViolations.length, 1);
  assert.equal(styleViolations[0].verdict.noul, 0.89);

  // Edge cases: lead_shift skips when only current lead exists; padding_check ignores score < 2.0
  verdictResponder = () => ({
    padding_check: { type: 'score', score: 1.1, probabilities: [0.2, 0.6, 0.15, 0.05], confidence: 0.9 },
  });
  const o3 = await engine.evaluate('onAgentOutput', {
    scopeKey: 'game1:ch1',
    turnNumber: 3,
    agentOutput: '他推门而入，把密信拍在桌上。',
  });
  assert.equal(o3.outcomes.padding_check.status, 'below_threshold');
  assert.equal(paddings.length, 2);

  const pSoloLead = await engine.evaluate('onPlayerInput', {
    scopeKey: 'game1:ch2',
    turnNumber: 1,
    playerInput: '我看向窗外。',
    activeDirection: { leadId: 'c_su', leadName: '苏砚' },
    characters: [{ id: 'c_su', name: '苏砚' }],
  });
  assert.equal(pSoloLead.outcomes.lead_shift.status, 'skipped_question');

  // Disposer unregisters all 6 rules
  unregister();
  assert.equal(engine.getSpecs().length, 0);
});
