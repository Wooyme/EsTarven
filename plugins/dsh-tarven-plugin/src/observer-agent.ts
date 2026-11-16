import { OBSERVER_AGENT_PROMPTS } from '../../../src/tarven/prompts.ts';
import { OBSERVER_DOMAINS, type ObserverDomain } from '../../../src/tarven/types.ts';
import { parseFeedbackAnalysis } from '../../../src/tarven/llm-driver.ts';

export const name = 'tarven-observer-agent';
export const inject = ['tools', 'systemPrompt'];
export function apply(ctx: any, config: { domain: ObserverDomain }) {
  if (!OBSERVER_DOMAINS.includes(config.domain)) throw new Error('未知观察领域');
  ctx.systemPrompt.suppressRuntimeContext();
  ctx.systemPrompt.section({
    name: `tarven-${config.domain}-observer`, order: 0, complete: true, interpolate: false,
    text: OBSERVER_AGENT_PROMPTS[config.domain] + `
本次仅分析本领域显式反馈。只依据提供的记忆、假设、摘要、反馈与曝光证据，不构思新设定、不推进故事。
保留证据中已知人物、组织或其他具有主观能动性的主体与信息、事件的归属关联；归属未知时不得编造。
不得读写文件、调用 Story 工具或委派其他 Agent。分析结果由宿主验证并保存。
必须调用 structured_output 提交完整结果。历史会话没有该工具时只解释已有分析，不声称修改了偏好。`,
  });
  ctx.on('agent/created', ({ agent }: any) => {
    agent.session.append('sandbox/mode', { mode: 'read-only' });
    agent.ctx.tools.restrict({ allow: [] });
    agent.ctx.tools.guard((exec: any) => {
      if (exec.name !== 'structured_output') return;
      try { parseFeedbackAnalysis(exec.arguments, config.domain); }
      catch (error) { return (error as Error).message; }
    });
  });
}
