import { defineTool } from "@deepseek-ai/dsh-tools";
import { SCENE_CONSULTANT_PROMPT } from "../../../src/tarven/prompts.ts";
import { parseSceneConsultation } from "../../../src/tarven/llm-driver.ts";

export const name = "tarven-consultation-agent";
export const inject = ["tools", "systemPrompt", "tarven"];

/** Preset-owned composition also applies when a native child is restored. */
export function apply(ctx: any, config: { domain: "scene" }) {
  if (config.domain !== "scene")
    throw new Error("未知构思领域");

  ctx.systemPrompt.section({
    name: `tarven-${config.domain}`,
    order: 0,
    complete: true,
    interpolate: false,
    text:
      SCENE_CONSULTANT_PROMPT +
      `
你是 Story 委托的独立构思顾问。依据本领域请求明确提供的信息，提出可供 Story 选择的建议。
保持已确认事实与连续性，不重设已有世界，不把新建议说成已经发生的事实。不自行保存设定、修改偏好或推进故事正文。
可以调用 read_scene_context 读取父 Story 所属故事的世界观、主体和人物资料；只有这个只读工具与 structured_output 可用。不得调用 design_character、文件写入或其他 Story 操作，也不得委派 Agent。
完成后必须调用 structured_output 提交完整结果。参数必须为合法 JSON，正文引用使用中文引号「」，ASCII 双引号与换行必须正确转义。
每个必要文本字段必须有实质内容。历史会话中没有该工具时只回答追问，不声称更新了故事设定。`,
  });
  ctx.tools.register(
    defineTool({
      name: "read_scene_context",
      description:
        "只读查询当前故事世界观、主体目录或主体的人物档案，不能创建人物",
      parameters: {
        section: {
          type: "string",
          enum: ["world", "subjects", "subject"],
          required: true,
        },
        subjectId: { type: "string", description: "读取单个主体时提供" },
        offset: { type: "number", description: "主体目录偏移，首次0" },
      },
      output: {
        schema: { type: "string" },
        render: (_: any, value: any) => [{ type: "text", text: value }],
      },
      execute: async (args: any, exec: any) => {
        const parent = exec.agent.session.header.parentSession;
        if (!parent) throw Error("场景顾问没有绑定父故事会话");
        return JSON.stringify(ctx.tarven.readSceneContext(parent, args));
      },
    }),
  );
  ctx.on("agent/created", ({ agent }: any) => {
    agent.session.append("sandbox/mode", { mode: "read-only" });
    // Hide inherited tools; the activation-local structured_output remains available.
    agent.ctx.tools.restrict({
      allow: ["read_scene_context"],
    });
    agent.ctx.tools.guard((exec: any) => {
      if (exec.name !== "structured_output") return undefined;
      try {
        parseSceneConsultation(exec.arguments);
      } catch (error) {
        return (error as Error).message;
      }
      return undefined;
    });
  });
}
