import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as PresetPlugin from '../src/agents/preset.ts';
import {
  assertConciseCharacterProposal,
  countEffectiveUnits,
} from '../src/agents/designers/character.ts';
import { assertConciseSceneProposal } from '../src/agents/designers/scene.ts';
import { completedActionSeqs } from '../src/agents/story/wish-assistant.ts';
import { TarvenService } from '../src/agents/registry.ts';
import { writeFileAtomic } from '../src/agents/workspace.ts';
import * as HostPlugin from '../src/index.ts';
import { createSceneContextTool } from '../src/tools/designer-tools.ts';
import {
  MODEL_ROLES,
  TARVEN_RPC_METHODS,
  type ModelRole,
  type ModelRoutes,
} from '../src/ui/remote.ts';

function createMockHostEnvironment(options: {
  workspaceDir: string;
  personaCapsDir: string;
  models?: ModelRoutes;
  subagentBehavior?: (spec: any) => Promise<void>;
}) {
  const ctx = new Context();
  const emitter = new EventEmitter();
  const globalTools = new Map<string, { def: any; options?: any }>();
  const liveAgents = new Map<string, any>();
  const workspaces: { id: string; dir: string; name: string }[] = [];
  const registeredTypert: any[] = [];

  const rawCtx = ctx as any;
  const effects: (() => any)[] = [];
  rawCtx.effect = (fn: () => () => any) => {
    const disposer = fn();
    if (typeof disposer === 'function') effects.push(disposer);
    return disposer;
  };
  rawCtx.disposeEffects = async () => {
    for (const d of effects) await d();
  };
  rawCtx.on = (event: string, listener: (...args: any[]) => any) => {
    emitter.on(event, listener);
    return () => emitter.off(event, listener);
  };
  rawCtx.emit = (event: string, ...args: any[]) => emitter.emit(event, ...args);

  rawCtx.tools = {
    register(def: any, regOptions?: any) {
      globalTools.set(def.name, { def, options: regOptions });
      return () => globalTools.delete(def.name);
    },
    definitions(_agent?: any) {
      return [
        { name: 'bash' },
        { name: 'read' },
        { name: 'write' },
        { name: 'edit' },
        { name: 'apply_patch' },
        { name: 'web_search' },
        ...[...globalTools.values()].map((x) => x.def),
      ];
    },
  };

  rawCtx.systemPrompt = {
    suppressRuntimeContext() {},
    section() {
      return () => {};
    },
    context() {
      return () => {};
    },
  };

  rawCtx.workingDirectory = {
    dirs: new Map<any, string>(),
    get(session: any) {
      return this.dirs.get(session) ?? session?.header?.cwd;
    },
    async set(agent: any, cwd: string) {
      this.dirs.set(agent.session, cwd);
    },
  };

  rawCtx.workspaceRegistry = {
    async initializeDefault() {},
    async create(dir: string, name: string) {
      const id = `ws-${workspaces.length + 1}`;
      workspaces.push({ id, dir, name });
      return { id };
    },
    async rename(id: string, name: string) {
      const found = workspaces.find((w) => w.id === id);
      if (found) found.name = name;
    },
  };

  rawCtx.typert = {
    register(entry: any) {
      registeredTypert.push(entry);
    },
  };

  rawCtx.agentDefaultModel = {
    currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-default' }),
  };

  rawCtx.agents = {
    get: (id: string) => liveAgents.get(id),
  };

  rawCtx.subagents = {
    interruptCalls: [] as string[],
    interrupt(sessionId: string) {
      this.interruptCalls.push(sessionId);
    },
    async startActivation(spec: any) {
      const childId = spec.childId ?? `sub-${Math.random().toString(36).slice(2, 10)}`;
      if (options.subagentBehavior) {
        await options.subagentBehavior({ ...spec, childId });
      }
      return {
        childId,
        result: Promise.resolve({ stopReason: 'completed', structured: spec.mockStructured }),
        dispose: async () => {},
      };
    },
  };

  function registerMockAgent(id: string, meta: { cwd?: string; origin?: string; agentPreset?: string } = {}) {
    const appendedEvents: any[] = [];
    const restrictions: any[] = [];
    const guards: any[] = [];
    const sections = new Map<string, () => string>();
    const contexts = new Map<string, () => string>();
    let selectedModel: { provider: string; model: string } | undefined;

    const session = {
      id,
      header: { ...meta },
      append(type: string, data: any) {
        appendedEvents.push({ seq: appendedEvents.length, type, data, surfaceOp: 'append' });
      },
      snapshotEvents: () => appendedEvents,
    };

    const agent: any = {
      id,
      status: 'idle',
      session,
      selectedModel: () => selectedModel,
      restrictions,
      guards,
      sections,
      contexts,
      steered: [] as any[],
      steer(msg: any) {
        this.steered.push(msg);
      },
      model: {
        current: () => selectedModel ?? { provider: 'deepseek-official', model: 'session-current' },
        select(sel: { provider: string; model: string }) {
          selectedModel = sel;
        },
      },
      ctx: {
        on: rawCtx.on,
        tools: {
          restrict(filter: any) {
            restrictions.push(filter);
            return () => {
              const idx = restrictions.indexOf(filter);
              if (idx >= 0) restrictions.splice(idx, 1);
            };
          },
          guard(fn: any) {
            guards.push(fn);
            return () => {};
          },
        },
        systemPrompt: {
          suppressRuntimeContext() {},
          section(spec: any) {
            sections.set(spec.name, spec.text);
            return () => sections.delete(spec.name);
          },
          context(spec: any) {
            contexts.set(spec.name, spec.text);
            return () => contexts.delete(spec.name);
          },
        },
      },
    };
    liveAgents.set(id, agent);
    return agent;
  }

  const config = {
    observerTimeoutMs: 30_000,
    workspaceDirectory: options.workspaceDir,
    personaCapsDirectory: options.personaCapsDir,
    models: {
      get: () => options.models ?? {},
    },
    storyPreset: { get: () => 'SFW·说书人' as const },
  };

  return {
    ctx,
    emitter,
    config,
    globalTools,
    liveAgents,
    workspaces,
    registeredTypert,
    registerMockAgent,
  };
}

