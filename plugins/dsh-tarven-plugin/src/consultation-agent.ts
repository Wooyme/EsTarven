import { OBSERVER_AGENT_PROMPTS, SCENE_CONSULTANT_PROMPT } from '../../../src/tarven/prompts.ts';
import { parseWorldConsultation, parseSceneConsultation } from '../../../src/tarven/llm-driver.ts';

export const name = 'tarven-consultation-agent';
export const inject = ['tools', 'systemPrompt'];

/** Preset-owned composition also applies when a native child is restored. */
export function apply(ctx: any, config: { domain: 'world' | 'scene' }) {
  if (config.domain !== 'world' && config.domain !== 'scene') throw new Error('未知构思领域');
  const parse = config.domain === 'world' ? parseWorldConsultation : parseSceneConsultation;
  ctx.systemPrompt.section({
    name: `tarven-${config.domain}`, order: 0, complete: true, interpolate: false,
    text: (config.domain === 'scene' ? SCENE_CONSULTANT_PROMPT : OBSERVER_AGENT_PROMPTS.world) + `
你是 Story 委托的独立构思顾问。依据本领域请求明确提供的信息，提出可供 Story 选择的建议。
保持已确认事实与连续性，不重设已有世界，不把新建议说成已经发生的事实。不自行保存设定、修改偏好或推进故事正文。
只使用提供的上下文；没有检索或文件读写任务，不调用其他 Story 工具，不委派其他 Agent。
完成后必须调用 structured_output 提交完整结果。参数必须为合法 JSON，正文引用使用中文引号「」，ASCII 双引号与换行必须正确转义。
每个必要文本字段必须有实质内容，freeformNotes 可为空。历史会话中没有该工具时只回答追问，不声称更新了故事设定。`,
  });
  ctx.on('agent/created', ({ agent }: any) => {
    agent.session.append('sandbox/mode', { mode: 'read-only' });
    // Hide inherited tools; the activation-local structured_output remains available.
    agent.ctx.tools.restrict({ allow: [] });
    agent.ctx.tools.guard((exec: any) => {
      if (exec.name !== 'structured_output') return undefined;
      try { parse(exec.arguments); } catch (error) { return (error as Error).message; }
      return undefined;
    });
  });
}
