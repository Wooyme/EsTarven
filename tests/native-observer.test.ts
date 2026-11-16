import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFeedbackAnalysisRunner, feedbackSchema } from '../plugins/dsh-tarven-plugin/src/observer.ts';
import { apply } from '../plugins/dsh-tarven-plugin/src/observer-agent.ts';
import { TarvenRuntime } from './helpers/runtime.ts';
import { OBSERVER_DOMAINS } from '../src/tarven/types.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';
import { createRequire } from 'node:module';
const { assertObjectJsonSchema } = createRequire(new URL('../plugins/dsh-tarven-plugin/src/observer.ts', import.meta.url))('@deepseek-ai/dsh-tools');

const params = (domain: any) => ({ domain, directory: os.tmpdir(), agentPrompt: '', currentMemory: '', currentHypotheses: '', currentSummary: '',
  target: { type: 'story_message' as const, id: 'message' }, feedback: { polarity: 'like', freeText: '更细腻的描写' } as any, feedbackEventId: 'feedback' });
function fixture(timeout = 1000) {
  const specs: any[] = [], listeners: any[] = [];
  const parent = { model: { current: () => ({ provider: 'native', model: 'parent' }) } };
  let disposed = 0, result: any;
  const ctx = { on: (_: string, fn: any) => listeners.push(fn), agents: { get: (id: string) => id === 'parent' ? parent : undefined },
    subagents: { startActivation: async (spec: any) => {
      specs.push(spec);
      return { childId: `child-${specs.length}`, result: Promise.resolve(result ?? { stopReason: 'completed',
        structured: await new FixtureLlmDriver().analyzeFeedback(params(spec.agentPreset.split('-')[1])) }),
        dispose: async () => { disposed++; } };
    } } };
  const models: any = {};
  const run = createFeedbackAnalysisRunner(ctx, { models: { get: () => models } }, timeout);
  return { ctx, run, specs, models, parent, listeners, disposed: () => disposed, result: (value: any) => { result = value; } };
}
test('all observers create distinct native children, inherit models and validate native schemas', async () => {
  const f = fixture();
  for (const domain of OBSERVER_DOMAINS) {
    assertObjectJsonSchema(feedbackSchema(domain));
    const a = await f.run(params(domain), { parentSessionId: 'parent' });
    const b = await f.run(params(domain), { parentSessionId: 'parent' });
    assert.notEqual(a.nativeSessionId, b.nativeSessionId);
    const spec = f.specs.at(-1);
    assert.equal(spec.parent, f.parent);
    assert.equal(spec.cwd, os.tmpdir());
    assert.equal(spec.provider, 'spawn'); assert.equal(spec.delivery, 'caller');
    assert.equal(spec.agentPreset, `tarven-${domain}-observer`);
    assert.match(spec.name, /^[a-z][a-z0-9-]{0,31}$/);
    assert.deepEqual(spec.agentOptions, { provider: 'native', model: 'parent' });
    f.models[`${domain}Observer`] = { provider: 'configured', model: domain };
    await f.run(params(domain), { parentSessionId: 'parent' });
    assert.equal(f.specs.at(-1).agentOptions.model, domain);
  }
  assert.equal(f.disposed(), 15);
});
test('invalid, interrupted and missing-parent runs never return an analysis', async () => {
  const f = fixture();
  await assert.rejects(f.run(params('plot'), { parentSessionId: 'absent' }));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.run(params('plot'), { parentSessionId: 'parent', signal: controller.signal }));
  assert.equal(f.specs.length, 0);
  for (const value of [{ stopReason: 'error' }, { stopReason: 'completed' }, { stopReason: 'completed', structured: {} }]) {
    f.result(value); await assert.rejects(f.run(params('plot'), { parentSessionId: 'parent' }));
  }
  assert.equal(f.disposed(), 3);
});
test('observer cancellation, timeout and shutdown release an active child once', async () => {
  for (const reason of ['cancel', 'timeout', 'shutdown']) {
    const f = fixture(reason === 'timeout' ? 10 : 1000);
    let dispose = 0, ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    f.ctx.subagents.startActivation = async () => {
      let settle!: (value: any) => void;
      const result = new Promise<any>(resolve => { settle = resolve; });
      ready();
      return { childId: 'child', result, dispose: async () => { dispose++; settle({ stopReason: 'aborted' }); } };
    };
    const controller = new AbortController();
    const rejected = assert.rejects(f.run(params('plot'), { parentSessionId: 'parent', signal: controller.signal }));
    await started;
    // Let startup publish the activation before disposing the host.
    await new Promise(resolve => setImmediate(resolve));
    if (reason === 'cancel') controller.abort();
    if (reason === 'shutdown') await Promise.all(f.listeners.map(fn => fn()));
    await rejected;
    assert.equal(dispose, 1);
  }
});
test('native analysis commits only validated results and deduplicates durable events', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-observer-'));
  const f = fixture(), driver = new FixtureLlmDriver();
  driver.analyzeFeedback = async () => { throw new Error('direct completion forbidden'); };
  const runtime = new TarvenRuntime(root, { llmDriver: driver, feedbackAnalysisRunner: f.run });
  const envelope = (id: string) => runtime.store.recordFeedback({  gameId: 'game',
    target: { type: 'story_message', id }, uiEntry: 'message_plot', polarity: 'like', freeText: '更细腻的描写' });
  const execution = { parentSessionId: 'parent' };
  try {
    const event = envelope('one');
    const result = await runtime.observers.processFeedback(event, execution);
    assert.equal(result?.nativeSessionId, 'child-1');
    assert.notEqual(result?.sessionId, result?.nativeSessionId);
    await runtime.observers.processFeedback(event, execution);
    assert.equal(f.specs.length, 1);
    const before = runtime.observers.readObserverFiles('game', 'plot');
    const second = envelope('two');
    f.result({ stopReason: 'completed', structured: {} });
    await assert.rejects(runtime.observers.processFeedback(second, execution));
    assert.deepEqual(runtime.observers.readObserverFiles('game', 'plot'), before);
    f.result(undefined);
    await runtime.observers.processFeedback(second, execution);
    assert.ok(f.specs.at(-1).prompt[0].text.includes(before.memoryMd));
    assert.equal(f.specs.length, 3);
    const empty = runtime.store.recordFeedback({  gameId: 'game', target: { type: 'story_message', id: 'empty' }, uiEntry: 'message_plot', polarity: 'undetermined', freeText: '' });
    await runtime.observers.processFeedback(empty, execution);
    assert.equal(f.specs.length, 3);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('observer presets isolate tools and guard malformed results', async () => {
  for (const domain of OBSERVER_DOMAINS) {
    let created: any, guard: any;
    const readers = domain === 'character' ? ['read_story_message', 'read_character'] : domain === 'scene' ? ['read_story_message', 'read_scene'] : domain === 'world' ? ['read_story_message', 'read_world_setting'] : ['read_story_message'];
    const registered: string[] = [];
    await apply({ tools: { register: (tool: any) => registered.push(tool.name) }, plugin: async () => {}, systemPrompt: { suppressRuntimeContext() {}, section: (s: any) => assert.match(s.text, /归属/) }, on: (_: any, fn: any) => { created = fn; } }, { domain });
    assert.deepEqual(registered, readers);
    created({ agent: { session: { append: (_: any, data: any) => assert.equal(data.mode, 'workspace-write') }, ctx: { tools: {
      restrict: (policy: any) => assert.deepEqual(policy, { allow: ['bash', 'read', 'write', 'edit', 'apply_patch', ...readers] }), guard: (fn: any) => { guard = fn; },
    } } } });
    assert.ok(guard({ name: 'structured_output', arguments: {} }));
  }
});

test('feedback and long-term correction validate the session and pass its native identity', async () => {
  const { TarvenService } = await import('../plugins/dsh-tarven-plugin/src/service.ts');
  const calls: any[] = [];
  const service: any = Object.create(TarvenService.prototype);
  service.host = { agents: { get: (id: string) => id === 'parent' ? {} : undefined } };
  service.resolve = (id: string) => { if (!id) throw new Error('未绑定'); return { gameId: 'game' }; };
  service.enqueueFeedback = () => ({ accepted: true });
  service.runtime = { recordExplicitUiFeedback: (input: any) => { calls.push(input); return {}; },
    world: { recordPreferenceCorrection: (input: any) => { calls.push(input); return {}; } } };
  for (const method of ['feedback', 'preferenceCorrection']) {
    await service[method]({ dshSessionId: 'parent', gameId: 'game', scope: 'long_term' });
    assert.deepEqual(calls.at(-1).execution, { parentSessionId: 'parent' });
    await assert.rejects(service[method]({ dshSessionId: 'parent', gameId: 'wrong', scope: 'long_term' }));
    await assert.rejects(service[method]({ dshSessionId: 'offline', gameId: 'game', scope: 'long_term' }));
  }
  assert.equal(calls.length, 2);
});

test('domain queue serializes through runner teardown, isolates games and recovers from rejection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-queue-'));
  const pending: { domain: string; finish: (fail?: boolean) => void }[] = [];
  const driver = new FixtureLlmDriver();
  const runtime = new TarvenRuntime(root, { feedbackAnalysisRunner: async params => {
    await new Promise<void>((resolve, reject) => pending.push({ domain: params.domain, finish: fail => fail ? reject(Error('failed')) : resolve() }));
    return { analysis: await driver.analyzeFeedback(params), nativeSessionId: 'child' };
  } });
  const event = (gameId: string, domain: any) => runtime.store.recordFeedback({ gameId, target: { type: 'game', id: gameId },
    uiEntry: 'preference_correction', explicitDomain: domain, polarity: 'like', freeText: '慢一点' });
  try {
    const first = assert.rejects(runtime.observers.processFeedback(event('a', 'plot')), /failed/);
    const second = runtime.observers.processFeedback(event('a', 'plot'));
    const otherDomain = runtime.observers.processFeedback(event('a', 'writing'));
    const otherGame = runtime.observers.processFeedback(event('b', 'plot'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pending.map(p => p.domain), ['plot', 'writing', 'plot']);
    pending[0].finish(true); await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 4);
    for (const task of pending.slice(1)) task.finish();
    await Promise.all([second, otherDomain, otherGame]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