test('CharacterDesignerAgent & SceneDesignerAgent enforce staging validation, bash search guard, and neutral scene context reading', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-designers-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  fs.writeFileSync(path.join(capsDir, 'sample.md'), '沉静修钟人，常戴黄铜单镜。\n', 'utf-8');

  try {
    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
    });
    const service = new TarvenService(env.ctx, env.config);
    service.installHostHooks();

    // Create game & confirm co-creation
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-design' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 海港日常\n\n宁静小镇。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 苏禾\n---\n\n邮局分拣员。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n清晨送信。\n');
    await service.gamesConfirmCoCreation({ gameId: game.gameId });

    // Verify CharacterDesignerAgent turn-stop validation requires bash call first and valid PROPOSAL.md
    const charStaging = service.characterDesigner.resolveCwd({ gameId: game.gameId, reviewId: 'r-char-1' });
    const charSubagent = env.registerMockAgent('sub-char-1', {
      cwd: charStaging,
      origin: 'subagent',
      agentPreset: 'tarven-character',
    });
    charSubagent.session.append('turn/start', { turn: 1 });
    assert.match(
      service.characterDesigner.validateTurnStop(charSubagent) ?? '',
      /必须先使用 bash 工具/,
    );

    charSubagent.session.append('tool/call', { callId: 'c1', name: 'bash' });
    assert.match(
      service.characterDesigner.validateTurnStop(charSubagent) ?? '',
      /未找到人物提案文件 PROPOSAL\.md/,
    );

    service.workspace.writeCharacterProposal(game.gameId, 'r-char-1', {
      name: '周叙',
      gender: '男',
      identity: '老街修表匠',
      appearance: '戴细框眼镜，袖口整洁',
      personality: '耐心温和',
      affiliations: [],
      content: '',
      candidateKeywords: ['温和'],
      explorationKeywords: ['手艺人'],
      rationale: '贴合小镇氛围',
    });
    assert.equal(service.characterDesigner.validateTurnStop(charSubagent), undefined);

    // Verify `read_scene_context` tool works from SceneDesignerAgent staging cwd
    const sceneStaging = service.sceneDesigner.resolveCwd({ gameId: game.gameId, reviewId: 'r-scene-1' });
    const sceneSubagent = env.registerMockAgent('sub-scene-1', {
      cwd: sceneStaging,
      origin: 'subagent',
      agentPreset: 'tarven-scene',
    });
    const sceneTool = createSceneContextTool(() => service);
    const worldRes = JSON.parse(await (sceneTool as any).execute({ section: 'world' }, { agent: sceneSubagent }));
    assert.match(worldRes.worldMd, /海港日常/);
    const subjectsRes = JSON.parse(
      await (sceneTool as any).execute({ section: 'subjects', offset: 0 }, { agent: sceneSubagent }),
    );
    assert.equal(subjectsRes.items[0].id, 'protagonist');

    // Missing personaCapsDirectory fails loudly
    const brokenEnv = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: path.join(root, 'non-existent-caps'),
    });
    const brokenService = new TarvenService(brokenEnv.ctx, brokenEnv.config);
    await assert.rejects(
      () =>
        brokenService.characterDesigner.generateProposal({
          reviewId: 'r-fail',
          gameId: game.gameId,
          chapterId: 'ch-1',
          parentSessionId: 's-1',
          worldContext: '街口',
          roleInStory: '店主',
        }),
      /角色灵感资料目录不可用/,
    );

    await service.dispose();
    await brokenService.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ConsultationReviewGate handles retry (with synchronous Observer wait), accept promotion, and reject cleanup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-review-gate-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    let generatedVersion = 0;
    const observerProcessedOrder: string[] = [];

    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
      subagentBehavior: async (spec) => {
        if (spec.agentPreset === 'tarven-character') {
          generatedVersion += 1;
          observerProcessedOrder.push(`generate-v${generatedVersion}`);
          writeFileAtomic(
            path.join(spec.cwd, 'PROPOSAL.md'),
            `---
name: 角色版本${generatedVersion}
gender: 女
affiliations: []
candidateKeywords: ["干练"]
explorationKeywords: ["温和"]
rationale: 测试提案
---

# 角色版本${generatedVersion}

## 身份与背景

茶铺掌柜（第 ${generatedVersion} 版）

## 外貌与穿搭

素色棉麻围裙

## 性格与处事

说话爽利，记性极好
`,
          );
        } else if (spec.agentPreset === 'tarven-scene') {
          writeFileAtomic(
            path.join(spec.cwd, 'PROPOSAL.md'),
            `---
name: 街角茶铺
spaceType: 店铺
parentSceneId: null
ownerId: protagonist
---

# 街角茶铺

## 空间结构

敞亮竹帘门面与四张方桌

## 氛围与细节

茶香袅袅，午后微风
`,
          );
        }
      },
    });

    const service = new TarvenService(env.ctx, env.config);
    // Spy on observers.processFeedback to verify retry awaits it BEFORE regenerating
    (service.observers as any).processFeedback = async (fb: any) => {
      observerProcessedOrder.push(`observer:${fb.domain}:${fb.payload.freeText}`);
      return { updatedSummary: true };
    };
    (service.observers as any).enqueueFeedback = () => ({ accepted: true, feedbackEventId: 'fb-async' });

    const { game } = await service.gamesCoCreateStart({ gameId: 'g-gate' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 茶街\n\n老街。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 沈青\n---\n\n旅人。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n午后歇脚。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

    const storyAgent = env.registerMockAgent('sess-story-1', { cwd: root });
    await service.bind({ dshSessionId: storyAgent.id, gameId: game.gameId, chapterId: chapter.id });

    // Start character review (runs asynchronously while paused waiting for player decision)
    const reviewPromise = service.reviews.runCharacterReview({
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: storyAgent.id,
      callId: 'call-char-1',
      worldContext: '茶街偶遇',
      roleInStory: '茶铺掌柜',
      signal: new AbortController().signal,
    });

    // Wait until initial proposal is pending
    for (let i = 0; i < 20 && (await service.consultationsState({ dshSessionId: storyAgent.id }))[0]?.output === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const pendingState = await service.consultationsState({ dshSessionId: storyAgent.id });
    assert.equal(pendingState.length, 1);
    assert.equal(pendingState[0].version, 1);
    assert.equal((pendingState[0].output as any).name, '角色版本1');
    // Live world characters still empty before accept!
    assert.equal(service.workspace.listCharacters(game.gameId).length, 0);

    // Retry with preference -> must run Observer synchronously before generating v2
    const retriedRow = await service.consultationsDecide({
      dshSessionId: storyAgent.id,
      id: pendingState[0].id,
      version: 1,
      action: 'retry',
      preference: '希望语气更温和沉稳一些',
    });
    assert.equal(retriedRow.version, 2);
    assert.equal((retriedRow.output as any).name, '角色版本2');
    assert.equal(retriedRow.history.length, 1);
    assert.deepEqual(observerProcessedOrder, [
      'generate-v1',
      'observer:character:希望语气更温和沉稳一些',
      'generate-v2',
    ]);

    // Accept v2 -> commits to world/characters/ and resolves Story tool call
    const acceptedRow = await service.consultationsDecide({
      dshSessionId: storyAgent.id,
      id: retriedRow.id,
      version: 2,
      action: 'accept',
    });
    assert.equal(acceptedRow.status, 'accepted');
    const resolvedToolOutput = (await reviewPromise) as any;
    assert.equal(resolvedToolOutput.reviewStatus, 'accepted');
    assert.equal(resolvedToolOutput.character.name, '角色版本2');
    assert.equal(service.workspace.listCharacters(game.gameId).length, 1);

    // Reject scene review -> cleans staging and leaves world/scenes/ empty
    const sceneReviewPromise = service.reviews.runSceneReview({
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: storyAgent.id,
      callId: 'call-scene-1',
      name: '街角茶铺',
      spaceType: '店铺',
      signal: new AbortController().signal,
    });
    for (
      let i = 0;
      i < 20 &&
      (await service.consultationsState({ dshSessionId: storyAgent.id })).find((r) => r.callId === 'call-scene-1')
        ?.output === null;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const sceneRow = (await service.consultationsState({ dshSessionId: storyAgent.id })).find(
      (r) => r.callId === 'call-scene-1',
    )!;
    await service.consultationsDecide({
      dshSessionId: storyAgent.id,
      id: sceneRow.id,
      version: 1,
      action: 'reject',
    });
    const rejectedResult = (await sceneReviewPromise) as any;
    assert.equal(rejectedResult.reviewStatus, 'rejected');
    assert.equal(service.workspace.listScenes(game.gameId).length, 0);

    await service.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ConsultationReviewGate exposes status: "generating" during both initial Designer run and retry (Observer + Designer), and recovers interrupted generating state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-generating-gate-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    let generatedVersion = 0;
    let currentSubagentStarted = Promise.withResolvers<void>();
    let allowSubagentFinish = Promise.withResolvers<void>();
    let currentObserverStarted = Promise.withResolvers<void>();
    let allowObserverFinish = Promise.withResolvers<void>();

    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
      subagentBehavior: async (spec) => {
        if (spec.agentPreset === 'tarven-character') {
          currentSubagentStarted.resolve();
          await allowSubagentFinish.promise;
          generatedVersion += 1;
          writeFileAtomic(
            path.join(spec.cwd, 'PROPOSAL.md'),
            `---
name: 角色候选${generatedVersion}
gender: 女
affiliations: []
candidateKeywords: ["干练"]
explorationKeywords: ["沉稳"]
rationale: 生成态校验
---

# 角色候选${generatedVersion}

## 身份与背景

港务局文书（第 ${generatedVersion} 版）

## 外貌与穿搭

深蓝呢绒短外套

## 性格与处事

言简意赅，做事稳妥
`,
          );
        }
      },
    });

    const service = new TarvenService(env.ctx, env.config);
    (service.observers as any).processFeedback = async () => {
      currentObserverStarted.resolve();
      await allowObserverFinish.promise;
      return { updatedSummary: true };
    };
    (service.observers as any).enqueueFeedback = () => ({ accepted: true, feedbackEventId: 'fb-1' });

    const { game } = await service.gamesCoCreateStart({ gameId: 'g-gen' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 雾港\n\n海滨小城。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 顾言\n---\n\n船长。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n停靠码头。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

    const storyAgent = env.registerMockAgent('sess-gen-1', { cwd: root });
    await service.bind({ dshSessionId: storyAgent.id, gameId: game.gameId, chapterId: chapter.id });

    // 1. Initial Designer run: immediately exposes `status: 'generating'` & `output: null` before PROPOSAL.md exists
    const reviewPromise = service.reviews.runCharacterReview({
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: storyAgent.id,
      callId: 'call-gen-1',
      worldContext: '码头登记',
      roleInStory: '港务局文书',
      signal: new AbortController().signal,
    });

    await currentSubagentStarted.promise;
    const initialGeneratingState = await service.consultationsState({ dshSessionId: storyAgent.id });
    assert.equal(initialGeneratingState.length, 1);
    assert.equal(initialGeneratingState[0]!.status, 'generating');
    assert.equal(initialGeneratingState[0]!.output, null);
    assert.equal(initialGeneratingState[0]!.version, 1);

    // Rejects player decisions while Designer is still generating
    await assert.rejects(
      () =>
        service.consultationsDecide({
          dshSessionId: storyAgent.id,
          id: initialGeneratingState[0]!.id,
          version: 1,
          action: 'accept',
        }),
      /正在生成候选设定/,
    );

    // Allow v1 Designer subagent to write PROPOSAL.md -> transitions to `status: 'pending'`
    allowSubagentFinish.resolve();
    for (
      let i = 0;
      i < 30 && (await service.consultationsState({ dshSessionId: storyAgent.id }))[0]?.status === 'generating';
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const v1Pending = (await service.consultationsState({ dshSessionId: storyAgent.id }))[0]!;
    assert.equal(v1Pending.status, 'pending');
    assert.equal(v1Pending.version, 1);
    assert.equal((v1Pending.output as any)?.name, '角色候选1');

    // 2. Retry Designer run: immediately transitions to `status: 'generating'` across Observer AND v2 Designer
    currentSubagentStarted = Promise.withResolvers<void>();
    allowSubagentFinish = Promise.withResolvers<void>();
    currentObserverStarted = Promise.withResolvers<void>();
    allowObserverFinish = Promise.withResolvers<void>();

    const retryPromise = service.consultationsDecide({
      dshSessionId: storyAgent.id,
      id: v1Pending.id,
      version: 1,
      action: 'retry',
      preference: '气质更温和一些',
    });

    // 2a. Paused inside Observer: already `status: 'generating'`, `output: null`, `version: 2`, `processingPreference: true`
    await currentObserverStarted.promise;
    const duringObserver = (await service.consultationsState({ dshSessionId: storyAgent.id }))[0]!;
    assert.equal(duringObserver.status, 'generating');
    assert.equal(duringObserver.output, null);
    assert.equal(duringObserver.version, 2);
    assert.equal(duringObserver.processingPreference, true);
    assert.equal(duringObserver.history.length, 1);

    // 2b. Finish Observer, pause inside v2 Designer: STILL `status: 'generating'`, `output: null`, `processingPreference: false`
    allowObserverFinish.resolve();
    await currentSubagentStarted.promise;
    const duringDesignerV2 = (await service.consultationsState({ dshSessionId: storyAgent.id }))[0]!;
    assert.equal(duringDesignerV2.status, 'generating');
    assert.equal(duringDesignerV2.output, null);
    assert.equal(duringDesignerV2.version, 2);
    assert.equal(duringDesignerV2.processingPreference, false);

    // 2c. Finish v2 Designer -> returns to `status: 'pending'` with v2 proposal
    allowSubagentFinish.resolve();
    const v2Pending = await retryPromise;
    assert.equal(v2Pending.status, 'pending');
    assert.equal(v2Pending.version, 2);
    assert.equal((v2Pending.output as any)?.name, '角色候选2');

    // Cleanly reject to settle `reviewPromise`
    await service.consultationsDecide({
      dshSessionId: storyAgent.id,
      id: v2Pending.id,
      version: 2,
      action: 'reject',
    });
    await reviewPromise;

    // 3. Restart recovery: leftover `status: 'generating'` REVIEW.md becomes `status: 'failed'`
    const leftoverDir = service.workspace.stagingDir(game.gameId, 'rev-leftover-gen');
    fs.mkdirSync(leftoverDir, { recursive: true });
    writeFileAtomic(
      path.join(leftoverDir, 'REVIEW.md'),
      `---
row:
  id: rev-leftover-gen
  gameId: ${game.gameId}
  sessionId: ${storyAgent.id}
  callId: call-leftover
  tool: consult_scene
  version: 1
  status: generating
  output: null
  history: []
task:
  kind: consult_scene
  gameId: ${game.gameId}
  chapterId: ${chapter.id}
  parentSessionId: ${storyAgent.id}
  callId: call-leftover
  name: 旧灯塔
  spaceType: 建筑
  parentSceneId: null
  expectedSceneRevision: 0
---

# 构思审核 rev-leftover-gen
`,
    );

    const restartedEnv = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
    });
    const restartedService = new TarvenService(restartedEnv.ctx, restartedEnv.config);
    const recoveredRows = await restartedService.consultationsState({ dshSessionId: storyAgent.id });
    const recovered = recoveredRows.find((r) => r.id === 'rev-leftover-gen');
    assert.ok(recovered);
    assert.equal(recovered!.status, 'failed');
    assert.match(recovered!.error ?? '', /服务已重启/);

    await service.dispose();
    await restartedService.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Host plugin entry, polymorphic 10-role registry, preset bridge, model routing, and all 19 RPC handlers work cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-host-rpc-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
      models: {
        coCreation: { provider: 'p-co', model: 'm-co' },
        story: { provider: 'p-story', model: 'm-story' },
        character: { provider: 'p-char', model: 'm-char' },
      },
    });

    await HostPlugin.apply(env.ctx, env.config);
    const service = env.ctx.tarven as TarvenService;
    assert.ok(service);
    assert.equal(env.registeredTypert.length, 1);
    assert.equal(Object.keys(env.registeredTypert[0].invocations).length, TARVEN_RPC_METHODS.length);

    // Every one of the 10 ModelRoles maps to a distinct polymorphic TarvenAgent instance
    for (const role of Object.keys(MODEL_ROLES) as ModelRole[]) {
      const agentObj = service.getAgentByRole(role);
      assert.equal(agentObj.role, role);
      assert.equal(typeof (service as any)[TARVEN_RPC_METHODS[0]], 'function');
    }
    for (const rpcMethod of TARVEN_RPC_METHODS) {
      assert.equal(typeof (service as any)[rpcMethod], 'function', `Missing RPC handler ${rpcMethod}`);
    }

    // Verify preset bridge delegates installPreset cleanly
    const presetRegisteredTools: string[] = [];
    const mockPresetCtx: any = {
      tarven: service,
      plugin: async () => {},
      tools: {
        register(def: any) {
          presetRegisteredTools.push(def.name);
        },
        definitions: () => [{ name: 'bash' }, { name: 'read' }, { name: 'write' }, { name: 'edit' }],
      },
      systemPrompt: {
        suppressRuntimeContext() {},
        section() {},
      },
      on() {},
    };
    await PresetPlugin.apply(mockPresetCtx, { role: 'scene' });
    assert.deepEqual(presetRegisteredTools, ['read_scene_context']);

    // Verify CoCreation vs Story session binding, tool boundary (A2), and `turn/start` model selection
    const coSession = env.registerMockAgent('sess-co');
    env.emitter.emit('agent/created', { agent: coSession });
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-rpc', dshSessionId: coSession.id });
    assert.equal(game.coCreationSessionId, coSession.id);

    // CoCreationAgent allows bash/file tools (`deny` only blocks `web_search` and Story-only tools, NOT `bash`/`write`/`edit`)
    const coDenied = new Set(coSession.restrictions.flatMap((r: any) => r.deny ?? []));
    assert.equal(coDenied.has('write'), false);
    assert.equal(coDenied.has('edit'), false);
    assert.equal(coDenied.has('web_search'), true);

    // `turn/start` selects `coCreation` configured model
    env.emitter.emit('session/event', coSession.session, { type: 'turn/start', data: { turn: 1 } });
    assert.deepEqual(coSession.selectedModel(), { provider: 'p-co', model: 'm-co' });

    // Confirm co-creation -> coSession STILL resolves as `co_creation` while storySession resolves as `playing`!
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 港口来信\n\n海岛邮局。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 陆离\n---\n\n邮差。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n第一班渡轮靠岸。\n');
    const confirmed = await service.gamesConfirmCoCreation({ gameId: game.gameId });
    assert.equal(service.resolveSession(coSession.id).phase, 'co_creation');

    const storySession = env.registerMockAgent('sess-story');
    env.emitter.emit('agent/created', { agent: storySession });
    await service.bind({
      dshSessionId: storySession.id,
      gameId: game.gameId,
      chapterId: confirmed.chapter.id,
    });

    // Decision A2: StoryAgent MUST deny `bash`, `read`, `write`, `edit`, `apply_patch`!
    const storyDenied = new Set(storySession.restrictions.flatMap((r: any) => r.deny ?? []));
    for (const forbidden of ['bash', 'read', 'write', 'edit', 'apply_patch']) {
      assert.equal(storyDenied.has(forbidden), true, `StoryAgent must deny ${forbidden}`);
    }
    assert.equal(storyDenied.has('design_character'), false);

    // `turn/start` on storySession selects `story` configured model
    env.emitter.emit('session/event', storySession.session, { type: 'turn/start', data: { turn: 1 } });
    assert.deepEqual(storySession.selectedModel(), { provider: 'p-story', model: 'm-story' });

    // Verify `preferenceCorrection` (current_game updates DIRECTION.md) & `playerCharacterUpdate` & `state`
    await service.preferenceCorrection({
      gameId: game.gameId,
      scope: 'current_game',
      directive: '偏重日常对话细节',
    });
    const updatedPlayer = await service.playerCharacterUpdate({
      gameId: game.gameId,
      revision: 1,
      name: '陆离',
      description: '海岛年轻邮差，熟悉每条石阶巷道。',
    });
    assert.equal(updatedPlayer.revision, 2);

    const dashboard = await service.state({ dshSessionId: storySession.id });
    assert.equal(dashboard.game?.title, '港口来信');
    assert.match(dashboard.worldFiles.directionMd, /偏重日常对话细节/);
    assert.equal(dashboard.playerCharacter?.description, '海岛年轻邮差，熟悉每条石阶巷道。');

    const wsGames = await service.workspaceGames({});
    assert.equal(wsGames.length, 1);
    const wsState = await service.workspaceState({ workspaceId: wsGames[0].workspaceId });
    assert.equal(wsState?.game?.gameId, game.gameId);

    await (env.ctx as any).disposeEffects();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A new co-creation session can inherit preferences and opening setup independently', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-inherited-preferences-'));
  const env = createMockHostEnvironment({
    workspaceDir: path.join(root, 'ws'),
    personaCapsDir: path.join(root, 'caps'),
  });
  const service = new TarvenService(env.ctx, {
    ...env.config,
    storyPreset: { get: () => 'SFW·AI助手' },
  });

  try {
    service.installHostHooks();
    const source = service.workspace.createGame({ gameId: 'source', coCreationSessionId: 'sess-source' });
    const preference = '玩家行动后，用简短的白描承接。';
    const setupFiles = {
      'WORLD.md': '# 雾港旧篇\r\n\r\n守港行会管理渡口。',
      'PROTAGONIST.md': '---\nrevision: 3\nname: 乔伊\n---\n\n# 乔伊\n\n守港行会的信使。\n',
      'OPENING.md': '# 开篇情境\n\n乔伊在渡口接过一封信。\n',
      'DIRECTION.md': '# 本篇故事基调\n\n- 克制地写海港日常。\n',
    };
    for (const [filename, content] of Object.entries(setupFiles)) {
      fs.writeFileSync(path.join(service.workspace.worldDir(source.gameId), filename), content);
    }
    const { chapter: sourceChapter } = await service.gamesConfirmCoCreation({ gameId: source.gameId });
    service.workspace.recordFeedback({
      gameId: source.gameId,
      uiEntry: 'message_writing',
      target: { type: 'story_message', id: 'msg-source' },
      domain: 'writing',
      polarity: 'like',
    });
    writeFileAtomic(
      path.join(service.workspace.observerDir(source.gameId, 'writing'), 'SUMMARY.md'),
      `# 当前偏好摘要\n\n- ${preference}\n`,
    );
    service.workspace.rebuildProfileMd(source.gameId);

    for (const { inheritPreferences, inheritSetup } of [
      { inheritPreferences: true, inheritSetup: false },
      { inheritPreferences: false, inheritSetup: false },
      { inheritPreferences: false, inheritSetup: true },
      { inheritPreferences: true, inheritSetup: true },
    ]) {
      const { game } = await service.gamesCoCreateStart({
        inheritFromGameId: inheritPreferences ? source.gameId : undefined,
        inheritSetupFromGameId: inheritSetup ? source.gameId : undefined,
      });
      assert.equal(game.phase, 'co_creation');
      assert.equal(game.coCreationConfirmed, false);
      assert.equal(game.coCreationSessionId, undefined);
      assert.equal(game.readyToStart, inheritSetup);
      assert.deepEqual(service.workspace.listChapters(game.gameId), []);
      assert.deepEqual(service.workspace.listSubjects(game.gameId), []);
      assert.deepEqual(service.workspace.listObservationEvents(game.gameId), []);
      for (const [filename, content] of Object.entries(setupFiles)) {
        const actual = fs.readFileSync(path.join(service.workspace.worldDir(game.gameId), filename), 'utf-8');
        assert.equal(actual === content, inheritSetup, filename);
      }

      const coSession = env.registerMockAgent(`sess-${game.gameId}`);
      env.emitter.emit('agent/created', { agent: coSession });
      await service.bind({ dshSessionId: coSession.id, gameId: game.gameId });

      const prompt = coSession.sections.get('tarven-persona')!();
      const context = coSession.contexts.get('tarven-context')!();
      assert.match(prompt, /首条回复简短说明会沿用既往阅读偏好/);
      assert.equal(context.includes('既往阅读偏好'), inheritPreferences);
      assert.equal(context.includes(preference), inheritPreferences);
      assert.equal(context.includes('守港行会管理渡口。'), inheritSetup);
      assert.equal(context.includes('玩家姓名：乔伊'), inheritSetup);
      assert.equal(context.includes('乔伊在渡口接过一封信。'), inheritSetup);
      assert.equal(context.includes('克制地写海港日常。'), inheritSetup);

      const dashboard = await service.state({ dshSessionId: coSession.id });
      assert.equal(dashboard.summaries.writing.includes(preference), inheritPreferences);
      assert.equal(dashboard.worldFiles.directionMd, inheritSetup ? setupFiles['DIRECTION.md'] : '# 本篇故事基调\n');

      if (inheritSetup) {
        const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });
        assert.notEqual(chapter.id, sourceChapter.id);
        assert.equal(chapter.opening, '乔伊在渡口接过一封信。');
      }
    }
  } finally {
    await service.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CharacterDesignerAgent & SceneDesignerAgent isolate writing preferences from System Prompt and initial task Prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-designer-isolation-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  fs.writeFileSync(path.join(capsDir, 'sample.md'), '工匠，铜边单镜，寡言。\n', 'utf-8');

  try {
    const capturedSubagentSpecs: any[] = [];
    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
      subagentBehavior: async (spec) => {
        capturedSubagentSpecs.push(spec);
        if (spec.agentPreset === 'tarven-character') {
          writeFileAtomic(
            path.join(spec.cwd, 'PROPOSAL.md'),
            `---
name: 程墨
gender: 男
affiliations: []
candidateKeywords: ["沉静"]
explorationKeywords: ["手艺人"]
rationale: 修钟学徒短词条
---

# 程墨

## 身份与背景

- 当下身份：钟表铺修表师 / 校验走时
- 来历与隶属：本地学徒出身；独立从业

## 外貌与穿搭

- 体态面貌：青年 / 清瘦 / 鼻梁浅痕
- 衣着配饰：深灰亚麻工作衫、鹿皮工具袋

## 性格与处事

- 性情底色：沉静、专注
- 言行分寸：语速平缓；守时重诺
`,
          );
        } else if (spec.agentPreset === 'tarven-scene') {
          writeFileAtomic(
            path.join(spec.cwd, 'PROPOSAL.md'),
            `---
name: 钟表铺前堂
spaceType: 店铺
parentSceneId: null
ownerId: protagonist
---

# 钟表铺前堂

## 空间结构

- 拓扑连接：北接石板主街，木门通后坊
- 功能分区：临窗修表台、西侧挂钟陈列墙、木制柜台

## 氛围与细节

- 采光通风：临街玻璃橱窗自然光，通风平缓
- 物理要素：钟摆滴答声、机油气味、黄铜零件盒
`,
          );
        }
      },
    });

    const service = new TarvenService(env.ctx, env.config);
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-iso' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 雾钟巷\n\n临河老城区。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 林渡\n---\n\n钟表学徒。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n晨间开铺。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

    // Seed writing-related files (`PROFILE.md`, `observers/writing/*`, `DIRECTION.md`) with unique sentinels
    const writingSentinels = [
      'WRITING_SENTINEL_PROFILE_9001',
      'WRITING_SENTINEL_SUMMARY_9002',
      'WRITING_SENTINEL_HYPOTHESES_9003',
      'WRITING_SENTINEL_MEMORY_9004',
      'WRITING_SENTINEL_DIRECTION_9005',
    ];
    writeFileAtomic(
      path.join(service.workspace.playerDir(game.gameId), 'PROFILE.md'),
      `# 阅读偏好画像\n\n${writingSentinels[0]}：偏爱冷峻白描与克制留白。\n`,
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'writing'), 'SUMMARY.md'),
      `# 文笔偏好摘要\n\n- ${writingSentinels[1]}：忌华丽排比与煽情长句\n`,
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'writing'), 'HYPOTHESES.md'),
      `# 文笔待验证假设\n\n- ${writingSentinels[2]}：偏好短促对话节奏\n`,
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'writing'), 'MEMORY.md'),
      `# 文笔观察记录\n\n- ${writingSentinels[3]}：曾拒绝抒情散文化段落\n`,
    );
    service.workspace.writeDirectionMd(game.gameId, `${writingSentinels[4]}：行文保持平淡日常笔触`, 'replace');

    // Seed character & scene domain preferences to confirm legitimate domain preferences ARE still injected
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'character'), 'SUMMARY.md'),
      '# 人物偏好摘要\n\n- CHAR_DOMAIN_SUMMARY_111：偏爱手艺人干练反差\n',
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'character'), 'HYPOTHESES.md'),
      '# 人物假设\n\n- CHAR_DOMAIN_HYP_112：温和守信\n',
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'scene'), 'SUMMARY.md'),
      '# 场景偏好摘要\n\n- SCENE_DOMAIN_SUMMARY_221：偏爱老街作坊格局\n',
    );
    writeFileAtomic(
      path.join(service.workspace.observerDir(game.gameId, 'scene'), 'HYPOTHESES.md'),
      '# 场景假设\n\n- SCENE_DOMAIN_HYP_222：器物分区清晰\n',
    );

    const parentSession = env.registerMockAgent('sess-parent-iso', { cwd: root });
    await service.bind({ dshSessionId: parentSession.id, gameId: game.gameId, chapterId: chapter.id });

    // 1. System prompts & runtime contexts
    const charSysPrompt = service.characterDesigner.buildSystemPrompt();
    const sceneSysPrompt = service.sceneDesigner.buildSystemPrompt();
    const charRuntimeCtx = service.characterDesigner.buildRuntimeContext({
      gameId: game.gameId,
      chapterId: chapter.id,
      reviewId: 'r-iso-char',
    });
    const sceneRuntimeCtx = service.sceneDesigner.buildRuntimeContext({
      gameId: game.gameId,
      chapterId: chapter.id,
      reviewId: 'r-iso-scene',
    });

    assert.equal(charRuntimeCtx, '');
    assert.equal(sceneRuntimeCtx, '');
    assert.match(charSysPrompt, /能用词汇就用词汇/);
    assert.match(charSysPrompt, /其次是短句/);
    assert.match(charSysPrompt, /严禁使用长句描述/);
    assert.match(sceneSysPrompt, /能用词汇就用词汇/);
    assert.match(sceneSysPrompt, /其次是短句/);
    assert.match(sceneSysPrompt, /严禁使用长句描述/);

    // 2. Trigger initial proposal runs and inspect initial task prompts
    await service.characterDesigner.generateProposal({
      reviewId: 'r-iso-char',
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: parentSession.id,
      worldContext: '钟表铺早市',
      roleInStory: '修表师',
    });
    await service.sceneDesigner.generateProposal({
      reviewId: 'r-iso-scene',
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: parentSession.id,
      name: '钟表铺前堂',
      spaceType: '店铺',
      parentSceneId: null,
    });

    assert.equal(capturedSubagentSpecs.length, 2);
    const charTaskPrompt: string = capturedSubagentSpecs[0]!.prompt.map((b: any) => b.text).join('\n');
    const sceneTaskPrompt: string = capturedSubagentSpecs[1]!.prompt.map((b: any) => b.text).join('\n');

    // Verify character & scene domain preferences go ONLY to their respective Designer
    assert.match(charTaskPrompt, /CHAR_DOMAIN_SUMMARY_111/);
    assert.match(charTaskPrompt, /CHAR_DOMAIN_HYP_112/);
    assert.doesNotMatch(charTaskPrompt, /SCENE_DOMAIN_SUMMARY_221/);

    assert.match(sceneTaskPrompt, /SCENE_DOMAIN_SUMMARY_221/);
    assert.match(sceneTaskPrompt, /SCENE_DOMAIN_HYP_222/);
    assert.doesNotMatch(sceneTaskPrompt, /CHAR_DOMAIN_SUMMARY_111/);

    // Verify `read_scene_context` output also contains zero writing preferences
    const sceneSub = env.registerMockAgent('sub-scene-iso', {
      cwd: service.sceneDesigner.resolveCwd({ gameId: game.gameId, reviewId: 'r-iso-scene' }),
      origin: 'subagent',
      agentPreset: 'tarven-scene',
    });
    const sceneTool = createSceneContextTool(() => service);
    const sceneCtxPayloads = [
      await (sceneTool as any).execute({ section: 'world' }, { agent: sceneSub }),
      await (sceneTool as any).execute({ section: 'subjects', offset: 0 }, { agent: sceneSub }),
      await (sceneTool as any).execute({ section: 'subject', subjectId: 'protagonist' }, { agent: sceneSub }),
      await (sceneTool as any).execute({ section: 'scenes', offset: 0 }, { agent: sceneSub }),
    ].join('\n');

    for (const sentinel of writingSentinels) {
      for (const inspected of [charSysPrompt, sceneSysPrompt, charTaskPrompt, sceneTaskPrompt, sceneCtxPayloads]) {
        assert.equal(
          inspected.includes(sentinel),
          false,
          `Designer prompt/context leaked writing sentinel: ${sentinel}`,
        );
      }
    }

    await service.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CharacterDesignerAgent & SceneDesignerAgent enforce vocabulary-first conciseness, block long/compound sentences & internal leaks, and steer turn-stop self-correction', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-designer-concise-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  fs.writeFileSync(path.join(capsDir, 'sample.md'), '茶商，青布衫，算盘流利。\n', 'utf-8');

  try {
    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
    });
    const service = new TarvenService(env.ctx, env.config);

    const { game } = await service.gamesCoCreateStart({ gameId: 'g-concise' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 临津渡\n\n水陆码头。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 许岸\n---\n\n码头货栈记账员。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n早船靠岸。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });
    service.workspace.upsertSubject(game.gameId, {
      id: 'subj-guild',
      name: '临津漕帮',
      kind: 'collective',
      knownFacts: '本地水运商帮',
    });

    // Helper check on ASCII/Latin token folding so short codes/years don't cause false positives
    assert.equal(countEffectiveUnits('No.1892 货栈钥匙') <= 10, true);

    // ── 1. CharacterDesignerAgent conciseness & self-correction ───────────────
    const charRev = 'r-concise-char';
    const charStaging = service.characterDesigner.resolveCwd({ gameId: game.gameId, reviewId: charRev });
    const charSub = env.registerMockAgent('sub-concise-char', {
      cwd: charStaging,
      origin: 'subagent',
      agentPreset: 'tarven-character',
    });
    // Attach turn-stopping validation steering via `installTurnValidation`
    (service.characterDesigner as any).installTurnValidation(charSub);
    charSub.session.append('turn/start', { turn: 1 });
    charSub.session.append('tool/call', { callId: 'bash-1', name: 'bash' });

    // 1a. Reject overly long literary sentence (> 35 units) and steer self-correction on turn-stop
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
affiliations: ["subj-guild"]
candidateKeywords: ["干练"]
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 身份与背景

