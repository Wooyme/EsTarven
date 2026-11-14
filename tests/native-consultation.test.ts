import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createConsultationRunners } from '../plugins/dsh-tarven-plugin/src/consultation.ts';
import { apply } from '../plugins/dsh-tarven-plugin/src/consultation-agent.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { TarvenRuntime } from '../src/tarven/runtime.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

const world = {
  proposals: [{ id: 'one', title: '潮汐港', genre: '调查', coreConflict: '停航争执',
    openingHook: '等待船期', matchedKeywords: ['潮汐'], explorationElement: '夜航信号' }],
  rationale: '保持渡口背景', freeformNotes: '',
};
const scene = { suggestedLocation: '旧渡口', atmosphere: '静谧', sensoryDetails: ['潮声'],
  stagingDynamic: '远眺航道', candidateKeywords: ['夜晚'], rationale: '等待船期', freeformNotes: '' };

function nativeFixture() {
  const parent = { session: { id: 'story' } };
  const specs: any[] = [];
  let disposals = 0, fail = false;
  const runners = createConsultationRunners({
    on() {}, agents: { get: (id: string) => id === 'story' ? parent : undefined },
    subagents: { startActivation: async (spec: any) => {
      specs.push(spec);
      return { childId: `child-${specs.length}`, dispose: async () => { disposals++; },
        result: Promise.resolve(fail ? { stopReason: 'error', diagnostic: '模型不可用' } : {
          stopReason: 'completed', structured: spec.agentPreset === 'tarven-world' ? world : scene,
        }),
      };
    } },
  });
  return { runners, specs, parent, disposals: () => disposals, fail: (value: boolean) => { fail = value; } };
}

test('world and scene use isolated native presets and preserve their tool output contracts', async () => {
  const f = nativeFixture();
  const input = { parentSessionId: 'story', signal: new AbortController().signal, storyContext: '已确认潮汐渡口' };
  const a = await f.runners.consultWorld({ agentPrompt: 'world', worldSummary: '世界偏好', characterSummary: '人物偏好', plotSummary: '剧情偏好', input: { ...input, context: '渡口制度' } });
  const b = await f.runners.consultScene({ agentPrompt: 'scene', sceneSummary: '场景偏好', input: { ...input, scenePurpose: '等船', participatingCharacters: ['信使'] } });
  assert.equal(a.proposals[0].title, world.proposals[0].title);
  assert.equal(b.sceneTemplate.suggestedLocation, scene.suggestedLocation);
  assert.deepEqual(a.hypothesisRefs, []);
  assert.deepEqual(f.specs.map(spec => spec.agentPreset), ['tarven-world', 'tarven-scene']);
  for (const spec of f.specs) {
    assert.equal(spec.parent, f.parent);
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.delivery, 'caller');
    assert.match(spec.prompt[0].text, /已确认潮汐渡口/);
  }
  assert.match(f.specs[0].prompt[0].text, /世界偏好/);
  assert.match(f.specs[1].prompt[0].text, /场景偏好/);
  assert.equal(f.disposals(), 2);
});

test('native consultation presets hide inherited tools and reject invalid structured results', () => {
  for (const domain of ['world', 'scene'] as const) {
    let created: any, guard: any, prompt: any;
    apply({ systemPrompt: { section: (value: any) => { prompt = value; } },
      on: (_name: string, fn: any) => { created = fn; } }, { domain });
    created({ agent: { session: { append: (name: string, data: any) => {
      assert.equal(name, 'sandbox/mode'); assert.equal(data.mode, 'read-only');
    } }, ctx: { tools: { restrict: (policy: any) => assert.deepEqual(policy.allow, []),
      guard: (fn: any) => { guard = fn; } } } } });
    assert.equal(prompt.complete, true);
    assert.match(prompt.text, /structured_output/);
    assert.ok(guard({ name: 'structured_output', arguments: {} }));
    assert.equal(guard({ name: 'structured_output', arguments: domain === 'world' ? world : scene }), undefined);
    const invalid = domain === 'world' ? { ...world, proposals: [] } : { ...scene, atmosphere: '' };
    assert.ok(guard({ name: 'structured_output', arguments: invalid }));
  }
});

