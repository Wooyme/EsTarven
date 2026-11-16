import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createCharacterDesignRunner, CHARACTER_PRESET } from '../plugins/dsh-tarven-plugin/src/character-design.ts';
import { apply as applyCharacter } from '../plugins/dsh-tarven-plugin/src/character-agent.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

function fixture(result?: any, timeoutMs = 1000) {
  const controller = new AbortController();
  const params = {
    agentPrompt: '角色设计', summaryMd: '', hypothesesMd: '',
    input: {  gameId: 'game', parentSessionId: 'parent',
      signal: controller.signal, roleInStory: '值守员', worldContext: '夜晚渡口' },
  };
  const parent = { session: { id: 'parent' } };
  let spec: any;
  let disposals = 0;
  const ctx = {
    on() {}, agents: { get: (id: string) => id === 'parent' ? parent : undefined },
    subagents: { startActivation: async (value: any) => {
      spec = value;
      return {
        childId: 'child',
        result: result ?? Promise.resolve({ stopReason: 'completed', structured: await new FixtureLlmDriver().designCharacter(params) }),
        dispose: async () => { disposals++; },
      };
    } },
  };
  const run = createCharacterDesignRunner(ctx, os.tmpdir(), timeoutMs);
  return { run, params, parent, ctx, controller, spec: () => spec, disposals: () => disposals };
}

test('character activation delegates to its native parent and returns structured design', async () => {
  const f = fixture();
  const design = await f.run(f.params);
  const spec = f.spec();
  assert.equal(spec.parent, f.parent);
  assert.equal(spec.provider, 'spawn');
  assert.equal(spec.agentPreset, CHARACTER_PRESET);
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.cwd, os.tmpdir());
  assert.match(spec.prompt[0].text, /夜晚渡口/);
  assert.match(spec.prompt[0].text, /human > anonymized > Qwen/);
  assert.doesNotMatch(spec.prompt[0].text, /^角色设计/m);
  assert.equal(spec.outputSchema.properties.template.properties.appearance.type, 'string');
  assert.equal('narrativeHook' in spec.outputSchema.properties.template.properties, false);
  assert.equal('relationshipDynamic' in spec.outputSchema.properties.template.properties, false);
  assert.equal(design.template.suggestedName, '值守员');
  assert.equal('narrativeHook' in design.template, false);
  assert.equal('relationshipDynamic' in design.template, false);
  assert.equal(f.disposals(), 1);
});

test('incomplete or malformed native results reject and release their activation', async () => {
  for (const result of [{ stopReason: 'error' }, { stopReason: 'completed' }, { stopReason: 'completed', structured: {} }]) {
    const f = fixture(Promise.resolve(result));
    await assert.rejects(f.run(f.params));
    assert.equal(f.disposals(), 1);
  }
});

test('missing parent and already cancelled calls never spawn a child', async () => {
  const f = fixture();
  await assert.rejects(f.run({ ...f.params, input: { ...f.params.input, parentSessionId: 'missing' } }), /Story/);
  f.controller.abort(new Error('玩家取消'));
  await assert.rejects(f.run(f.params), /玩家取消/);
  assert.equal(f.spec(), undefined);
});

test('parent cancellation and design timeout dispose the running child exactly once', async () => {
  for (const timeout of [false, true]) {
    const f = fixture(undefined, timeout ? 20 : 1000);
    let disposals = 0;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    f.ctx.subagents.startActivation = async () => {
      let settle!: (value: any) => void;
      const result = new Promise(resolve => { settle = resolve; });
      started();
      return { childId: 'child', result, dispose: async () => { disposals++; settle({ stopReason: 'aborted' }); } };
    };
    const pending = f.run(f.params);
    const rejected = assert.rejects(pending, timeout ? /超时/ : /玩家取消/);
    await ready;
    if (!timeout) f.controller.abort(new Error('玩家取消'));
    await rejected;
    assert.equal(disposals, 1);
  }
});

test('character preset keeps each child read-only and requires its own successful retrieval', async () => {
  let onCreated: any;
  let sectionText = '';
  await applyCharacter({
    plugin: async () => {}, systemPrompt: { section(spec: any) { sectionText = spec.text; } },
    on: (name: string, fn: any) => { if (name === 'agent/created') onCreated = fn; },
  });
  assert.match(sectionText, /优先用 human，其次是 anonymized，最后才用 Qwen/);
  assert.match(sectionText, /已知故事事实优先/);
  assert.match(sectionText, /具体行动与对白由 Story 演绎/);
  assert.doesNotMatch(sectionText, /CharacterObserver|70%|30%|仅维护本领域的记忆/);
  function child() {
    let guard: any, onResult: any;
    const agent = { session: { append: (type: string, data: any) => {
      assert.equal(type, 'sandbox/mode'); assert.equal(data.mode, 'read-only');
    } }, ctx: { tools: {
      restrict: (policy: any) => assert.deepEqual(policy.allow, ['bash']),
      guard: (fn: any) => { guard = fn; },
    }, on: (name: string, fn: any) => { if (name === 'tools/result') onResult = fn; } } };
    onCreated({ agent });
    return { guard: (exec: any) => guard(exec), result: (error: boolean) => onResult({ name: 'bash' }, { isError: error }) };
  }
  const a = child(), b = child();
  const design = await new FixtureLlmDriver().designCharacter(fixture().params);
  const submit = { name: 'structured_output', arguments: design };
  assert.match(a.guard(submit), /检索/);
  a.result(true);
  assert.match(a.guard(submit), /检索/);
  a.result(false);
  assert.equal(a.guard(submit), undefined);
  assert.match(b.guard(submit), /检索/);
  assert.ok(a.guard({ name: 'structured_output', arguments: {} }));
  assert.match(a.guard({ name: 'bash', arguments: { sandbox_permissions: 'danger-full-access' } }), /升级权限/);
});