她自幼跟随老船工在烟波浩渺的江面上漂泊往来并独自撑起了整座临津北岸货栈的繁杂账目与船期调度

## 外貌与穿搭

- 衣着配饰：靛蓝短袄、牛皮护腕、铜哨

## 性格与处事

- 性情底色：干练、守信
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /超长句|过长修饰分句/);
    env.emitter.emit('agent/turn-stopping', { turn: 1 });
    await Promise.resolve();
    assert.equal(charSub.steered.length, 1);
    assert.match(charSub.steered[0]!.content[0].text, /校验未通过，请先修正后再结束本轮/);

    // 1b. Reject multi-comma run-on compound sentence (>= 3 commas & > 20 units)
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
affiliations: ["subj-guild"]
candidateKeywords: ["干练"]
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 身份与背景

- 当下身份：北岸货栈管事 / 船期调度

## 外貌与穿搭

- 衣着配饰：靛蓝短袄、牛皮护腕

## 性格与处事

她说话向来简短有力，眼神里透着几分审视，遇事从不拖泥带水，对账目更是分毫不让
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /多逗号连绵复句/);

    // 1c. Reject multi-sentence paragraph (>= 3 sentence stops in one entry)
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
affiliations: ["subj-guild"]
candidateKeywords: ["干练"]
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 身份与背景

