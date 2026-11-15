import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import { parseWorldConsultation, parseSceneConsultation, type ConsultationRunners } from '../../../src/tarven/llm-driver.ts';
import { buildConsultWorldPrompt, buildConsultScenePrompt } from '../../../src/tarven/prompts.ts';
import { createManagedTaskRunner } from './managed-task.ts';

const text = { type: 'string' } as const;
const strings = { type: 'array', items: text } as const;
export const WORLD_SCHEMA = {
  type: 'object',
  properties: {
    proposals: { type: 'array', description: '必须且只能包含一个候选', items: {
      type: 'object', properties: {
        id: text, title: text, genre: text, coreConflict: text, openingHook: text,
        matchedKeywords: strings, explorationElement: text,
      },
      required: ['id', 'title', 'genre', 'coreConflict', 'openingHook', 'matchedKeywords', 'explorationElement'],
      additionalProperties: false,
    } },
    rationale: text, freeformNotes: text,
  },
  required: ['proposals', 'rationale', 'freeformNotes'], additionalProperties: false,
} satisfies ObjectJsonSchema;

export const SCENE_SCHEMA = {
  type: 'object', properties: {
    suggestedLocation: text, atmosphere: text, sensoryDetails: strings,
    stagingDynamic: text, candidateKeywords: strings, rationale: text, freeformNotes: text,
  },
  required: ['suggestedLocation', 'atmosphere', 'sensoryDetails', 'stagingDynamic', 'candidateKeywords', 'rationale', 'freeformNotes'],
  additionalProperties: false,
} satisfies ObjectJsonSchema;

export function createConsultationRunners(ctx: any, timeoutMs = 180000, config?: any): ConsultationRunners {
  const run = createManagedTaskRunner(ctx, timeoutMs, config);
  return {
    async consultWorld(params) {
      return parseWorldConsultation(await run({
        input: params.input, namePrefix: 'world', taskName: '世界构思',
        label: `世界构思：${params.input.context}`, preset: 'tarven-world',
        prompt: buildConsultWorldPrompt(params), schema: WORLD_SCHEMA,
      }));
    },
    async consultScene(params) {
      return parseSceneConsultation(await run({
        input: params.input, namePrefix: 'scene', taskName: '场景构思',
        label: `场景构思：${params.input.scenePurpose}`, preset: 'tarven-scene',
        prompt: buildConsultScenePrompt(params), schema: SCENE_SCHEMA,
      }));
    },
  };
}
