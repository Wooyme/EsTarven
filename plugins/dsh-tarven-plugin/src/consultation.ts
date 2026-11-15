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

export const SCENE_INPUT_SCHEMA = {
  name: {type:'string',required:true,description:'空间名称'},
  spaceType: {type:'string',required:true,description:'空间类型'},
  parentSceneId: {oneOf:[{type:'string'},{type:'null'}],required:true,description:'父空间 ID，顶层为 null'},
  owner: {type:'string',required:true,description:'归属名字'},
  spatialConstraints: {type:'string',description:'必要物理空间约束，不包含剧情目的或人物'},
};
export const SCENE_SCHEMA = {type:'object',properties:{structure:text,atmosphere:text},required:['structure','atmosphere'],additionalProperties:false} satisfies ObjectJsonSchema;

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
        label: `场景构思：${params.input.name}`, preset: 'tarven-scene',
        prompt: buildConsultScenePrompt(params), schema: SCENE_SCHEMA,
      }));
    },
  };
}