- 当下身份：北岸货栈管事。早年随船跑江。如今专管大宗茶叶入库。

## 外貌与穿搭

- 衣着配饰：靛蓝短袄、牛皮护腕

## 性格与处事

- 性情底色：干练、果决
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /多句连贯段落描写/);

    // 1d. Reject internal filename or machine ID leak in body
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
affiliations: ["subj-guild"]
candidateKeywords: ["干练"]
explorationKeywords: []
rationale: 货运管事
---

# 梁秋水

## 身份与背景

- 来历与隶属：隶属 subj-guild，参见 PROFILE.md

## 外貌与穿搭

- 衣着配饰：靛蓝短袄

## 性格与处事

- 性情底色：干练
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /不得包含内部文件名|不得暴露内部机器编号/);

    // 1e. Accept valid vocabulary-first / `、` enumeration / short-clause proposal (including affiliations & natural names)
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
affiliations: ["subj-guild"]
candidateKeywords: ["干练", "重诺"]
explorationKeywords: ["冷面心热"]
rationale: 水运管事特征词
---

# 梁秋水

## 身份与背景

- 当下身份：北岸货栈大管事 / 船期与仓单核验
- 来历与隶属：渔家出身；隶属临津漕帮
- 当前处境：核对早船茶箱；与许岸交接货单

