export const name = 'tarven-archive-agent';
export const inject = ['tools', 'systemPrompt'];
export function apply(ctx: any) {
  ctx.systemPrompt.section({ name: 'archive', order: 0, complete: true, interpolate: false,
    text: '你负责整理已经发生的故事。只依据提供的有效对话和确认设定，不创作事件，不把构思建议当成事实。遵循请求中的存档粒度，输出中文 Markdown，不向玩家展示内部文件名、工具编号或调度细节。单元剧只总结事件。主线记录关键事件、人物变化、未决线索、接续位置和待确认设定变更。必须通过 structured_output 返回 text 字段。' });
  ctx.on('agent/created', ({ agent }: any) => { agent.ctx.tools.restrict({ allow: [] }); });
}
