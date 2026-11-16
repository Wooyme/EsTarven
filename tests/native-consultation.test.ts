import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createConsultationRunners } from '../plugins/dsh-tarven-plugin/src/consultation.ts';
import { apply } from '../plugins/dsh-tarven-plugin/src/consultation-agent.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { TarvenRuntime } from './helpers/runtime.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

const scene = {structure:'木质栈桥',atmosphere:'潮声',newSubject:{name:'港务局',kind:'collective',knownFacts:'负责港口空间'}};
const space={name:'旧渡口',spaceType:'渡口',parentSceneId:null};

function nativeFixture() {
  const parent = { session: { id: 'story' } };
  const specs: any[] = [];
  let disposals = 0, fail = false;
  const runners = createConsultationRunners({
    on() {}, agents: { get: (id: string) => ['story', 'guide'].includes(id) ? parent : undefined },
    subagents: { startActivation: async (spec: any) => {
      specs.push(spec);
      return { childId: `child-${specs.length}`, dispose: async () => { disposals++; },
        result: Promise.resolve(fail ? { stopReason: 'error', diagnostic: '模型不可用' } : {
          stopReason: 'completed', structured: scene,
        }),
      };
    } },
  });
  return { runners, specs, parent, disposals: () => disposals, fail: (value: boolean) => { fail = value; } };
}

test('scene uses an isolated native preset and preserves its tool output contract', async () => {
  const f = nativeFixture();
  const input = { gameId: 'game', parentSessionId: 'story', signal: new AbortController().signal, storyContext: '已确认潮汐渡口' };
  const b = await f.runners.consultScene({ agentPrompt: 'scene', sceneSummary: '场景偏好', input: { ...input, ...space } });
  assert.equal(b.sceneTemplate.structure, scene.structure);
  assert.deepEqual(f.specs.map(spec => spec.agentPreset), ['tarven-scene']);
  for (const spec of f.specs) {
    assert.equal(spec.parent, f.parent);
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.delivery, 'caller');
    assert.doesNotMatch(spec.prompt[0].text,/已确认潮汐渡口/);
  }
  assert.match(f.specs[0].prompt[0].text, /场景偏好/);
  assert.equal(f.disposals(), 1);
});

test('native consultation presets hide inherited tools and reject invalid structured results', () => {
  for (const domain of ['scene'] as const) {
    let created: any, guard: any, prompt: any;
    apply({ systemPrompt: { section: (value: any) => { prompt = value; } },
      tools:{register(){}},on: (_name: string, fn: any) => { created = fn; } }, { domain });
    created({ agent: { session: { append: (name: string, data: any) => {
      assert.equal(name, 'sandbox/mode'); assert.equal(data.mode, 'read-only');
    } }, ctx: { tools: { restrict: (policy: any) => assert.deepEqual(policy.allow, ['read_scene_context']),
      guard: (fn: any) => { guard = fn; } } } } });
    assert.equal(prompt.complete, true);
    assert.match(prompt.text, /structured_output/);
    assert.doesNotMatch(prompt.text, /WorldObserver|SceneObserver/);
    assert.ok(guard({ name: 'structured_output', arguments: {} }));
    assert.equal(guard({ name: 'structured_output', arguments: scene }), undefined);
    const invalid = { ...scene, atmosphere: '' };
    assert.ok(guard({ name: 'structured_output', arguments: invalid }));
  }
});

test('native service supplies saved story context and failed consultations never fall back to HTTP', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-consultation-'));
  const f = nativeFixture();
  const driver = new FixtureLlmDriver();
  driver.consultScene = async () => { throw new Error('不应调用旧驱动'); };
  const runtime = new TarvenRuntime(directory, { llmDriver: driver, consultationRunners: f.runners });
  const service = new TarvenService(testContext(), runtime);
  try {
    const { game } = await service.gamesCoCreateStart({ skipInitialLlmGreeting: true });
    await service.gamesCoCreateDraft({ gameId: game.gameId, worldSummary: '按潮汐时刻发船', playerName: '阿舟', protagonistSummary: '普通信使', openingSummary: '夜晚等船' });
    const input = { gameId: game.gameId, parentSessionId: 'story', signal: new AbortController().signal };
    await service.gamesConfirmCoCreation({ gameId: game.gameId });
    f.fail(true);
    await assert.rejects(service.consultScene({ ...input, ...space }), /模型不可用/);
    assert.deepEqual((await service.state({ gameId: game.gameId })).cards.filter(c => c.type === 'location'), []);
    f.fail(false);
    const b = await service.consultScene({ ...input, ...space });
    assert.match(b.toolCallId, /^call-scene-/);
    assert.match(f.specs.at(-1).prompt[0].text, /普通信使/);
    assert.match(f.specs.at(-1).prompt[0].text, /按潮汐时刻发船/);
    const cards = (await service.state({ gameId: game.gameId })).cards.filter(c => c.type === 'location');
    assert.equal(cards.length, 1);
    const card = cards[0];
    assert.equal(card.type, 'location');
    assert.equal(card.name, space.name);
    assert.equal(card.summary, scene.atmosphere);
    assert.deepEqual(card.keywords, []);
    assert.match(card.content, /潮声/);
    assert.match(card.content, /木质栈桥/);

    const reloaded = new TarvenRuntime(directory, { llmDriver: driver });
    assert.deepEqual(reloaded.getDashboardState(game.gameId).cards.filter(c => c.type === 'location'), cards);
    assert.equal(f.disposals(), 2);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

function testContext(ctx = new Context()) {
  ctx.provide('workspaceRegistry' as any, { create: async (directory: string) => ({ id: 'workspace-' + directory.split('/').at(-1) }) } as any);
  return ctx;
}

test('scene preset only exposes a parent-scoped read tool, never character design',async()=>{
 const tools=new Map<string,any>();let created:any;let policy:any;let received:any;
 apply({tools:{register:(tool:any)=>tools.set(tool.name,tool)},systemPrompt:{section(){}},on:(_:any,fn:any)=>{created=fn;},tarven:{readSceneContext:(parent:string,args:any)=>{received={parent,args};return {world:'已确认世界观'};}}},{domain:'scene'});
 created({agent:{session:{append(){}},ctx:{tools:{restrict:(p:any)=>policy=p,guard(){}}}}});
 assert.deepEqual([...tools.keys()],['read_scene_context']);
 assert.deepEqual(policy.allow,['read_scene_context']);
 const tool=tools.get('read_scene_context');
 const result=await tool.execute({section:'world'},{agent:{session:{header:{parentSession:'parent-story'}}}});
 assert.equal(JSON.parse(result).world,'已确认世界观');
 assert.equal(received.parent,'parent-story');
 await assert.rejects(tool.execute({section:'world'},{agent:{session:{header:{}}}}),/父故事/);
 const {SCENE_INPUT_SCHEMA}=await import('../plugins/dsh-tarven-plugin/src/consultation.ts');
 for(const field of ['owner','ownerId','newSubject'])assert.equal(field in SCENE_INPUT_SCHEMA,false);
});
