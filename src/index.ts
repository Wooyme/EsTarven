import type { Context } from '@deepseek-ai/cordis';
import { Config, type TarvenPluginConfig } from './agents/base.ts';
import { TarvenService } from './agents/registry.ts';
import remote from './ui/remote.ts';

export { Config };
export { TarvenService } from './agents/registry.ts';
export { GameWorkspace } from './agents/workspace.ts';
export { TarvenAgent } from './agents/base.ts';
export { DirectionDesignerAgent } from './agents/designers/index.ts';
export * from './decision/index.ts';

export const name = 'dsh-tarven-plugin';

export const inject = [
  'tools',
  'systemPrompt',
  'agents',
  'workspaceRegistry',
  'workingDirectory',
  'agentPresets',
  'typert',
  'subagents',
  'userQuestions',
  'sessionPersistence',
  'sessions',
  'llm',
  'agentDefaultModel',
];

export async function apply(ctx: Context, config: TarvenPluginConfig): Promise<void> {
  const hostCtx = ctx as any;
  if (hostCtx.workspaceRegistry?.initializeDefault) {
    await hostCtx.workspaceRegistry.initializeDefault(async () => config.workspaceDirectory);
  }

  const service = new TarvenService(ctx, config);
  service.installHostHooks();

  if (hostCtx.typert?.register) {
    hostCtx.typert.register({
      package: 'dsh-tarven-plugin',
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: remote.descriptors,
    });
  }

  ctx.effect(() => () => service.dispose());
}
