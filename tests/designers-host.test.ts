import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as PresetPlugin from '../src/agents/preset.ts';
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
