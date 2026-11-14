import { defineTool } from '@deepseek-ai/dsh-tools';
import { TarvenRuntime } from '../../../src/tarven/runtime.ts';
import { createCharacterDesignRunner } from './character-design';
import { createConsultationRunners } from './consultation';
import { TarvenService } from './service';
import remote from './remote';
export const name = 'dsh-tarven-plugin';
export const inject = [
  'tools',
  'systemPrompt',
  'agents',
  'workspaceRegistry',
  'typert',
  'subagents',
];
export async function apply(ctx: any, config: any) {
  await ctx.workspaceRegistry.initializeDefault(
    async () => config.workspaceDirectory,
  );
  const runtime = new TarvenRuntime(config.workspaceDirectory, {
    characterDesignRunner: createCharacterDesignRunner(ctx, config.personaCapsDirectory),
    consultationRunners: createConsultationRunners(ctx),
  });
  await runtime.ensureDefaultDemoGameSeeded();
  const service = new TarvenService(ctx, runtime);
  ctx.typert.register({
    package: 'dsh-tarven-plugin',
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: remote.descriptors,
  });
  const bundle = (agent: any) => {
    const b = service.resolve(agent.session.id);
    return runtime.getDshPromptBundle(b.gameId, b.branchId, b.phase);
  };
  ctx.on('agent/created', ({ agent }: any) => {
    if (agent.session.header.origin === 'subagent') return;
    const scope = agent.ctx;
    scope.systemPrompt.suppressRuntimeContext();
    scope.systemPrompt.section({
      name: 'tarven-persona',
      order: 0,
      complete: true,
      interpolate: false,
      text: () => bundle(agent).systemSectionText,
    });
    scope.systemPrompt.context({
      name: 'tarven-context',
      order: 250,
      required: true,
      interpolate: false,
      text: () => bundle(agent).runtimeContextText,
    });
    scope.tools.restrict({
      allow: [
        'save_co_creation_draft',
        'complete_co_creation',
        'design_character',
        'consult_world',
        'consult_scene',
      ],
    });
  });
  const register = (
    toolName: string,
    description: string,
    parameters: any,
    phase: string,
    run: any,
  ) =>
    ctx.tools.register(
      defineTool({
        name: toolName,
        description,
        parameters,
        output: {
          schema: { type: 'string' },
          render: (_a: any, value: any) => [{ type: 'text', text: value }],
        },
        async execute(args: any, exec: any) {
          const binding = service.resolve(exec.agent.session.id);
          if (binding.phase !== phase) throw new Error('工具不适用于当前会话');
          return JSON.stringify(
            await run({ ...args, ...binding, signal: exec.signal, parentSessionId: exec.agent.session.id }),
          );
        },
      }),
    );
  const str = (description: string, required = false) => ({
    type: 'string',
    description,
    ...(required ? { required: true } : {}),
  });
  register(
    'save_co_creation_draft',
    '记录玩家已确认的开篇设定',
    {
      title: str('标题'),
      worldSummary: str('世界'),
      protagonistSummary: str('主角'),
      openingSummary: str('开场'),
      toneNotes: str('文风'),
    },
    'co_creation',
    (a: any) => service.gamesCoCreateDraft(a),
  );
  register(
    'complete_co_creation',
    '归档已确认设定，后续在独立 Story 会话开启第一幕',
    {},
    'co_creation',
    (a: any) => service.gamesConfirmCoCreation(a),
  );
  register(
    'design_character',
    '重要角色登场前调用，检索灵感并保存原创人物档案',
    {
      worldContext: str('当前剧情情境', true),
      roleInStory: str('人物定位', true),
      constraints: str('已确认约束'),
    },
    'playing',
    (a: any) => service.design(a),
  );
  register(
    'consult_world',
    '获取世界构思',
    { context: str('主题', true), themeOverride: str('本局方向') },
    'playing',
    (a: any) => service.consultWorld(a),
  );
  register(
    'consult_scene',
    '获取场景构思',
    { scenePurpose: str('场景目的', true) },
    'playing',
    (a: any) => service.consultScene(a),
  );
  ctx.on('session/event', (session: any, event: any) => {
    if (
      event.type !== 'turn/end' ||
      event.data.reason.kind !== 'completed' ||
      session.header.origin === 'subagent'
    )
      return;
    let binding;
    try {
      binding = service.resolve(session.id);
    } catch {
      return;
    }
    if (binding.phase !== 'playing') return;
    const events = session.snapshotEvents();
    const start = events.findLastIndex(
      (e: any) => e.type === 'turn/start' && e.data.turn === event.data.turn,
    );
    const turn = events.slice(start);
    const assistant = turn
      .filter((e: any) => e.type === 'assistant/message')
      .at(-1);
    const text = (content: any[]) =>
      (content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
    const assistantText = text(assistant?.data.message.content);
    if (!assistantText) return;
    runtime.recordNativeStoryTurn({
      ...binding,
      nativeTurn: `${session.id}:${event.data.turn}`,
      sessionSeq: event.seq,
      assistantMessageId: assistant.data.message.id,
      toolCallIds: turn
        .filter((e: any) => e.type === 'tool/call')
        .map((e: any) => e.data.callId),
      playerInput: turn
        .filter(
          (e: any) =>
            e.type === 'user/message' && e.data.source.kind === 'user',
        )
        .map((e: any) => text(e.data.content))
        .join('\n'),
      assistantText,
    });
  });
}
