import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { PromptDrivenLlmDriver } from '../src/tarven/llm-driver.ts';

const driver = new PromptDrivenLlmDriver();
const cases = [
  {
    name: 'feedback', json: true,
    run: () => driver.analyzeFeedback({
      domain: 'character', agentPrompt: '', currentMemory: '', currentHypotheses: '',
      currentSummary: '', target: { type: 'character', id: 'opponent' }, feedbackEventId: 'feedback-1',
      feedback: { feedbackId: 'feedback-1', uiEntry: 'character_card', polarity: 'dislike',
        continueSeeingRating: 'high', freeText: '希望继续看到对手戏' },
    }),
    response: { actualKeywords: ['对手戏'], judgment: 'undetermined', conclusionSummary: '需要更多证据',
      applicableConditions: [], counterExamples: [], uncertainty: 'high', hypothesisFeature: '对手戏',
      alternativeExplanations: [], questionsToTest: [] },
  },
  {
    name: 'character', json: true,
    run: () => driver.designCharacter({ agentPrompt: '', summaryMd: '', hypothesesMd: '',
      input: { worldContext: '世界', roleInStory: '角色' } }),
    response: { suggestedName: '角色甲', identity: '旅人', appearance: '灰衣', personality: '谨慎',
      relationshipDynamic: '同行', narrativeHook: '失踪信件', candidateKeywords: ['谨慎'],
      explorationKeywords: [], rationale: '符合当前情境', freeformNotes: '' },
  },
  {
    name: 'world', json: true,
    run: () => driver.consultWorld({ agentPrompt: '', worldSummary: '', characterSummary: '',
      plotSummary: '', input: { context: '世界' } }),
    response: { proposals: [{ id: 'p1', title: '港湾', genre: '调查', coreConflict: '契约纠纷',
      openingHook: '收到来信', matchedKeywords: ['契约'], explorationElement: '旧港' }],
      rationale: '符合当前情境', freeformNotes: '' },
  },
  {
    name: 'scene', json: true,
    run: () => driver.consultScene({ agentPrompt: '', sceneSummary: '', input: { scenePurpose: '调查' } }),
    response: { suggestedLocation: '栈桥', atmosphere: '阴冷', sensoryDetails: ['潮声'],
      stagingDynamic: '两人相对', candidateKeywords: ['阴冷'], rationale: '符合当前情境', freeformNotes: '' },
  },
  {
    name: 'co-creation', json: true,
    run: () => driver.runCoCreationTurn({ worldSummaryPref: '', characterSummaryPref: '',
      plotSummaryPref: '', writingSummaryPref: '', currentDraft: { worldSummary: '已有草案' },
      conversationHistory: [] }),
    response: { reply: '你想要怎样的世界？', title: '', worldSummary: '', protagonistSummary: '',
      openingSummary: '', toneNotes: '', readyToStart: false },
  },
  {
    name: 'opening', json: false,
    run: () => driver.generateActOneOpening({ systemPromptPrefix: '', title: '开篇', worldMd: '',
      directionMd: '', protagonistSummary: '', openingSummary: '', trailingPreferenceContext: '' }),
    response: '模型生成的开篇正文',
  },
  {
    name: 'narrative', json: false,
    run: () => driver.generateNarrativeTurn({ systemPromptPrefix: '', worldMd: '', directionMd: '',
      storyMd: '', attentionMd: '', trailingPreferenceContext: '', playerInput: '调查', toolOutputs: [] }),
    response: '模型生成的后续正文',
  },
];

function completion(content: unknown) {
  return Response.json({ choices: [{ message: { content } }] });
}

describe('DeepSeek-only execution', () => {
  let previousKey: string | undefined;
  beforeEach(() => {
    previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'test-key';
  });
  afterEach(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  });

  for (const task of cases) {
    it(`${task.name}: uses only the DeepSeek result`, async (t) => {
      const fetchMock = t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        assert.equal(url, 'https://api.deepseek.com/chat/completions');
        const request = JSON.parse(String(init?.body));
        assert.equal(request.model, 'deepseek-chat');
        assert.equal(Boolean(request.response_format), task.json);
        return completion(task.json ? JSON.stringify(task.response) : task.response);
      });
      const result = await task.run();
      if (task.json) {
        // No hardcoded attribution or previous-draft substitution may override model output.
        if (task.name === 'feedback') assert.equal((result as { judgment: string }).judgment, 'undetermined');
        if (task.name === 'co-creation') assert.equal((result as { worldSummary: string }).worldSummary, '');
        assert.equal(typeof result, 'object');
      } else assert.equal(result, task.response);
      assert.equal(fetchMock.mock.callCount(), 1);
    });

    it(`${task.name}: rejects a missing key without sending a request`, async (t) => {
      delete process.env.DEEPSEEK_API_KEY;
      const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
        throw new Error('Unexpected request');
      });
      await assert.rejects(task.run, /DEEPSEEK_API_KEY/);
      assert.equal(fetchMock.mock.callCount(), 0);
    });

    for (const failure of [
      { name: 'HTTP failure', response: () => new Response(null, { status: 503 }), error: /HTTP 503/ },
      { name: 'empty output', response: () => completion('   '), error: /空内容/ },
      { name: 'missing output', response: () => Response.json({ choices: [] }), error: /空内容/ },
      { name: 'network failure', response: () => { throw new Error('Network unavailable'); }, error: /Network unavailable/ },
      { name: 'timeout', response: () => { throw new DOMException('Request timed out', 'AbortError'); }, error: /Request timed out/ },
    ]) {
      it(`${task.name}: propagates ${failure.name} without another attempt`, async (t) => {
        const fetchMock = t.mock.method(globalThis, 'fetch', async () => failure.response());
        await assert.rejects(task.run, failure.error);
        assert.equal(fetchMock.mock.callCount(), 1);
      });
    }

    if (task.json) {
      for (const content of ['not JSON', 'null', '[]', '{}']) {
        it(`${task.name}: rejects invalid structured output ${content}`, async (t) => {
          const fetchMock = t.mock.method(globalThis, 'fetch', async () => completion(content));
          await assert.rejects(task.run);
          assert.equal(fetchMock.mock.callCount(), 1);
        });
      }
    }
  }
});
