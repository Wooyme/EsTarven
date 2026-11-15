import * as BashTool from '@deepseek-ai/dsh-tool-bash';
import { parseCharacterDesign } from '../../../src/tarven/llm-driver.ts';
import { OBSERVER_AGENT_PROMPTS } from '../../../src/tarven/prompts.ts';

export const name = 'tarven-character-agent';
export const inject = ['tools', 'systemPrompt'];

/** Installed only in the character preset, including when DSH restores its history. */
export async function apply(ctx: any) {
  await ctx.plugin(BashTool, { enableRunInBackground: false, promoteOnTimeout: false });
  ctx.systemPrompt.section({
    name: 'tarven-character', order: 0, complete: true, interpolate: false,
    text: OBSERVER_AGENT_PROMPTS.character + `
你是独立角色设计者。先阅读当前目录 README.md 和 AGENTS.md，再根据人物假设使用 bash 执行 rg/find/cat/ls 检索和阅读命中文档。
外貌穿搭查 search/appearance，其他特征查 search/personality，背景可查 search/description。正文英文，请自行翻译查询，去重并限制输出。
找到足够灵感后及时收敛，无需穷举匹配。工具持续失败必须报错。
最终选定 1 个角色文档，同时采用该角色的 Appearance 与 Personality：有 human 条目优先用 human，其次是 anonymized，最后才用 Qwen 的总结。
不要自己额外添加或扩写 appearance 和 personality，翻译为中文时只从源数据中去除原角色姓名及“世界观”不符合当前故事世界观的部分，保持源条目原本的简短篇幅；解释中不得透露原作名称或原角色名。
整个 shell 为只读环境，/tmp 也不可写；使用管道、进程替换或内存中的集合完成筛选，不创建临时文件，不申请更高权限。
完成设计后必须调用 structured_output 提交符合 schema 的完整设计，失败时不要提交。工具参数必须是合法 JSON；正文引用使用中文引号「」，字符串里的 ASCII 双引号和换行必须正确转义，不在 JSON 字符串中插入未转义的引号。各字段避免重复叙述，设计依据简洁说明即可。
历史会话中未提供该工具时，只回答追问，不声称已更新故事人物档案。`,
  });
  ctx.on('agent/created', ({ agent }: any) => {
    const scope = agent.ctx;
    agent.session.append('sandbox/mode', { mode: 'read-only' });
    // Keep preset bash and the activation-local structured_output; hide other inherited tools.
    scope.tools.restrict({ allow: ['bash'] });
    let searched = false;
    scope.on('tools/result', (exec: any, result: any) => {
      if (exec.name === 'bash' && !result.isError) searched = true;
    });
    scope.tools.guard((exec: any) => {
      if (exec.arguments?.sandbox_permissions && exec.arguments.sandbox_permissions !== 'read-only') {
        return '人物资料检索不允许升级权限';
      }
      if (exec.name === 'structured_output') {
        if (!searched) return '请先使用 shell 检索人物资料库';
        try { parseCharacterDesign(exec.arguments); } catch (error) { return (error as Error).message; }
      }
      return undefined;
    });
  });
}
