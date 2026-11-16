import type { ObjectJsonSchema } from "@deepseek-ai/dsh-tools";
import {
  parseSceneConsultation,
  type ConsultationRunners,
} from "../../../src/tarven/llm-driver.ts";
import {
  buildConsultScenePrompt,
} from "../../../src/tarven/prompts.ts";
import { createManagedTaskRunner } from "./managed-task.ts";

const text = { type: "string" } as const;
export const SCENE_INPUT_SCHEMA = {
  name: { type: "string", required: true, description: "空间名称" },
  spaceType: { type: "string", required: true, description: "空间类型" },
  parentSceneId: {
    oneOf: [{ type: "string" }, { type: "null" }],
    required: true,
    description: "父空间 ID，顶层为 null",
  },
  spatialConstraints: {
    type: "string",
    description: "必要物理空间约束，不包含剧情目的或人物",
  },
};
export const SCENE_SCHEMA = {
  type: "object",
  properties: {
    structure: text,
    atmosphere: text,
    ownerId: text,
    newSubject: {
      type: "object",
      properties: { name: text, kind: text, knownFacts: { type: "string" } },
      required: ["name", "kind", "knownFacts"],
      additionalProperties: false,
    },
  },
  required: ["structure", "atmosphere"],
  additionalProperties: false,
} satisfies ObjectJsonSchema;

export function createConsultationRunners(
  ctx: any,
  timeoutMs = 180000,
  config?: any,
): ConsultationRunners {
  const run = createManagedTaskRunner(ctx, timeoutMs, config);
  return {
    async consultScene(params) {
      return parseSceneConsultation(
        await run({
          input: params.input,
          namePrefix: "scene",
          taskName: "场景构思",
          label: `场景构思：${params.input.name}`,
          preset: "tarven-scene",
          prompt: buildConsultScenePrompt(params),
          schema: SCENE_SCHEMA,
        }),
      );
    },
  };
}
