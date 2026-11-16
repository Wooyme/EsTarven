import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import { parseFeedbackAnalysis, type FeedbackAnalysisRunner } from '../../../src/tarven/llm-driver.ts';
import { buildFeedbackAnalysisPrompt } from '../../../src/tarven/prompts.ts';
import type { ObserverDomain } from '../../../src/tarven/types.ts';
import { createManagedTaskRunner } from './managed-task.ts';

const text = { type: 'string' } as const;
const strings = { type: 'array', items: text } as const;
export function feedbackSchema(domain: ObserverDomain): ObjectJsonSchema {
  const hypothesis = { category: { type: 'string', enum: ['appearance', 'personality'] },
    feature: text, keywords: strings, explanation: text, applicableConditions: strings, counterExamples: strings };
  const properties = {
    actualKeywords: strings,
    judgment: { type: 'string', enum: ['like', 'dislike', 'uninterested', 'want_more', 'continuity_sensitive', 'undetermined'] },
    conclusionSummary: text, applicableConditions: strings, counterExamples: strings,
    uncertainty: { type: 'string', enum: ['low', 'medium', 'high', 'insufficient_evidence'] },
    hypothesisFeature: text, alternativeExplanations: strings, questionsToTest: strings,
    ...(domain === 'character' ? { characterHypotheses: { type: 'array', items: {
      type: 'object', properties: hypothesis, required: Object.keys(hypothesis), additionalProperties: false,
    } } } : {}),
  };
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } as ObjectJsonSchema;
}

export function createFeedbackAnalysisRunner(ctx: any, config?: any, timeoutMs = config?.observerTimeoutMs ?? 600000): FeedbackAnalysisRunner {
  const run = createManagedTaskRunner(ctx, timeoutMs, config);
  const shutdown = new AbortController();
  ctx.on('dispose', () => shutdown.abort(new Error('偏好分析已停止')));
  return async (params, context) => {
    let nativeSessionId = '';
    const structured = await run({
      input: { parentSessionId: context.parentSessionId,
        signal: context.signal ? AbortSignal.any([context.signal, shutdown.signal]) : shutdown.signal },
      namePrefix: `${params.domain}-observer`, modelRole: `${params.domain}Observer`,
      cwd: params.directory, taskName: '偏好分析', label: '阅读偏好分析', preset: `tarven-${params.domain}-observer`,
      prompt: buildFeedbackAnalysisPrompt(params) + '\n请调用 structured_output 提交结果。',
      schema: feedbackSchema(params.domain), onStarted: id => { nativeSessionId = id; },
    });
    return { analysis: parseFeedbackAnalysis(structured, params.domain), nativeSessionId };
  };
}
