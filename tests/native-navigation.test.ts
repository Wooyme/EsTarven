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
  const menus = new Map<string, any>();
  const notifications: Array<{ message: string; success: boolean }> = [];
  const createdIn: string[] = [];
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
    contextMenus: {
      register: (spec: any) => { menus.set(spec.id, spec); return () => {}; },
      notify: (message: string, success: boolean) => notifications.push({ message, success }),
    },
    slots: { inject: (_name: string, fn: any) => fn(), register: (spec: any, component: any) => slots.set(spec.id, component) },
    uiConversation: { events: { register() {} } },
    layout: { selectPanel() {} },
    sessions: { create: async ({ workspaceId }: any) => { const id = `story-${created.length + 1}`; created.push(id); createdIn.push(workspaceId); return id; } },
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
    requests, created, createdIn, opened, submissions, notifications, render, flush,
    sessions: ctx.sessions,
    menu: (workspaceId: string, id = 'mainline') => menus.get('tarven.chapters').resolve({ workspaceId }).find((item: any) => item.id === id),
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

async function archivedMainline(f: Awaited<ReturnType<typeof fixture>>) {
  await f.service.gamesConfirmCoCreation({ gameId: f.game.gameId });
  await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'chapter-one' });
  const chapter = f.service.chapters.list(f.game.gameId)[0];
  return f.service.chapters.publish(f.game.gameId, chapter.id, chapter.revision, '第一章总结');
}

test('workspace menu creates, binds and opens a chapter in the clicked workspace, then sends its opening', async () => {
  const f = await fixture();
  try {
    await archivedMainline(f);
    const page = await client(f.service);
    await page.render('unbound');
    const workspaceId = f.runtime.world.getGame(f.game.gameId).workspaceId!;
    await page.menu(workspaceId).run();
    assert.deepEqual(page.createdIn, [workspaceId]);
    assert.deepEqual(page.opened, ['story-1']);
    const chapter = f.service.chapters.list(f.game.gameId)[1];
    assert.equal(chapter.number, 2);
    assert.equal(chapter.sessionId, 'story-1');
    assert.equal(f.service.resolve('story-1').chapterId, chapter.id);
    await page.render('story-1');
    page.runTimers();
    assert.deepEqual(page.submissions, [{ sessionId: 'story-1', text: '请开启本章第一幕。' }]);
  } finally { f.cleanup(); }
});

test('workspace menu reports unfinished co-creation and unarchived chapters through native notifications', async () => {
  const f = await fixture();
  try {
    const page = await client(f.service);
    await page.render('guide');
    const workspaceId = f.runtime.world.getGame(f.game.gameId).workspaceId!;
    await page.menu(workspaceId).run();
    assert.match(page.notifications[0].message, /完成开篇共创/);
    await f.service.gamesConfirmCoCreation({ gameId: f.game.gameId });
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'chapter-one' });
    await page.menu(workspaceId).run();
    assert.match(page.notifications[1].message, /确认归档/);
    assert.ok(page.notifications.every(item => !item.success));
    assert.deepEqual(page.created, []);
  } finally { f.cleanup(); }
});

test('archived mainline toolbar starts N+1 once even when clicked again or concurrently from the sidebar', async () => {
  const f = await fixture();
  try {
    await archivedMainline(f);
    const page = await client(f.service);
    const next = button(await page.render('chapter-one'));
    assert.match(JSON.stringify(next), /开启新主线章节/);
    const workspaceId = f.runtime.world.getGame(f.game.gameId).workspaceId!;
    await Promise.all([next.props.onClick(), next.props.onClick(), page.menu(workspaceId).run()]);
    assert.deepEqual(page.created, ['story-1']);
    assert.deepEqual(page.opened, ['story-1']);
    assert.equal(f.service.chapters.list(f.game.gameId).length, 2);
    await page.render('story-1');
    page.runTimers();
    assert.equal(page.submissions.length, 1);
    const revisit = button(await page.render('chapter-one'));
    assert.match(JSON.stringify(revisit), /进入下一个主线章节/);
    await revisit.props.onClick();
    assert.deepEqual(page.opened, ['story-1', 'story-1']);
    assert.deepEqual(page.created, ['story-1']);
    page.runTimers();
    assert.equal(page.submissions.length, 1);
  } finally { f.cleanup(); }
});

test('toolbar re-reads persisted N+1 and enters that exact chapter even when later mainlines and episodes exist', async () => {
  const f = await fixture();
  try {
    await archivedMainline(f);
    const page = await client(f.service);
    const staleButton = button(await page.render('chapter-one'));
    const second = f.service.chaptersCreate({ gameId: f.game.gameId, kind: 'mainline' });
    await f.service.bind({ gameId: f.game.gameId, chapterId: second.id, dshSessionId: 'chapter-two' });
    const bound = f.service.chapters.get(f.game.gameId, second.id);
    f.service.chapters.publish(f.game.gameId, second.id, bound.revision, '第二章总结');
    f.service.chaptersCreate({ gameId: f.game.gameId, kind: 'mainline' });
    const episode = f.service.chapters.create(f.game.gameId, { kind: 'episode', characterIds: ['person'], locationId: 'place' }, [
      { id: 'person', type: 'character' }, { id: 'place', type: 'location' },
    ]);
    await f.service.bind({ gameId: f.game.gameId, chapterId: episode.id, dshSessionId: 'episode-one' });
    const boundEpisode = f.service.chapters.get(f.game.gameId, episode.id);
    f.service.chapters.publish(f.game.gameId, episode.id, boundEpisode.revision, '单元剧总结');
    await staleButton.props.onClick();
    assert.deepEqual(page.opened, ['chapter-two']);
    assert.deepEqual(page.created, []);
    assert.equal(f.service.chapters.list(f.game.gameId).length, 4);
    page.runTimers();
    assert.deepEqual(page.submissions, []);
    assert.equal(button(await page.render('episode-one')), undefined);
  } finally { f.cleanup(); }
});

test('failed session creation is visible and retry attaches to the already-created N+1 chapter', async () => {
  const f = await fixture();
  try {
    await archivedMainline(f);
    const page = await client(f.service);
    const create = page.sessions.create;
    page.sessions.create = async () => { throw new Error('创建会话失败，请重试'); };
    await button(await page.render('chapter-one')).props.onClick();
    assert.match(JSON.stringify(await page.render('chapter-one')), /创建会话失败，请重试/);
    const chapters = f.service.chapters.list(f.game.gameId);
    assert.equal(chapters.length, 2);
    assert.equal(chapters[1].sessionId, undefined);
    page.sessions.create = create;
    // The sidebar also recovers a chapter left without a session by the toolbar.
    await page.menu(f.runtime.world.getGame(f.game.gameId).workspaceId!).run();
    assert.equal(f.service.chapters.list(f.game.gameId).length, 2);
    assert.equal(f.service.resolve('story-1').chapterId, chapters[1].id);
    await page.render('story-1');
    page.runTimers();
    assert.equal(page.submissions.length, 1);
  } finally { f.cleanup(); }
});
