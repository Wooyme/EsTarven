import * as BashTool from '@deepseek-ai/dsh-tool-bash';
import * as FileTools from '@deepseek-ai/dsh-tool-fs';
import { OBSERVER_AGENT_PROMPTS } from '../../../src/tarven/prompts.ts';
import { OBSERVER_DOMAINS, type ObserverDomain } from '../../../src/tarven/types.ts';
import { parseFeedbackAnalysis } from '../../../src/tarven/llm-driver.ts';
import { installObserverReadTools, observerReadTools } from './observer-tools';

export const name = 'tarven-observer-agent';
export const inject = ['tools', 'systemPrompt', 'tarven'];
export async function apply(ctx: any, config: { domain: ObserverDomain }) {
  if (!OBSERVER_DOMAINS.includes(config.domain)) throw new Error('未知观察领域');
  await ctx.plugin(BashTool, { enableRunInBackground: false, promoteOnTimeout: false });
  await ctx.plugin(FileTools, { readImage: false, applyPatch: true });
  installObserverReadTools(ctx, config.domain);
  ctx.systemPrompt.section({
    name: `tarven-${config.domain}-observer`, order: 0, complete: true, interpolate: false,
    text: OBSERVER_AGENT_PROMPTS[config.domain] + `
本次仅分析本领域显式反馈。依据提供的记忆、假设、摘要、反馈、曝光证据与工具读取的资料，不构思新设定、不推进故事。
可按需使用 ${observerReadTools[config.domain].join('、')} 读取资料，自行填写 ID。read_story_message 只需 messageId，返回消息正文；评价对象类型为 story_message 时，其 ID 就是 messageId。设定读取工具返回当前设定，不代表玩家当时看到的内容；评价以实际曝光证据为准。构思内容不等于已确认的故事事实。
保留证据中已知人物、组织或其他具有主观能动性的主体与信息、事件的归属关联；归属未知时不得编造。
使用 bash、read、write、edit、apply_patch 直接维护当前目录的 MEMORY.md、HYPOTHESES.md、SUMMARY.md。先读后改，保留无关偏好，根据反馈修正、合并和精炼。文档不要写事件编号、假设编号或机器引用。不得修改运行状态 JSON、AGENT.md、其他领域或世界文件，不调用 Story 工具、不委派其他 Agent、不申请升级权限。scope 为 current_game 时不更新 SUMMARY.md。重试时以现有文件为准，避免重复追加。
文件操作完成后调用 structured_output 报告本次分析，仅用于 events 日志，宿主不会用返回值改写文档。`,
  });
  ctx.on('agent/created', ({ agent }: any) => {
    agent.session.append('sandbox/mode', { mode: 'workspace-write' });
    agent.ctx.tools.restrict({ allow: ['bash', 'read', 'write', 'edit', 'apply_patch', ...observerReadTools[config.domain]] });
    agent.ctx.tools.guard((exec: any) => {
      if (exec.arguments?.sandbox_permissions && exec.arguments.sandbox_permissions !== 'workspace-write') return 'Observer 不允许升级权限';
      if (exec.name !== 'structured_output') return;
      try { parseFeedbackAnalysis(exec.arguments, config.domain); }
      catch (error) { return (error as Error).message; }
    });
  });
}