## 外貌与穿搭

- 体态面貌：三十上下 / 高挑利落 / 右手虎口老茧
- 衣着配饰：靛蓝布短袄、牛皮护腕、黄铜船哨、腰挂木牌

## 性格与处事

- 性情底色：干练、守信、外冷内热
- 言行分寸：报数简短清晰；按规章验货；照顾学徒

## 相关线索与物品

- 随身物品：三号仓黄铜钥匙（梁秋水本人保管 / 启闭茶仓）
- 知晓情况：昨夜上游水涨延误两艘货船（临津漕帮哨船传讯）
`,
    );
    assert.equal(service.characterDesigner.validateTurnStop(charSub), undefined);
    const parsedChar = service.characterDesigner.parseProposal(game.gameId, charRev);
    assert.doesNotThrow(() => assertConciseCharacterProposal(parsedChar));
    assert.deepEqual(parsedChar.affiliations, ['subj-guild']);
    const promotedChar = service.workspace.promoteCharacterProposal(game.gameId, charRev, { charId: 'char-liang' });
    assert.equal(promotedChar.name, '梁秋水');

    // ── 2. SceneDesignerAgent conciseness & self-correction ───────────────────
    const sceneRev = 'r-concise-scene';
    const sceneStaging = service.sceneDesigner.resolveCwd({ gameId: game.gameId, reviewId: sceneRev });
    const sceneSub = env.registerMockAgent('sub-concise-scene', {
      cwd: sceneStaging,
      origin: 'subagent',
      agentPreset: 'tarven-scene',
    });
    (service.sceneDesigner as any).installTurnValidation(sceneSub);

    // 2a. Reject literary prose / overly long single clause (> 20 effective chars) & steer self-correction
    writeFileAtomic(
      path.join(sceneStaging, 'PROPOSAL.md'),
      `---
