import fs from 'node:fs';
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import { createManagedTaskRunner } from './managed-task.ts';
import { parseCharacterDesign, type CharacterDesignRunner } from '../../../src/tarven/llm-driver.ts';
import { buildDesignCharacterPrompt } from '../../../src/tarven/prompts.ts';

export const CHARACTER_PRESET = 'tarven-character';
const text = { type: 'string' } as const;
const strings = { type: 'array', items: text } as const;
export const CHARACTER_DESIGN_SCHEMA = {
  type: 'object',
  properties: {
    template: {
      type: 'object',
      properties: {
        suggestedName: text, gender: text, identity: text, appearance: text,
        personality: text, relationshipDynamic: text, narrativeHook: text,
      },
      required: ['suggestedName', 'gender', 'identity', 'appearance', 'personality', 'relationshipDynamic', 'narrativeHook'],
      additionalProperties: false,
    },
    candidateKeywords: strings, explorationKeywords: strings, hypothesisRefs: strings,
    rationale: text, freeformNotes: { type: 'string' },
  },
  required: ['template', 'candidateKeywords', 'explorationKeywords', 'hypothesisRefs', 'rationale', 'freeformNotes'],
  additionalProperties: false,
} satisfies ObjectJsonSchema;

/** Character-specific retrieval context; lifecycle is shared with other consultations. */
export function createCharacterDesignRunner(ctx: any, directory: string, timeoutMs = 180000, config?: any): CharacterDesignRunner {
  const run = createManagedTaskRunner(ctx, timeoutMs, config);
  return async params => {
    fs.accessSync(directory, fs.constants.R_OK);
    if (!fs.statSync(directory).isDirectory()) throw new Error('人物资料库路径必须是目录');
    return parseCharacterDesign(await run({
      input: params.input,
      namePrefix: 'character', taskName: '人物设计',
      label: `角色设计：${params.input.roleInStory}`,
      cwd: directory, preset: CHARACTER_PRESET,
      prompt: buildDesignCharacterPrompt(params), schema: CHARACTER_DESIGN_SCHEMA,
    }));
  };
}
