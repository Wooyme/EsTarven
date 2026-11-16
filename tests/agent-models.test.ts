import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Config, MODEL_ROLES, modelRoute, installAgentModels, createDshCompletion } from '../plugins/dsh-tarven-plugin/src/models.ts';
import { createManagedTaskRunner } from '../plugins/dsh-tarven-plugin/src/managed-task.ts';
import { boot, initProfile, readProfilePatches } from '../../deepseek-harness/packages/boot/app-boot/lib/index.js';
import Settings from '../../deepseek-harness/packages/settings/settings/lib/index.js';
import ConfigEditor from '../../deepseek-harness/packages/boot/config-editor/lib/index.js';

// Real Loader + Settings ensures these fields are actually editable and durable in DSH.
test('native plugin form persists all role routes and updates live consumers without remounting', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-models-')));
  let ctx: any;
  try {
    const dir = path.join(home, 'profiles', 'test');
    initProfile(dir, ['test-bundle']);
    const bundle = path.join(dir, 'node_modules', 'test-bundle');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(home, 'package.json'), '{"name":"test-installation"}');
    fs.writeFileSync(path.join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }));
    fs.writeFileSync(path.join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
      { id: 'editor', name: 'cordis:editor' }, { id: 'settings', name: 'cordis:settings' },
      { id: 'tarven', name: 'cordis:probe', config: { workspaceDirectory: home, personaCapsDirectory: home } },
    ] }]));
    fs.writeFileSync(path.join(dir, 'cordis.yml'), '[]\n');
    const profile: any = { name: 'test', startedBundles: ['test-bundle'], dir, patchPath: path.join(dir, 'cordis.patch.yml'), installAnchor: path.join(home, 'package.json'), cwd: home, home, overlays: [] };
    let config: any;
    const start = () => boot('test', path.join(dir, 'cordis.yml'), readProfilePatches('test', profile), (ctx: any) => {
      ctx.provide('profileContext', profile);
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, probe: { Config, apply: (_: any, value: any) => { config = value; } } });
    });
    ctx = await start();
    const form = ctx.settings.describe().find((row: any) => row.ns === 'tarven');
    assert.equal(form.autoGenerate, true);
    assert.equal(Object.keys(form.schema.refs[form.schema.refs[form.schema.uid].dict.models].dict).length, 10);
    const originalConfig = config;
    const routes = Object.fromEntries(Object.keys(MODEL_ROLES).map(role => [role, { provider: 'test', model: role }]));
    await ctx.settings.update('tarven', { models: routes });
    assert.equal(config, originalConfig);
    for (const role of Object.keys(MODEL_ROLES)) assert.equal(modelRoute(config, role as any).model, role);
    await ctx.fiber.dispose();
    ctx = await start();
    assert.equal(modelRoute(config, 'story').model, 'story');
    await ctx.settings.mutate('tarven', [{ op: 'unset', path: ['models', 'story'] }]);
    assert.deepEqual(modelRoute(config, 'story', { provider: 'parent', model: 'inherited' }), { provider: 'parent', model: 'inherited' });
  } finally { await ctx?.fiber.dispose(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('native turns select separate guide, story and archive routes and read live changes', () => {
  let listener: any;
  let models: any = { coCreation: { model: 'guide' }, story: { model: 'story' }, archive: { model: 'archive' } };
  const selected: any[] = [];
  const ctx = { on: (_: string, fn: any) => { listener = fn; }, agents: { get: () => ({ model: {
    current: () => ({ provider: 'native', model: 'current' }), select: (route: any) => selected.push(route),
  } }) } };
  const service = { resolve: (id: string) => { if (id === 'unbound') throw Error(); return id === 'guide' ? { phase: 'co_creation' } : { gameId: 'g', chapterId: 'c', phase: 'playing' }; }, chapters: { get: () => ({ summarySessionId: 'archive' }) } };
  installAgentModels(ctx, service, { models: { get: () => models } });
  for (const id of ['guide', 'story', 'archive', 'unbound']) listener({ id }, { type: 'turn/start' });
  assert.deepEqual(selected.map(r => r.model), ['guide', 'story', 'archive']);
  models.scene = { model: 'restored-scene' };
  listener({ id: 'unbound', header: { agentPreset: 'tarven-scene' } }, { type: 'turn/start' });
  assert.equal(selected.at(-1).model, 'restored-scene');
  models.story.model = 'changed';
  listener({ id: 'story' }, { type: 'turn/start' });
  assert.deepEqual(selected.at(-1), { provider: 'native', model: 'changed' });
});

test('each managed SubAgent receives its own live route and inherits the parent when empty', async () => {
  let routes: any = { character: { provider: 'other', model: 'design' }, scene: { model: 'scene' } };
  const specs: any[] = [];
  const ctx = { on() {}, agents: { get: () => ({ model: { current: () => ({ provider: 'native', model: 'parent' }) } }) },
    subagents: { startActivation: async (spec: any) => { specs.push(spec); return { result: Promise.resolve({ stopReason: 'completed', structured: {} }), dispose: async () => {} }; } } };
  const run = createManagedTaskRunner(ctx, 1000, { models: { get: () => routes } });
  for (const role of ['character', 'scene', 'archive']) await run({ input: { parentSessionId: 'parent', signal: new AbortController().signal }, namePrefix: role, taskName: role, label: role, preset: 'tarven-' + role, prompt: '', schema: { type: 'object', properties: {} } });
  assert.deepEqual(specs.map(s => s.agentOptions), [{ provider: 'other', model: 'design' }, { provider: 'native', model: 'scene' }, { provider: 'native', model: 'parent' }]);
});

test('all five preference domains use DSH routes and reject interrupted completion', async () => {
  let routes: any = {};
  let finish = 'stop';
  const requests: any[] = [];
  const ctx = { agentDefaultModel: { currentSelection: () => ({ provider: 'default', model: 'default' }) }, llm: {
    stream: async function* (request: any) {
      requests.push(request);
      yield { type: 'text-delta', index: 0, text: '{"result":true}' };
      yield { type: 'finish', reason: { kind: finish } };
    },
  } };
  const complete = createDshCompletion(ctx, { models: { get: () => routes } });
  for (const domain of ['character', 'plot', 'world', 'scene', 'writing']) {
    const role = domain + 'Observer';
    routes[role] = { provider: 'configured', model: role };
    assert.equal(await complete({ prompt: '分析', jsonMode: true }, role), '{"result":true}');
    assert.equal(requests.at(-1).model, role);
    assert.equal(requests.at(-1).provider, 'configured');
  }
  routes = {};
  await complete({ prompt: '分析' }, 'plotObserver');
  assert.equal(requests.at(-1).model, 'default');
  finish = 'max-tokens';
  await assert.rejects(complete({ prompt: '分析' }, 'plotObserver'), /未完整完成/);
});
