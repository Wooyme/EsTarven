import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import * as Gateway from '@deepseek-ai/dsh-api-gateway/client';
import remote from '../plugins/dsh-tarven-plugin/src/remote.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { TarvenRuntime } from './helpers/runtime.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

test('new-story UI uses a declared Remote namespace and binds before sending', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-client-'));
  const runtime = new TarvenRuntime(directory, {
    llmDriver: new FixtureLlmDriver(),
  });
  const service = new TarvenService(testContext(), runtime);
  const ctx = new Context();
  const registry = ctx.plugin(TypertRegistry);
  await registry;
  const requests: string[] = [];
  const effects: Array<() => void> = [];
  const timers: Array<() => void> = [];
  const errors: unknown[] = [];
  const slots = new Map<string, any>();
  ctx.provide('connection', {
    interactions: 'none',
    isLoopback: true,
    generation: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: {
      open: async function* () {},
      call: async (_prefix: string, endpoint: string, payload: any) => {
        requests.push(endpoint);
        return {
          ok: true,
          value: await (service as any)[endpoint.split('/')[1]](
            payload.args.input,
          ),
        };
      },
    },
    start: () => ({ stop() {} }),
  } as any);
  const gateway = ctx.plugin(Gateway);
  await gateway;
  const faces = {
    uiSession: { registerPendingInteraction: () => () => () => {} },
    contextMenus: { register: () => () => {} },
    slots: {
      register: (spec: any, component: any) => {
        slots.set(spec.id || spec.key, component);
      },
      inject: (_name: string, fn: any) => fn(),
    },
    uiConversation: { events: { register() {} } },
    layout: { selectPanel() {} },
    sessions: { create: async (input: any) => {
      assert.equal(input.workspaceId, runtime.world.listGames()[0].workspaceId);
      assert.notEqual(input.workspaceId, 'workspace');
      return 'new-story-session';
    } },
    workspaces: {
      list: { getSnapshot: () => ({ items: [{ workspaceId: 'workspace' }] }) },
    },
    uiWorkspace: { openSession() {} },
  };
  for (const [name, value] of Object.entries(faces))
    ctx.provide(name as any, value as any);
  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({
      type,
      props,
      children,
    }),
    useRef: (value: any) => ({ current: value }),
    useState: (value: any) => [value, () => {}],
    useEffect: (fn: () => void) => effects.push(fn),
  };
  let plugin: any;
  const window = {
    __ModuleLoader__: {
      load: (entry: any) => {
        plugin = entry.factory((name: string) =>
          name === 'react'
            ? react
            : name === 'dsh-tarven-plugin/remote'
              ? { default: remote }
              : {},
        );
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js', 'utf8'),
    {
      window,
      console: { error: (...args: unknown[]) => errors.push(args) },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      setTimeout: (fn: () => void) => timers.push(fn),
      setInterval: () => 1, clearInterval: () => {},
    },
  );
  const mounted = ctx.plugin(plugin);
  try {
    await mounted;
    slots.get('tarven-new-story')();
    effects.forEach((fn) => fn());
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, [
      'tarven/workspaceGames',
      'tarven/gamesList',
      'tarven/gamesCoCreateStart',
      'tarven/bind',
      'tarven/state',
    ]);
    assert.equal(service.resolve('new-story-session').phase, 'co_creation');
    assert.equal(runtime.world.listGames().length, 1);
    assert.ok(
      timers.length > 0,
      'initial prompt is scheduled only after binding succeeds',
    );
    let draft = '';
    let submitted = false;

    const dock = slots.get('tarven-dock')({
      sessionId: 'new-story-session',
      inputActions: {
        setDraft: (text: string) => {
          draft = text;
        },
        submit: () => {
          assert.equal(
            service.resolve('new-story-session').phase,
            'co_creation',
          );
          submitted = true;
        },
      },
    });
    dock.type(dock.props);
    while (timers.length) timers.shift()!();
    assert.equal(draft, '开启新篇');
    assert.equal(submitted, true);
  } finally {
    await mounted.dispose();
    await gateway.dispose();
    await registry.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function testContext(ctx = new Context()) {
  ctx.provide('workspaceRegistry' as any, { create: async (directory: string) => ({ id: 'workspace-' + directory.split('/').at(-1) }) } as any);
  return ctx;
}
