import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { TarvenRuntime } from '../src/tarven/runtime.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

// Execute the client and its effects through loading, polling and session changes.
async function client(service: TarvenService) {
  const slots = new Map<string, any>();
  const hooks: any[] = [];
  const intervals = new Set<() => void>();
  const timers: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const requests: string[] = [], created: string[] = [], opened: string[] = [];
  const submissions: Array<{ sessionId: string; text: string }> = [];
  let cursor = 0;
  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    useState: (initial: any) => {
      const index = cursor++;
      hooks[index] ??= { value: initial };
      return [hooks[index].value, (value: any) => { hooks[index].value = value; }];
    },
    useRef: (initial: any) => {
      const index = cursor++;
      return hooks[index] ??= { current: initial };
    },
    useEffect: (effect: () => any, deps: any[]) => {
      const index = cursor++;
      const previous = hooks[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      hooks[index] = { deps };
      effects.push(() => {
        previous?.cleanup?.();
        hooks[index].cleanup = effect();
      });
    },
  };
  let plugin: any;
  vm.runInNewContext(fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: (entry: any) => {
      plugin = entry.factory((name: string) => name === 'react' ? react : {});
    } } },
    document: { getElementById: () => ({}), querySelector: () => null, querySelectorAll: () => [] },
    setInterval: (fn: () => void) => { intervals.add(fn); return fn; },
    clearInterval: (fn: () => void) => intervals.delete(fn),
    setTimeout: (fn: () => void) => { timers.push(fn); },
    console,
  });
  const ctx: any = {
    inject: async (_deps: any, fn: any) => fn(ctx),
    remote: { $mount() {}, tarven: new Proxy({}, { get: (_target, method: string) => async (input: any) => {
      requests.push(method);
      try { return { ok: true, value: await (service as any)[method](input) }; }
      catch (error) { return { ok: false, error: { message: (error as Error).message } }; }
    } }) },
    effect: (fn: any) => fn(),
    contextMenus: { register: () => () => {} },
    slots: { inject: (_name: string, fn: any) => fn(), register: (spec: any, component: any) => slots.set(spec.id, component) },
    uiConversation: { events: { register() {} } },
    layout: { selectPanel() {} },
    sessions: { create: async () => { const id = `story-${created.length + 1}`; created.push(id); return id; } },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'workspace' }] }) } },
    uiWorkspace: { openSession: (id: string) => opened.push(id) },
  };
  await plugin.apply(ctx);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  async function render(sessionId: string) {
    let tree: any;
    for (let pass = 0; pass < 3; pass++) {
      cursor = 0;
      let draft = '';
      const dock = slots.get('tarven-dock')({ sessionId, inputActions: {
        setDraft: (text: string) => { draft = text; },
        submit: () => submissions.push({ sessionId, text: draft }),
      } });
      tree = dock.type(dock.props);
      while (effects.length) effects.shift()!();
      await flush();
    }
    return tree;
  }
  return {
    requests, created, opened, submissions, render, flush,
    poll: async () => { intervals.forEach(fn => fn()); await flush(); },
    runTimers: () => { while (timers.length) timers.shift()!(); },
  };
}

function button(tree: any): any {
  if (!tree || typeof tree !== 'object') return;
  if (tree.type === 'button') return tree;
  for (const child of tree.children || []) {
    const found = button(child);
    if (found) return found;
  }
}

async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-navigation-'));
  const runtime = new TarvenRuntime(directory, { llmDriver: new FixtureLlmDriver() });
  const service = new TarvenService(testContext(), runtime);
  const { game } = await service.gamesCoCreateStart({ skipInitialLlmGreeting: true, dshSessionId: 'guide' });
  await service.gamesCoCreateDraft({ gameId: game.gameId, worldSummary: '世界', playerName: '阿舟', protagonistSummary: '主角', openingSummary: '开场' });
  return { service, runtime, game, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

test('reloading or revisiting guide, Story and unbound sessions only reads state', async () => {
  const f = await fixture();
  try {
    await f.service.gamesConfirmCoCreation({ gameId: f.game.gameId });
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'existing-story' });
    for (const initial of ['guide', 'existing-story', 'unbound']) {
      const page = await client(f.service);
      for (const session of [initial, 'guide', 'existing-story', 'unbound']) {
        await page.render(session);
        await page.poll();
        await page.render(session);
      }
      assert.deepEqual(page.created, []);
      assert.deepEqual(page.opened, []);
      assert.ok(page.requests.every(method => method === 'state' || method === 'workspaceGames' || method === 'consultationsState'));
      assert.equal(f.runtime.world.listGames().length, 1);
      assert.equal(f.service.chapters.list(f.game.gameId).find(c => c.kind === 'mainline')?.sessionId, 'existing-story');
    }
  } finally { f.cleanup(); }
});

test('completion waits for a click; subsequent entry reuses the saved Story session', async () => {
  const f = await fixture();
  try {
    const page = await client(f.service);
    await page.render('guide');
    await f.service.gamesConfirmCoCreation({ gameId: f.game.gameId });
    await page.poll();
    const tree = await page.render('guide');
    assert.deepEqual(page.created, []);
    button(tree).props.onClick();
    await page.flush();
    assert.deepEqual(page.created, ['story-1']);
    assert.deepEqual(page.opened, ['story-1']);
    assert.equal(f.service.resolve('story-1').phase, 'playing');
    await page.render('story-1');
    page.runTimers();
    assert.deepEqual(page.submissions, [{ sessionId: 'story-1', text: '请开启第一幕。' }]);

    const revisited = await page.render('guide');
    assert.equal(page.opened.length, 1);
    assert.match(JSON.stringify(button(revisited)), /进入故事/);
    button(revisited).props.onClick();
    await page.flush();
    page.runTimers();
    assert.deepEqual(page.created, ['story-1']);
    assert.deepEqual(page.opened, ['story-1', 'story-1']);
    assert.equal(page.submissions.length, 1);
    assert.equal(f.service.resolve('guide').phase, 'co_creation');
  } finally { f.cleanup(); }
});

function testContext(ctx = new Context()) {
  ctx.provide('workspaceRegistry' as any, { create: async (directory: string) => ({ id: 'workspace-' + directory.split('/').at(-1) }) } as any);
  return ctx;
}

test('ending a chapter displays failures in the toolbar without depending on Toast static methods', async () => {
  const f = await fixture();
  try {
    await f.service.gamesConfirmCoCreation({gameId:f.game.gameId});
    await f.service.bind({gameId:f.game.gameId,dshSessionId:'story-error'});
    f.service.chaptersEnd = async () => { throw new Error('preset could not load'); };
    const page = await client(f.service);
    const end = button(await page.render('story-error'));
    assert.ok(JSON.stringify(end).includes('结束章节'));
    end.props.onClick();
    await page.flush();
    const tree = await page.render('story-error');
    assert.match(JSON.stringify(tree), /未能开启章节整理/);
    assert.ok(page.requests.includes('chaptersEnd'));
    assert.deepEqual(page.opened, []);
  } finally { f.cleanup(); }
});