test('native service supplies saved story context and failed consultations never fall back to HTTP', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-consultation-'));
  const f = nativeFixture();
  const driver = new FixtureLlmDriver();
  driver.consultWorld = driver.consultScene = async () => { throw new Error('不应调用旧驱动'); };
  const runtime = new TarvenRuntime(directory, { llmDriver: driver, consultationRunners: f.runners });
  const service = new TarvenService(testContext(), runtime);
  try {
    const { game } = await service.gamesCoCreateStart({ skipInitialLlmGreeting: true });
    await service.gamesCoCreateDraft({ gameId: game.gameId, worldSummary: '按潮汐时刻发船', playerName: '阿舟', protagonistSummary: '普通信使', openingSummary: '夜晚等船' });
    await service.gamesConfirmCoCreation({ gameId: game.gameId });
    const input = { gameId: game.gameId, parentSessionId: 'story', signal: new AbortController().signal };
    const a = await service.consultWorld({ ...input, context: '补充渡口规则' });
    assert.match(a.toolCallId, /^call-world-/);
    assert.match(f.specs[0].prompt[0].text, /按潮汐时刻发船/);
    f.fail(true);
    await assert.rejects(service.consultScene({ ...input, scenePurpose: '等船' }), /模型不可用/);
    assert.deepEqual((await service.state({ gameId: game.gameId })).cards.filter(c => c.type === 'location'), []);
    f.fail(false);
    const b = await service.consultScene({ ...input, scenePurpose: '等船' });
    assert.match(b.toolCallId, /^call-scene-/);
    assert.match(f.specs.at(-1).prompt[0].text, /普通信使/);
    const cards = (await service.state({ gameId: game.gameId })).cards.filter(c => c.type === 'location');
    assert.equal(cards.length, 1);
    const card = cards[0];
    assert.equal(card.type, 'location');
    assert.equal(card.name, scene.suggestedLocation);
    assert.equal(card.summary, scene.atmosphere);
    assert.deepEqual(card.keywords, scene.candidateKeywords);
    assert.match(card.content, /潮声/);
    assert.match(card.content, /远眺航道/);
    assert.equal(fs.readFileSync(path.join(runtime.world.getWorldDir(game.gameId), card.filePath), 'utf8'), card.content);
    const reloaded = new TarvenRuntime(directory, { llmDriver: driver });
    assert.deepEqual(reloaded.getDashboardState(game.gameId).cards.filter(c => c.type === 'location'), cards);
    assert.equal(f.disposals(), 3);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('story scene consultations archive locations with or without explicit identity', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-scene-story-'));
  const runtime = new TarvenRuntime(directory, { llmDriver: new FixtureLlmDriver() });
  const service = new TarvenService(testContext(), runtime);
  try {
    const { game } = await service.gamesCoCreateStart({ skipInitialLlmGreeting: true });
    await service.gamesCoCreateDraft({ gameId: game.gameId, worldSummary: '潮汐港', playerName: '阿舟', protagonistSummary: '信使', openingSummary: '等船' });
    await service.gamesConfirmCoCreation({ gameId: game.gameId });
    for (const sceneSpec of [
      { scenePurpose: '等船' },
      { scenePurpose: '调查', locationId: 'dock', locationName: '旧渡口' },
    ]) {
      await runtime.executeStoryTurn({ gameId: game.gameId, playerInput: sceneSpec.scenePurpose, consultSceneAtmosphere: sceneSpec });
    }
    const cards = (await service.state({ gameId: game.gameId })).cards.filter(c => c.type === 'location');
    assert.equal(cards.length, 2);
    assert.ok(cards.some(card => card.type === 'location' && card.name === '等船'));
    assert.ok(cards.some(card => card.type === 'location' && card.id === 'dock' && card.name === '旧渡口'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

function testContext(ctx = new Context()) {
  ctx.provide('workspaceRegistry' as any, { create: async (directory: string) => ({ id: 'workspace-' + directory.split('/').at(-1) }) } as any);
  return ctx;
}