name: 三号茶仓
spaceType: 仓房
parentSceneId: null
ownerId: char-liang
---

# 三号茶仓

## 空间结构

- 拓扑连接：推开厚重斑驳的包铁榆木大门便能看见高耸入云的杉木横梁与层层叠叠的竹制货架

## 氛围与细节

- 物理要素：干茶清香、石灰防潮包
`,
    );
    assert.match(service.sceneDesigner.validateTurnStop(sceneSub) ?? '', /单分句或词条过长/);
    charSub.steered.length = 0;
    env.emitter.emit('agent/turn-stopping', { turn: 2 });
    await Promise.resolve();
    assert.equal(sceneSub.steered.length, 1);
    assert.match(sceneSub.steered[0]!.content[0].text, /校验未通过，请先修正后再结束本轮/);

    // 2b. Reject multi-comma sentence (> 3 comma clauses)
    writeFileAtomic(
      path.join(sceneStaging, 'PROPOSAL.md'),
      `---
name: 三号茶仓
spaceType: 仓房
parentSceneId: null
ownerId: char-liang
---

# 三号茶仓

## 空间结构

- 格局：前门通栈桥，东侧堆茶箱，西侧设账台，后墙开气窗

## 氛围与细节

- 物理要素：干茶气味、石灰包
`,
    );
    assert.match(service.sceneDesigner.validateTurnStop(sceneSub) ?? '', /连续逗号长句/);

    // 2c. Reject `、` enumeration of multiple >10-char clauses (anti-bypass)
    writeFileAtomic(
      path.join(sceneStaging, 'PROPOSAL.md'),
      `---
