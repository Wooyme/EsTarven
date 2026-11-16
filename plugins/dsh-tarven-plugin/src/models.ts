import z from '@deepseek-ai/schemastery';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';

export const MODEL_ROLES = {
  coCreation: '开篇共创 Agent', story: '故事正文 Agent', archive: '章节整理 SubAgent',
  character: '人物设计 SubAgent', world: '世界构思 SubAgent', scene: '场景构思 SubAgent',
  characterObserver: '人物偏好分析 Agent', plotObserver: '情节偏好分析 Agent',
  worldObserver: '世界偏好分析 Agent', sceneObserver: '场景偏好分析 Agent', writingObserver: '文笔偏好分析 Agent',
} as const;
export type ModelRole = keyof typeof MODEL_ROLES;
export interface ModelRoute { provider?: string; model?: string }
export type ModelRoutes = Partial<Record<ModelRole, ModelRoute>>;
export const Config = z.object({
  observerTimeoutMs: z.number().min(1).default(600000).description('Observer 超时毫秒数'),
  workspaceDirectory: z.string().required(),
  personaCapsDirectory: z.string().required(),
  models: z.object(Object.fromEntries(Object.entries(MODEL_ROLES).map(([key, label]) => [key,
    z.object({
      provider: z.string().description('DSH 中已配置的 Provider ID；留空沿用默认提供方'),
      model: z.string().description('模型 ID；留空沿用默认模型'),
    }).description(label),
  ]))).default({}).description('各 Agent 的模型；留空时，对话沿用会话模型，SubAgent 沿用父会话模型，偏好分析沿用父会话模型').volatile(),
});

/** Read live configuration at the call boundary, without persisting inherited routes. */
export function modelRoute(config: any, role: ModelRole, fallback: ModelRoute = {}) {
  const models: ModelRoutes = config.models?.get() ?? {};
  const route = models[role];
  const provider = route?.provider?.trim() || fallback.provider;
  const model = route?.model?.trim() || fallback.model;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

export function createDshCompletion(ctx: any, config: any) {
  return async (params: { prompt: string; jsonMode?: boolean; timeoutMs?: number }, role: string) => {
    const route = modelRoute(config, role as ModelRole, ctx.agentDefaultModel.currentSelection());
    const assembler = new BlockAssembler();
    for await (const chunk of ctx.llm.stream({
      ...route,
      messages: [{ role: 'user', content: [{ type: 'text', text: params.prompt + (params.jsonMode ? '\n只返回完整 JSON 对象，不要使用 Markdown 代码围栏。' : '') }] }],
      signal: AbortSignal.timeout(params.timeoutMs ?? 20000),
    })) assembler.push(chunk);
    if (assembler.finish.kind !== 'stop') throw new Error('模型未完整完成本次分析');
    const message = assembler.message(route as { provider: string; model: string });
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
    if (!text) throw new Error('模型返回了空内容');
    return text;
  };
}

/** Select before native step preparation fixes the route; running steps keep their route. */
export function installAgentModels(ctx: any, service: any, config: any) {
  ctx.on('session/event', (session: any, event: any) => {
    if (event.type !== 'turn/start') return;
    const presets: Record<string, ModelRole> = {
      ...Object.fromEntries(['character', 'plot', 'world', 'scene', 'writing'].map(domain => [`tarven-${domain}-observer`, `${domain}Observer` as ModelRole])),
      'tarven-character': 'character', 'tarven-world': 'world',
      'tarven-scene': 'scene', 'tarven-archive': 'archive',
    };
    let role = presets[session.header?.agentPreset];
    if (!role) {
      let binding;
      try { binding = service.resolve(session.id); } catch { return; }
      role = binding.chapterId && service.chapters.get(binding.gameId, binding.chapterId).summarySessionId === session.id
        ? 'archive' : binding.phase === 'co_creation' ? 'coCreation' : 'story';
    }
    const agent = ctx.agents.get(session.id);
    if (agent) agent.model.select(modelRoute(config, role, agent.model.current()));
  });
}
