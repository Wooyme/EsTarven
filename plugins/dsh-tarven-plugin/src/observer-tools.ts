import { defineTool } from '@deepseek-ai/dsh-tools';
import type { ObserverDomain } from '../../../src/tarven/types.ts';
import type { TarvenService } from './service';

export const observerReadTools: Record<ObserverDomain, string[]> = {
  character: ['read_story_message', 'read_character'],
  scene: ['read_story_message', 'read_scene'],
  world: ['read_story_message', 'read_world_setting'],
  plot: ['read_story_message'],
  writing: ['read_story_message'],
};

/** Preset-scoped readers use the existing parent binding, not the feedback target. */
export function installObserverReadTools(ctx: any, domain: ObserverDomain) {
  const register = (name: string, description: string, parameter: string, required: boolean,
    read: (service: TarvenService, gameId: string, id: string | undefined) => string) => {
    if (!observerReadTools[domain].includes(name)) return;
    ctx.tools.register(defineTool({
      name, description,
      parameters: { [parameter]: { type: 'string', ...(required ? { required: true } : {}), description: parameter } },
      output: { schema: { type: 'string' }, render: (_: any, value: string) => [{ type: 'text', text: value }] },
      async execute(args: any, exec: any) {
        const service: TarvenService = ctx.tarven;
        const { gameId } = service.resolve(exec.agent.session.header.parentSession);
        return read(service, gameId, args[parameter]);
      },
    }));
  };
  register('read_story_message', '按 messageId 读取故事消息正文。', 'messageId', true, (service, gameId, id) => {
    const snapshot = service.runtime.store.readTextSnapshot(gameId, id!);
    if (!snapshot || snapshot.messageId !== id) throw new Error('消息不存在');
    return snapshot.text;
  });
  register('read_character', '按 characterId 读取当前人物档案全文。', 'characterId', true, (service, gameId, id) => {
    const card = service.runtime.world.listEntityCards(gameId).find(c => c.type === 'character' && c.id === id);
    if (!card) throw new Error('人物不存在');
    return card.content;
  });
  register('read_scene', '按 sceneId 读取当前场景名称、归属、父空间、结构和氛围。', 'sceneId', true, (service, gameId, id) => {
    return JSON.stringify(service.runtime.world.scenes.get(gameId, id!));
  });
  register('read_world_setting', '读取当前世界设定。省略 worldFactId 或传入 world-setting 时返回整体世界背景。', 'worldFactId', false, (service, gameId, id) => {
    if (id === undefined || id === 'world-setting') return service.runtime.world.readWorldFiles(gameId)['WORLD.md'];
    const card = service.runtime.world.listEntityCards(gameId).find(c => c.type === 'world_fact' && c.id === id);
    if (!card) throw new Error('世界设定不存在');
    return card.content;
  });
}