name: 三号茶仓
spaceType: 仓房
parentSceneId: null
ownerId: char-liang
---

# 三号茶仓

## 空间结构

- 拓扑连接：北接码头栈桥 → 前门验货廊 → 仓内主通道

## 氛围与细节

- 光影气息：微弱天光透过高处木格气窗斜照地面、江面潮气混着陈年干茶香气弥漫四周
`,
    );
    assert.match(service.sceneDesigner.validateTurnStop(sceneSub) ?? '', /顿号串联了多个较长分句/);

    // 2d. Reject internal filename leak (`SUMMARY.md`)
    writeFileAtomic(
      path.join(sceneStaging, 'PROPOSAL.md'),
      `---
name: 三号茶仓
spaceType: 仓房
parentSceneId: null
ownerId: char-liang
---

# 三号茶仓

## 空间结构

- 拓扑连接：北接栈桥，见 SUMMARY.md

## 氛围与细节

- 物理要素：干茶气味
`,
    );
    assert.match(service.sceneDesigner.validateTurnStop(sceneSub) ?? '', /不得暴露内部文件名/);

    // 2e. Accept valid concise vocabulary / `、` / `→` scene proposal with concise `newSubject`
    writeFileAtomic(
      path.join(sceneStaging, 'PROPOSAL.md'),
      `---
name: 三号茶仓
spaceType: 仓房
parentSceneId: null
newSubject:
  name: 临津茶行公所
  kind: collective
  knownFacts: 码头茶商联合仓储管理行会
---

# 三号茶仓

## 空间结构

- 拓扑连接：北接码头主栈桥 → 前门验货檐廊 → 仓内十字通道
- 尺度格局：单层高顶砖木库房，架空防潮木地板
- 功能分区：入口过磅区、东西双排茶箱木架、南角核账桌

## 氛围与细节

- 采光通风：高墙木百叶气窗、门廊油灯、干燥通风
- 物理要素：干茶气味、杉木板味、算盘拨珠声
- 陈设状态：封条木箱、生石灰防潮麻袋、铜秤、挂墙仓牌
`,
    );
    assert.equal(service.sceneDesigner.validateTurnStop(sceneSub), undefined);
    const parsedScene = service.sceneDesigner.parseProposal(game.gameId, sceneRev);
    assert.doesNotThrow(() => assertConciseSceneProposal(parsedScene));
    const promotedScene = service.workspace.promoteSceneProposal(game.gameId, sceneRev, {
      chapterId: chapter.id,
      sceneId: 'scene-tea-warehouse',
      operationSeq: 0,
    });
    assert.equal(promotedScene.name, '三号茶仓');
    assert.equal(promotedScene.ownerName, '临津茶行公所');

    await service.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FlowDesignerAgent & flowWishSubmit compare emotional/logical arcs, enforce subject ownership & dynamic maxTurns, and replace active wish', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-flow-designer-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    const capturedFlowPrompts: string[] = [];
    let proposalCount = 0;

    const env = createMockHostEnvironment({
      workspaceDir: path.join(root, 'ws'),
      personaCapsDir: capsDir,
      subagentBehavior: async (spec) => {
        if (spec.agentPreset === 'tarven-flow') {
          proposalCount += 1;
          capturedFlowPrompts.push(spec.prompt.map((b: any) => b.text).join('\n'));
          if (proposalCount === 1) {
            writeFileAtomic(
              path.join(spec.cwd, 'PROPOSAL.md'),
              `# 剧情流向节点方案

## 剧情情绪比较

- 当前雨夜修表气氛静谧独处，玩家心愿希望转向故友重逢的温暖惊喜，需先借窗外动静引发期待再揭晓来客身份

## 剧情逻辑比较

- 晚间铺门已掩，需先由街巷巡夜人引路敲门，再让远道而来的钟表匠学姐进店避雨

## 节点序列

### [node-1] maxTurns: 2 | owners: 林渡, 巡夜更夫

窗外雨巷传来问路声，巡夜更夫领着一位避雨旅人叩响钟表铺木门

### [node-2] maxTurns: 4 | owners: 林渡, 苏晚

旅人卸下油纸伞露出旧铜怀表，揭晓其为当年同门学姐苏晚并与林渡叙旧
`,
            );
          } else {
            writeFileAtomic(
              path.join(spec.cwd, 'PROPOSAL.md'),
              `# 剧情流向节点方案

## 剧情情绪比较

- 由室内闲谈自然过渡至共同探查阁楼旧物的悬疑好奇感

## 剧情逻辑比较

- 借核对祖父遗留账册契机，两人一同登上阁楼开启旧木箱

## 节点序列

### [node-1] maxTurns: 3 | owners: 林渡, 苏晚

