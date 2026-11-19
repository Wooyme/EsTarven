import type { Context } from '@deepseek-ai/cordis';
import { Config, type TavernPluginConfig } from './agents/base.ts';
import { TavernService } from './agents/registry.ts';
import remote from './ui/remote.ts';

export { Config };
export { TavernService } from './agents/registry.ts';
export { GameWorkspace } from './agents/workspace.ts';
export { TavernAgent } from './agents/base.ts';
export { DirectionDesignerAgent } from './agents/designers/index.ts';
export * from './decision/index.ts';

export const name = 'dsh-tavern-plugin';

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
  'sessionController',
  'sessionQuery',
  'sessionProjections',
  'sessions',
  'llm',
  'agentDefaultModel',
];

export async function apply(ctx: Context, config: TavernPluginConfig): Promise<void> {
  const hostCtx = ctx as any;
  if (hostCtx.workspaceRegistry?.initializeDefault) {
    await hostCtx.workspaceRegistry.initializeDefault(async () => config.workspaceDirectory);
  }

  const service = new TavernService(ctx, config);
  service.installHostHooks();

  if (hostCtx.typert?.register) {
    hostCtx.typert.register({
      package: 'dsh-tavern-plugin',
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: remote.descriptors,
    });
  }

  ctx.effect(() => () => service.dispose());
}
