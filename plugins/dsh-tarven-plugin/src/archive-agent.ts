import { defineTool } from "@deepseek-ai/dsh-tools";
export const name = "tarven-archive-agent";
export const inject = ["tools", "systemPrompt", "tarven"];
const str = { type: "string", required: true } as const;
export function apply(ctx: any) {
  ctx.systemPrompt.section({
    name: "archive",
    order: 0,
    complete: true,
    interpolate: false,
    text: `你是章节整理者，负责把已经发生的故事整理为可查阅的事件与主体资料，不设计人物或续写剧情。
先调用 read_chapter_source 分页读完全部原文。每条 EventLog 写清谁做了什么或谁遭遇了什么，ownerIds 指向这些叙述主体，可多人共有；参与者不自动成为 owner。猜测和传闻保留为说话者的说法。
主体是具有主观能动性的个人、生物、智慧造物、群体或神秘意志。复用已有主体；原文中新出现而尚无档案者可登记为简单主体，只记录已有称呼、描述和行为。地点与物件本身不是主体。玩家资料由玩家维护。
每条事件引用 sourceRanges，行号从 1 开始、包含两端，可引用多个范围。仅当原文明确表明简单主体就是已有角色时，提交 eventTransfers（fromSubjectId、toCharacterId）；目标必须已有完整人物档案。
单元剧只记录允许范围内的已有主体事件，不修改主体或设定。
调用 set_chapter_archive 保存完整草稿，与玩家自然对话调整并展示事件与变更；确认后才发布。面向玩家不展示内部编号或文件路径。`,
  });
  const output = {
    schema: { type: "string" as const },
    render: (_: any, v: any) => [{ type: "text" as const, text: v }],
  };
  ctx.tools.register(
    defineTool({
      name: "read_chapter_source",
      description: "按行分页读取本章原文和主体目录",
      parameters: { offset: { type: "number", description: "起始行，首次1" } },
      output,
      execute: async (a: any, e: any) =>
        JSON.stringify(
          await ctx.tarven.readSummarySource(e.agent.id, a.offset),
        ),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: "set_chapter_archive",
      description: "保存完整事件归档草稿，等待确认",
      parameters: {
        sourceId: str,
        continuation: { type: "string" },
        events: {
          type: "array",
          required: true,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: str,
              chapterId: str,
              text: str,
              ownerIds: {
                type: "array",
                required: true,
                items: { type: "string" },
              },
              participantIds: { type: "array", items: { type: "string" } },
              sourceRanges: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    startLine: { type: "number", required: true },
                    endLine: { type: "number", required: true },
                  },
                },
              },
            },
          },
        },
        subjects: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: str,
              name: str,
              kind: str,
              knownFacts: str,
            },
          },
        },
        eventTransfers: {
          type: "array",
          description: "将简单主体的全部事件直接转给已有角色，单元剧必须为空",
          items: {
            type: "object",
            additionalProperties: false,
            properties: { fromSubjectId: str, toCharacterId: str },
          },
        },
        changes: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: str,
              type: {
                type: "string",
                enum: ["world", "character", "location"],
                required: true,
              },
              content: { type: "string" },
              structure: { type: "string" },
              atmosphere: { type: "string" },
            },
          },
        },
      },
      output,
      execute: (a: any, e: any) => ctx.tarven.saveSummary(e.agent, a),
    }),
  );
  ctx.on("agent/created", ({ agent }: any) =>
    agent.ctx.tools.restrict({
      allow: ["read_chapter_source", "set_chapter_archive"],
    }),
  );
}
