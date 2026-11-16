import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { TarvenRuntime } from './helpers/runtime.ts';
import {
  parseCharacterDesign,
  readCharacterHypotheses,
} from '../src/tarven/llm-driver.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';
import remote from '../plugins/dsh-tarven-plugin/src/remote.ts';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-native-'));
  const driver = new FixtureLlmDriver();
  const runtime = new TarvenRuntime(dir, {
    llmDriver: driver,
    characterDesignRunner: driver.designCharacter.bind(driver),
  });
  const ctx = new Context();
  const service = new TarvenService(testContext(ctx), runtime);
  const { game } = await service.gamesCoCreateStart({
    skipInitialLlmGreeting: true,
  });
  return { dir, runtime, service, game, ctx, driver };
}

test('reading an unbound native conversation reports the error without creating a game', async () => {
  const f = await fixture();
  try {
    const before = f.runtime.world.listGames().length;
    assert.throws(() => f.service.resolve('blank-chat'), /会话尚未绑定篇章/);
    await assert.rejects(f.service.state({ dshSessionId: 'blank-chat' }), /会话尚未绑定篇章/);
    assert.equal(f.runtime.world.listGames().length, before);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('native service keeps co-creation bound and archives without generating the opening', async () => {
  const f = await fixture();
  try {
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'guide' });
    await f.service.gamesCoCreateDraft({
      gameId: f.game.gameId,
      worldSummary: '世界',
      playerName: '阿舟', protagonistSummary: '主角',
      openingSummary: '开篇',
    });
    await f.service.gamesConfirmCoCreation({ gameId: f.game.gameId });
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'guide' });
    assert.equal(f.service.resolve('guide').phase, 'co_creation');
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'story' });
    assert.equal(f.service.resolve('story').phase, 'playing');
    assert.equal(
      f.runtime.turns.list(f.game.gameId).length,
      0,
    );
    const out = await f.service.design({
      gameId: f.game.gameId,
      roleInStory: '旅人',
      worldContext: '初见',
    });
    const cards = f.runtime.world.listEntityCards(f.game.gameId).filter(c => c.id !== 'protagonist');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, out.characterId);
    assert.match(cards[0].content, /性别：未设定/);
    assert.match(cards[0].content, /测试人物外貌/);
    const events = f.runtime.store.listEvents(f.runtime.getActiveGameId(), {
      kind: 'Exposure',
      domain: 'character',
    });
    assert.equal(events.at(-1)?.target.id, out.characterId);
    const a = f.runtime.recordNativeStoryTurn({
      gameId: f.game.gameId,
      nativeTurn: 'story:1',
      sessionSeq: 20,
      toolCallIds: [out.toolCallId],
      playerInput: '你好',
      assistantText: '旅人走来。',
    });
    const b = f.runtime.recordNativeStoryTurn({
      gameId: f.game.gameId,
      nativeTurn: 'story:1',
      sessionSeq: 20,
      playerInput: '你好',
      assistantText: '旅人走来。',
    });
    assert.equal(a?.checkpointId, b?.checkpointId);
    assert.equal(a?.sessionSeq, 20);
    assert.deepEqual(a?.toolCallIds, [out.toolCallId]);
    const c = f.runtime.recordNativeStoryTurn({
      gameId: f.game.gameId,
      nativeTurn: 'story:2',
      sessionSeq: 30,
      playerInput: '再次问候',
      assistantText: '旅人走来。',
    });
    assert.equal(
      c?.turnNumber,
      2,
      'distinct native turns may have identical text',
    );
    assert.equal(
      f.runtime.getDshPromptBundle(f.game.gameId, 'co_creation').phase,
      'co_creation',
    );
    assert.equal(
      new TarvenService(new Context(), f.runtime).resolve('story').gameId,
      f.game.gameId,
    );
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('failed character retrieval rejects without archiving and the queue recovers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-failure-'));
  const driver = new FixtureLlmDriver();
  let fail = true;
  const runtime = new TarvenRuntime(dir, {
    llmDriver: driver,
    characterDesignRunner: async (params) => {
      if (fail) throw new Error('资料库检索失败');
      return driver.designCharacter(params);
    },
  });
  try {
    const { game } = await runtime.startCoCreationSession({
      skipInitialLlmGreeting: true,
    });
    const input = {
      gameId: game.gameId,

      roleInStory: '旅人',
      worldContext: '渡口',
    };
    await assert.rejects(
      runtime.observers.designCharacter(input),
      /资料库检索失败/,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      runtime.world.listEntityCards(game.gameId).length,
      0,
    );
    assert.equal(
      runtime.store.listEvents(game.gameId, {
        kind: 'Exposure',
        domain: 'character',
      }).length,
      0,
    );
    fail = false;
    await runtime.observers.designCharacter(input);
    assert.equal(
      runtime.world.listEntityCards(game.gameId).length,
      1,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mixed character feedback persists separate appearance and personality hypotheses', async () => {
  const f = await fixture();
  try {
    const base = await new FixtureLlmDriver().analyzeFeedback({
      domain: 'character',
      feedback: { freeText: '朴素衣着，谨慎的值守员', polarity: 'like' },
      target: { id: 'one' },
    } as any);
    const driver = f.driver;
    driver.analyzeFeedback = async () => ({
      ...base,
      characterHypotheses: [
        {
          category: 'appearance',
          feature: '朴素衣着',
          keywords: ['plain clothes'],
          explanation: '外貌偏好',
          applicableConditions: [],
          counterExamples: [],
        },
        {
          category: 'personality',
          feature: '谨慎的值守员',
          keywords: ['cautious', 'keeper'],
          explanation: '性格与身份偏好',
          applicableConditions: [],
          counterExamples: [],
        },
      ],
    });
    await f.runtime.submitExplicitUiFeedback({
      gameId: f.game.gameId,
      uiEntry: 'character_card',
      target: { type: 'character', id: 'one' },
      polarity: 'like',
      freeText: '朴素衣着，谨慎的值守员',
    });
    const events = f.runtime.store.listEvents(f.game.gameId, {
      kind: 'Hypothesis',
      domain: 'character',
    });
    assert.deepEqual(
      events.map((e) => (e.payload as any).category),
      ['appearance', 'personality'],
    );
    const text = f.runtime.observers.readObserverFiles(
      f.game.gameId,
      'character',
    ).hypothesesMd;
    assert.match(text, /朴素衣着/);
    assert.doesNotMatch(text, /hyp-character|evt-/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('classification and character schema reject malformed outputs', () => {
  const base = {
    feature: '特征',
    keywords: ['特征'],
    explanation: '证据',
    applicableConditions: [],
    counterExamples: [],
  };
  assert.deepEqual(
    readCharacterHypotheses([
      { ...base, category: 'appearance' },
      { ...base, category: 'personality' },
    ]).map((h) => h.category),
    ['appearance', 'personality'],
  );
  assert.throws(() =>
    readCharacterHypotheses([{ ...base, category: 'mixed' }]),
  );
  assert.throws(() => readCharacterHypotheses(undefined));
  assert.throws(() =>
    parseCharacterDesign({ template: { suggestedName: '名字' } }),
  );
  assert.throws(() =>
    remote.methods['tarven/state'].input().create().parse({ wrong: {} }),
  );
});

test('turn projection shows only successful design results and deduplicates replay', async () => {
  let plugin: any;
  let definition: any;
  const slots = new Map<string, any>();
  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({
      type,
      props,
      children,
    }),
  };
  const window = {
    __ModuleLoader__: {
      load: (entry: any) => {
        plugin = entry.factory((name: string) =>
          name === 'react'
            ? react
            : name === 'dsh-tarven-plugin/remote'
              ? { default: {} }
              : {},
        );
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js', 'utf8'),
    { window, setInterval: () => 1, clearInterval: () => {} },
  );
  const context = {
    inject: async (_names: string[], callback: any) => callback(context),
    remote: { $mount() {}, tarven: { workspaceGames: async () => ({ok:true,value:[]}) } },
    effect: (fn: any) => fn(),
    contextMenus: { register: () => () => {} },
    slots: {
      register: (spec: any, component: any) => slots.set(spec.id || spec.key, component),
      inject: (_n: any, callback: any) => callback(),
    },
    uiConversation: {
      events: {
        register: (value: any) => {
          definition = value;
        },
      },
    },
  };
  await plugin.apply(context);
  let state = definition.start({}, { event: { data: { turn: 1 } } });
  state = definition.update(
    { state },
    {
      event: {
        type: 'tool/call',
        data: { callId: 'one', name: 'design_character' },
      },
    },
  );
  const result = {
    event: {
      type: 'tool/result',
      data: {
        message: {
          source: { callId: 'one' },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                characterId: 'c1',
                template: {
                  suggestedName: '原创名字',
                  gender: '未设定',
                  appearance: '外貌',
                  personality: '性格',
                },
              }),
            },
          ],
        },
      },
    },
  };
  state = definition.update({ state }, result);
  state = definition.update({ state }, result);
  assert.equal(state.cards.length, 1);
  assert.equal(slots.has('tarven-characters'), false);
  for (const name of ['design_character', 'consult_scene']) assert.equal(typeof slots.get(name), 'function');
  assert.equal(slots.has('consult_world'), false);
});

function testContext(ctx = new Context()) {
  ctx.provide('workspaceRegistry' as any, { create: async (directory: string) => ({ id: 'workspace-' + directory.split('/').at(-1) }) } as any);
  return ctx;
}

test('binding a Story keeps the native opening flow free of session writes', async () => {
  const f = await fixture();
  try {
    await f.service.gamesCoCreateDraft({gameId:f.game.gameId,worldSummary:'世界',playerName: '阿舟', protagonistSummary:'主角',openingSummary:'进入城镇'});
    await f.service.gamesConfirmCoCreation({gameId:f.game.gameId});
    f.service.initializeStorySession = async () => { throw new Error('binding must not prepare a model request'); };
    await f.service.bind({gameId:f.game.gameId,dshSessionId:'native-opening'});
    await f.service.bind({gameId:f.game.gameId,dshSessionId:'native-opening'});
    assert.equal(f.service.resolve('native-opening').phase,'playing');
  } finally { fs.rmSync(f.dir,{recursive:true,force:true}); }
});

test('native co-creation saves settings directly without a world consultation tool', async () => {
  const f = await fixture();
  const ctx = new Context();
  try {
    await f.service.bind({ gameId: f.game.gameId, dshSessionId: 'guide' });
    const tools = new Map<string, any>();
    const conditions = new Map<string, any>();
    ctx.provide('workspaceRegistry' as any, { initializeDefault: async () => {} } as any);
    ctx.provide('tools' as any, { register: (tool: any, options: any) => {
      tools.set(tool.name, tool);
      conditions.set(tool.name, options.when);
    } } as any);
    ctx.provide('typert' as any, { register() {} } as any);
    const { apply } = await import('../plugins/dsh-tarven-plugin/src/index.ts');
    await apply(ctx, { workspaceDirectory: f.dir, personaCapsDirectory: f.dir });
    const service: TarvenService = (ctx as any).tarven;
    const attach = async (id: string) => {
      let preStep: any;
      const restrictions = new Set<any>();
      const agent = { session: { id, header: {}, snapshotEvents: () => [] }, ctx: {
        on: (event: string, handler: any) => { if (event === 'agent/pre-step') preStep = handler; },
        systemPrompt: { suppressRuntimeContext() {}, section() {}, context() {} },
        tools: { restrict: (policy: any) => { restrictions.add(policy); return () => restrictions.delete(policy); } },
      } };
      await ctx.parallel('agent/created' as any, { agent });
      const allowed = [...restrictions][0].allow.filter((name: string) => conditions.get(name)({ agent }));
      await preStep({}, async () => ({ kind: 'reject' }));
      assert.equal(restrictions.size, 1);
      return { agent, allowed };
    };
    const guide = await attach('guide');
    assert.equal(tools.has('consult_world'), false);
    assert.deepEqual(guide.allowed, ['save_co_creation_draft', 'complete_co_creation']);
    assert.equal(guide.allowed.includes('consult_scene'), false);
    assert.equal(guide.allowed.includes('design_character'), false);
    const exec = { agent: guide.agent, callId: 'draft', signal: new AbortController().signal };
    await tools.get('save_co_creation_draft').execute({ worldSummary: '世界', playerName: '阿舟', protagonistSummary: '信使', openingSummary: '开场' }, exec);
    await tools.get('complete_co_creation').execute({}, exec);
    assert.match(service.runtime.world.readWorldFiles(f.game.gameId)['WORLD.md'], /世界/);
    await service.bind({ gameId: f.game.gameId, dshSessionId: 'story' });
    const story = await attach('story');
    assert.equal(story.allowed.includes('consult_world'), false);
    assert.ok(story.allowed.includes('consult_scene'));
    assert.ok(story.allowed.includes('design_character'));
    assert.equal((await attach('guide')).allowed.includes('consult_world'), false);
  } finally {
    await ctx.parallel('dispose' as any);
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