两人在柜台翻出半页残缺图纸，决定提灯上阁楼寻找配套的发条木匣
`,
            );
          }
        }
      },
    });

    const service = new TarvenService(env.ctx, env.config);
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-flow-host' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 雾钟巷\n\n老城钟表铺。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 林渡\n---\n\n年轻钟表匠。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n雨夜修表。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

    const storySession = env.registerMockAgent('sess-flow-play', { cwd: root });
    await service.bind({ dshSessionId: storySession.id, gameId: game.gameId, chapterId: chapter.id });

    // Seed 2 dialogue turns in the chapter session
    storySession.session.append('turn/start', { turn: 1 });
    storySession.session.append(
      'user/message',
      { content: [{ type: 'text', text: '我擦拭着铜怀表外壳，听着窗外的雨声。' }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    storySession.session.append(
      'assistant/message',
      {
        turn: 1,
        message: { id: 'm-1', role: 'assistant', content: [{ type: 'text', text: '煤油灯火轻轻摇晃，怀表齿轮发出清脆滴答声。' }] },
      },
      { surfaceOp: 'append' },
    );
    storySession.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    // 1. Validate turn-stop rejection on invalid PROPOSAL.md (missing owners or out-of-range maxTurns)
    const badRev = 'rev-flow-bad';
    const badStaging = service.flowDesigner.resolveCwd({ gameId: game.gameId, reviewId: badRev });
    const badSub = env.registerMockAgent('sub-flow-bad', {
      cwd: badStaging,
      origin: 'subagent',
      agentPreset: 'tarven-flow',
    });
    writeFileAtomic(
      path.join(badStaging, 'PROPOSAL.md'),
      `# 剧情流向节点方案\n\n## 剧情情绪比较\n\n- 平稳过渡\n\n## 剧情逻辑比较\n\n- 自然衔接\n\n## 节点序列\n\n### [node-1] maxTurns: 99 | owners: 林渡\n\n测试超限轮次\n`,
    );
    assert.match(service.flowDesigner.validateTurnStop(badSub) ?? '', /maxTurns/);

    // 2. Submit initial wish via RPC `flowWishSubmit`
    const wishRes1 = await service.flowWishSubmit({
      dshSessionId: storySession.id,
      wish: '希望失联多年的同门学姐苏晚在雨夜造访钟表铺',
    });
    assert.equal(wishRes1.status, 'active');
    assert.equal(wishRes1.wish, '希望失联多年的同门学姐苏晚在雨夜造访钟表铺');
    assert.equal(capturedFlowPrompts.length, 1);
    assert.match(capturedFlowPrompts[0]!, /我擦拭着铜怀表外壳/);
    assert.match(capturedFlowPrompts[0]!, /剧情情绪/);
    assert.match(capturedFlowPrompts[0]!, /剧情逻辑/);

    const flow1 = service.workspace.readChapterFlow(game.gameId, chapter.id);
    assert.ok(flow1);
    assert.equal(flow1.currentNodeIndex, 0);
    assert.equal(flow1.turnCounter, 0);
    assert.equal(flow1.nodes.length, 2);
    assert.equal(flow1.nodes[0]!.maxTurns, 2);
    assert.deepEqual(flow1.nodes[0]!.ownerNames, ['林渡', '巡夜更夫']);

    // 3. Submit a new wish in the same chapter -> replaces the old wish & resets to new node-1
    const wishRes2 = await service.flowWishSubmit({
      dshSessionId: storySession.id,
      wish: '希望和苏晚一起去阁楼寻找祖父留下的发条木匣',
    });
    assert.notEqual(wishRes2.wishId, wishRes1.wishId);
    const flow2 = service.workspace.readChapterFlow(game.gameId, chapter.id);
    assert.ok(flow2);
    assert.equal(flow2.wish, '希望和苏晚一起去阁楼寻找祖父留下的发条木匣');
    assert.equal(flow2.nodes.length, 1);
    assert.equal(flow2.nodes[0]!.maxTurns, 3);
    assert.equal(flow2.currentNodeIndex, 0);
    assert.equal(flow2.turnCounter, 0);

    await service.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('wish assistant schedules chapter-local batches, resumes discussion and commits only the confirmed draft', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-wish-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launches: string[] = [];
  const env = createMockHostEnvironment({
    workspaceDir: root, personaCapsDir: root,
    subagentBehavior: async spec => {
      assert.equal(spec.agentPreset, 'tarven-wish-assistant');
      assert.ok(spec.signal instanceof AbortSignal);
      launches.push(spec.childId);
    },
  });
  const service = new TarvenService(env.ctx, env.config);
  const ws = service.workspace;
  const { gameId } = ws.createGame({});
  const chapter = ws.createChapter(gameId, { kind: 'mainline' });
  const story = env.registerMockAgent('wish-story');
  ws.bindChapterSession(gameId, chapter.id, story.id);
  let turn = 0;
  function action(kind = 'user', reason = 'completed', rpcId?: string) {
    const s = story.session;
    s.append('turn/start', { turn: ++turn });
    s.append('user/message', { source: { kind, rpcId }, content: [{ type: 'text', text: '继续走' }] });
    s.append('assistant/message', { turn, message: { id: String(turn), content: [{ type: 'text', text: '她推开门。' }] } });
    s.append('turn/end', { turn, reason: { kind: reason } });
  }
  action('tarven-chapter-opening');
  action('user', 'completed', 'tarven-session-opening');
  action('user', 'error');
  for (let n = 0; n < 4; n++) action();
  const events = story.session.snapshotEvents();
  const lastInput = events.findLast((event: any) => event.type === 'user/message');
  story.session.append('user/message', { source: { kind: 'tarven-rewind', fromSeq: lastInput.seq } });
  assert.equal(completedActionSeqs(events).length, 3);
  action();
  assert.equal(completedActionSeqs(events).length, 4);
  await service.checkWishAssistant(story.id);
  assert.deepEqual(launches, []);
  action();
  await Promise.all([service.checkWishAssistant(story.id), service.checkWishAssistant(story.id)]);
  assert.equal(launches.length, 1);
  const child = env.registerMockAgent(launches[0]!, { origin: 'subagent', agentPreset: 'tarven-wish-assistant' });
  const tools = service.wishAssistant.extraTools();
  const publish = (ideas: string[]) => (tools.find(t => t.name === 'publish_wish_suggestions') as any)
    .execute({ suggestions: ideas }, { agent: child });
  const draft = (text: string) => (tools.find(t => t.name === 'save_wish_draft') as any).execute({ text }, { agent: child });
  const view = () => service.wishAssistant.view(gameId, chapter.id);
  await assert.rejects(publish(['甲', '乙', '丙', '丁']), /三个/);
  await publish(['我想知道她为何推门。']);
  assert.equal(view().unread, true);
  service.wishAssistant.endTurn(child.id);
  let refreshes = 0;
  (env.ctx as any).subagents.sendMessage = async () => { refreshes++; };
  for (let n = 0; n < 4; n++) action();
  await service.checkWishAssistant(story.id);
  assert.equal(refreshes, 0);
  action();
  await service.checkWishAssistant(story.id);
  assert.equal(refreshes, 1);
  await publish(['我想听她聊聊旧日的伙伴。']);
  service.wishAssistant.endTurn(child.id);
  assert.deepEqual(await service.wishAssistantOpen({ dshSessionId: story.id }), { childSessionId: child.id });
  assert.equal(view().unread, false);
  await draft('我想让她遇到旧友。');
  const first = view().draft!;
  await draft('我想让她给旧友写信。');
  const confirm = (version: string) => service.wishAssistantConfirm({
    dshSessionId: child.id, version, expectedActiveWishId: null,
  });
  await assert.rejects(confirm(first.version), /定稿已更新/);
  const current = view().draft!;
  service.flowDesigner.generateFlow = async () => { throw new Error('设计失败'); };
  await assert.rejects(confirm(current.version), /设计失败/);
  assert.deepEqual(view().draft, current);
  service.flowDesigner.generateFlow = async input => {
    input.beforePromote!();
    return ws.writeChapterFlow(gameId, chapter.id, {
      wishId: 'wish-test', wish: input.wish, status: 'active', createdAt: new Date().toISOString(),
      wishStartSeq: input.wishStartSeq!, lastDesignSeq: input.lastDesignSeq!, currentNodeIndex: 0,
      turnCounter: 0, designVersion: 1, emotionalComparison: '怀念', logicalComparison: '想要重逢',
      nodes: [{ id: 'node-1', ownerNames: ['她'], maxTurns: 3, summary: '她寄出信。' }],
    });
  };
  await confirm(current.version);
  assert.equal(view().draft, undefined);
  assert.equal(ws.readChapterFlow(gameId, chapter.id)?.wish, current.text);
  await assert.rejects(confirm(current.version), /定稿已更新/);
  for (let n = 0; n < 4; n++) action();
  ws.advanceChapterFlowNode(gameId, chapter.id);
  await service.checkWishAssistant(story.id);
  assert.equal(refreshes, 1);
  action();
  await service.checkWishAssistant(story.id);
  assert.equal(refreshes, 2);
  ws.updateChapter(gameId, chapter.id, ch => { ch.summarySessionId = 'archiving'; });
  await assert.rejects(publish(['我想让她读回信。']), /无法使用/);
  writeFileAtomic(path.join(ws.charactersDir(gameId), 'char-friend.md'), '# 旧友\n');
  writeFileAtomic(path.join(ws.scenesDir(gameId), 'scene-home.md'), '# 老宅\n');
  const other = ws.createChapter(gameId, {
    kind: 'episode', characterIds: ['char-friend'], locationId: 'scene-home',
  });
  const secondStory = env.registerMockAgent('other-story');
  ws.bindChapterSession(gameId, other.id, secondStory.id);
  await service.checkWishAssistant(secondStory.id);
  assert.equal(launches.length, 1);
  const { childSessionId } = await service.wishAssistantOpen({ dshSessionId: secondStory.id });
  assert.notEqual(childSessionId, child.id);
  assert.equal(launches.length, 2);
  const nextEnv = createMockHostEnvironment({ workspaceDir: root, personaCapsDir: root });
  const restarted = new TarvenService(nextEnv.ctx, nextEnv.config);
  assert.equal(restarted.resolveSession(child.id).isWishAssistant, true);
  assert.deepEqual(restarted.wishAssistant.view(gameId, chapter.id), view());
});
