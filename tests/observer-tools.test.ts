import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TarvenRuntime } from './helpers/runtime.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { ChapterStore } from '../src/tarven/chapters.ts';
import { installObserverReadTools } from '../plugins/dsh-tarven-plugin/src/observer-tools.ts';
import { OBSERVER_DOMAINS } from '../src/tarven/types.ts';

test('observer readers return full current objects and message text without mutating data', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-readers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = new TarvenRuntime(root);
  const { game } = await runtime.startCoCreationSession({ gameId: 'readers', skipInitialLlmGreeting: true });
  game.coCreation.coCreationSessionId = 'parent';
  runtime.world.saveGame(game);
  const world = runtime.world.getWorldDir(game.gameId);
  fs.writeFileSync(path.join(world, 'characters', 'person.md'), '# 人物\n属于公会');
  fs.writeFileSync(path.join(world, 'world_facts', 'person.md'), '# 同 ID 的世界事实');
  fs.writeFileSync(path.join(world, 'WORLD.md'), '# 原始背景');
  runtime.world.scenes.create(game.gameId, { id: 'room', name: '大厅', owner: '公会', parentSceneId: null,
    spaceType: '大厅', structure: '旧结构', atmosphere: '旧氛围' });
  const chapters = new ChapterStore(root);
  chapters.initialize(game.gameId);
  const chapter = chapters.create(game.gameId, { kind: 'mainline' }, []);
  chapters.publish(game.gameId, chapter.id, chapter.revision, '已确认总结', [
    { id: 'person', type: 'character', content: '# 更新后的人物\n归属公会' },
    { id: 'room', type: 'location', content: '', structure: '新结构', atmosphere: '新氛围' },
    { id: 'world-setting', type: 'world', content: '# 已确认世界背景' },
  ]);
  const text = '消息全文\n'.repeat(200);
  runtime.store.saveTextSnapshot({ gameId: game.gameId, snapshotId: 'ver-message', messageId: 'message', turnId: 'turn-1', text });
  runtime.store.saveTextSnapshot({ gameId: game.gameId, snapshotId: 'ver-other', messageId: 'other', turnId: 'turn-2', text: '另一条消息' });
  const service = Object.assign(Object.create(TarvenService.prototype), { runtime, chapters });
  const tools = new Map<string, any>();
  for (const domain of OBSERVER_DOMAINS) {
    installObserverReadTools({ tarven: service, tools: { register: (tool: any) => tools.set(tool.name, tool) } }, domain);
  }
  const exec = { agent: { session: { header: { parentSession: 'parent' } } } };
  const read = (name: string, args: any) => tools.get(name).execute(args, exec);
  const snapshot = (dir: string): any => Object.fromEntries(fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).isDirectory() ? snapshot(file) : fs.readFileSync(file, 'utf8')];
  }));
  const before = snapshot(root);
  assert.deepEqual(Object.keys(tools.get('read_story_message').parameters.properties), ['messageId']);
  assert.deepEqual(tools.get('read_story_message').parameters.required, ['messageId']);
  assert.equal(await read('read_story_message', { messageId: 'message' }), text);
  assert.deepEqual(tools.get('read_story_message').output.render({}, text), [{ type: 'text', text }]);
  assert.equal(await read('read_story_message', { messageId: 'other' }), '另一条消息');
  assert.equal(await read('read_character', { characterId: 'person' }), '# 更新后的人物\n归属公会');
  assert.deepEqual(JSON.parse(await read('read_scene', { sceneId: 'room' })), {
    id: 'room', name: '大厅', owner: '公会', parentSceneId: null, spaceType: '大厅', structure: '新结构', atmosphere: '新氛围',
  });
  assert.equal(await read('read_world_setting', {}), '# 已确认世界背景');
  assert.equal(await read('read_world_setting', { worldFactId: 'world-setting' }), '# 已确认世界背景');
  assert.equal(await read('read_world_setting', { worldFactId: 'person' }), '# 同 ID 的世界事实');
  for (const [name, parameter] of [['read_story_message', 'messageId'], ['read_character', 'characterId'], ['read_scene', 'sceneId'], ['read_world_setting', 'worldFactId']]) {
    await assert.rejects(read(name, { [parameter]: 'guessed-missing-id' }), /不存在/);
  }
  assert.deepEqual(snapshot(root), before);
});
