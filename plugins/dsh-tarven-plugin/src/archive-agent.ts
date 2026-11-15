import { defineTool } from '@deepseek-ai/dsh-tools';
export const name = 'tarven-archive-agent';
export const inject = ['tools', 'systemPrompt', 'tarven'];
export function apply(ctx: any) {
  ctx.systemPrompt.section({ name: 'archive', order: 0, complete: true, interpolate: false,
    text: '你负责整理已经发生的故事。先调用 read_chapter_source 分页读完有效历史。只依据记录和确认设定，不创作事件，不把构思当事实。主线总结关键事件、人物变化、未决线索和接续位置，可提出已有设定变更；单元剧只总结事件，不修改设定。与玩家自然对话，每次调整后调用 set_chapter_summary，并展示完整中文 Markdown 总结与变更。内容只记录在当前会话，玩家点击确认归档才发布。不得暴露内部文件名、编号或调度细节。' });
  ctx.tools.register(defineTool({ name: 'read_chapter_source', description: '分页读取本章有效历史与设定',
    parameters: { offset: { type: 'number', description: '记录偏移，首次为零' } },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: value }] },
    execute: async (args: any, exec: any) => JSON.stringify(await ctx.tarven.readSummarySource(exec.agent.id, args.offset)) }));
  ctx.tools.register(defineTool({ name: 'set_chapter_summary', description: '在当前会话中记录最新总结，等待玩家确认归档',
    parameters: { text: { type: 'string', required: true, description: '完整章节总结' },
      changes: { type: 'array', description: '已有设定变更，单元剧必须为空', items: { type: 'object', properties: {
        id: { type: 'string', required: true }, type: { type: 'string', enum: ['world','character','location'], required: true }, content: { type: 'string', description:'世界或人物变更全文；场景请使用 structure 和 atmosphere' }, structure:{type:'string',description:'空间结构，场景变更必填'},atmosphere:{type:'string',description:'通常氛围，场景变更必填'}
      }, additionalProperties: false } } },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: value }] },
    execute: async (args: any, exec: any) => { for(const x of args.changes || []) if(x.type==='location' ? !x.structure?.trim() || !x.atmosphere?.trim() : !x.content?.trim()) throw Error('变更缺少 content 或 structure/atmosphere'); return ctx.tarven.saveSummary(exec.agent, args); } }));
  ctx.on('agent/created', ({ agent }: any) => { agent.ctx.tools.restrict({ allow: ['read_chapter_source', 'set_chapter_summary'] }); });
}
