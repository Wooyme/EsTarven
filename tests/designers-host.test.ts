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
import { PRESET_ROLE_BY_ID, TarvenService } from '../src/agents/registry.ts';
import { writeFileAtomic } from '../src/agents/workspace.ts';
import type { DecisionBatchRequest, DecisionDriver, DecisionVerdict } from '../src/decision/index.ts';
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
  const persistedMeta = new Map<string, { cwd?: string; origin?: string; agentPreset?: string; parentSession?: string }>();
  const createdStandaloneAgents: any[] = [];
  const resumedAgentCalls: any[] = [];
  const subagentStartCalls: any[] = [];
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

  function attachDriverCallbacks(
    agent: any,
    childId: string,
    meta: { cwd?: string; origin?: string; agentPreset?: string; parentSession?: string },
    signal?: AbortSignal,
  ) {
    let pending: Promise<void> = Promise.resolve();
    agent.followup = (msg: any) => {
      agent.sent.push({ message: msg, wakeup: true });
      agent.session.append('user/message', msg);
      if (options.subagentBehavior) {
        pending = pending.then(() =>
          options.subagentBehavior!({
            childId,
            cwd: meta.cwd,
            agentPreset: meta.agentPreset,
            meta,
            prompt: msg?.content ?? [],
            agent,
            signal,
          }),
        );
      }
    };
    agent.send = (msg: any, _target?: string, wakeup?: boolean) => {
      agent.sent.push({ message: msg, wakeup: Boolean(wakeup) });
      agent.session.append('user/message', msg);
      if (wakeup && options.subagentBehavior) {
        pending = pending.then(() =>
          options.subagentBehavior!({
            childId,
            cwd: meta.cwd,
            agentPreset: meta.agentPreset,
            meta,
            prompt: msg?.content ?? [],
            agent,
            signal,
          }),
        );
      }
    };
    agent.whenIdle = async () => {
      await pending;
    };
  }

  rawCtx.agents = {
    get: (id: string) => liveAgents.get(id),
    async create(spec: any) {
      const childId = spec.sessionId ?? `standalone-${Math.random().toString(36).slice(2, 10)}`;
      const meta = {
        cwd: spec.meta?.cwd,
        origin: spec.meta?.origin,
        agentPreset: spec.meta?.agentPreset,
        ...(spec.meta?.parentSession ? { parentSession: spec.meta.parentSession } : {}),
      };
      const agent = registerMockAgent(childId, meta);
      persistedMeta.set(childId, meta);
      if (typeof spec.setup === 'function') {
        await spec.setup(agent.ctx);
      }
      attachDriverCallbacks(agent, childId, meta, spec.signal);
      createdStandaloneAgents.push({ childId, spec, agent });
      return {
        agent,
        dispose: async () => {
          liveAgents.delete(childId);
        },
      };
    },
    async resume(spec: any) {
      resumedAgentCalls.push(spec);
      let existing = liveAgents.get(spec.resumeSessionId);
      const savedMeta = persistedMeta.get(spec.resumeSessionId);
      if (!existing && !savedMeta) {
        throw new Error(`Session ${spec.resumeSessionId} not found`);
      }
      if (!existing && savedMeta) {
        existing = registerMockAgent(spec.resumeSessionId, savedMeta);
      }
      if (typeof spec.setup === 'function') {
        await spec.setup(existing.ctx);
      }
      attachDriverCallbacks(existing, spec.resumeSessionId, savedMeta ?? existing.session.header, spec.signal);
      return {
        agent: existing,
        dispose: async () => {
          liveAgents.delete(existing.id);
        },
      };
    },
  };

  rawCtx.subagents = {
    interruptCalls: [] as string[],
    interrupt(sessionId: string) {
      this.interruptCalls.push(sessionId);
    },
    async sendMessage() {
      throw new Error('Tarven must NEVER call ctx.subagents.sendMessage (avoids DSH restoreTarget -> delivery: parent)');
    },
    async startActivation(spec: any) {
      subagentStartCalls.push(spec);
      const childId = spec.childId ?? `sub-${Math.random().toString(36).slice(2, 10)}`;
      const meta = {
        cwd: spec.cwd,
        origin: 'subagent' as const,
        agentPreset: spec.agentPreset,
        parentSession: spec.parent?.id,
      };
      const agent = registerMockAgent(childId, meta);
      persistedMeta.set(childId, meta);
      spec.parent?.session?.append?.('subagent/catalog', {
        version: 3,
        childId,
        mode: 'continuable',
        label: spec.label,
        name: spec.name,
      });
      const role = spec.agentPreset ? PRESET_ROLE_BY_ID[spec.agentPreset] : undefined;
      if (role && rawCtx.tarven?.getAgentByRole) {
        const tarvenAgent = rawCtx.tarven.getAgentByRole(role);
        await tarvenAgent.installPreset(agent.ctx);
      }
      const runPromise = (async () => {
        if (options.subagentBehavior) {
          await options.subagentBehavior({ ...spec, childId, agent });
        }
        return { stopReason: 'completed', output: [], structured: spec.mockStructured };
      })();
      return {
        childId,
        name: spec.name ?? childId,
        result: runPromise,
        dispose: async () => {
          liveAgents.delete(childId);
        },
      };
    },
  };

  function registerMockAgent(id: string, meta: { cwd?: string; origin?: string; agentPreset?: string } = {}) {
    const appendedEvents: any[] = [];
    const restrictions: any[] = [];
    const guards: any[] = [];
    const sections = new Map<string, () => string>();
    const contexts = new Map<string, () => string>();
    const agentTools = new Map<string, any>();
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
      sent: [] as { message: any; wakeup: boolean }[],
      steer(msg: any) {
        this.steered.push(msg);
      },
      send(msg: any, _target?: string, wakeup?: boolean) {
        this.sent.push({ message: msg, wakeup: Boolean(wakeup) });
        session.append('user/message', msg);
      },
      followup(msg: any) {
        this.sent.push({ message: msg, wakeup: true });
        session.append('user/message', msg);
      },
      async whenIdle() {},
      async interrupt() {},
      cancel() {},
      model: {
        current: () => selectedModel ?? { provider: 'deepseek-official', model: 'session-current' },
        select(sel: { provider: string; model: string }) {
          selectedModel = sel;
        },
      },
      ctx: {
        on: rawCtx.on,
        async plugin() {},
        tools: {
          register(def: any) {
            agentTools.set(def.name, def);
            return () => agentTools.delete(def.name);
          },
          definitions() {
            return [
              { name: 'bash' },
              { name: 'read' },
              { name: 'write' },
              { name: 'edit' },
              { name: 'apply_patch' },
              { name: 'web_search' },
              ...[...globalTools.values()].map((x) => x.def),
              ...[...agentTools.values()],
            ];
          },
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
      registeredTools: agentTools,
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
    storyPreset: { get: () => 'SFW·AI助手' as const },
  };

  return {
    ctx,
    emitter,
    config,
    globalTools,
    liveAgents,
    createdStandaloneAgents,
    resumedAgentCalls,
    subagentStartCalls,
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
      ageRange: '30岁上下',
      personality: '耐心、温和',
      appearance: '清瘦、细框眼镜',
      usualAttire: '浅灰棉布衬衫、袖口整洁',
      dailyIdentity: '老街修表匠',
      content: '',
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
          gender: '女',
          ageRange: '28岁上下',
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
ageRange: 28岁上下
explorationKeywords: ["温和"]
rationale: 测试提案
---

# 角色版本${generatedVersion}

## 性格

- 说话爽利、记性极好

## 外貌

- 眉眼清亮、短发利落

## 常穿的打扮

- 素色棉麻围裙、浅灰布衫

## 日常的身份

- 茶铺掌柜（第 ${generatedVersion} 版）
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
      gender: '女',
      ageRange: '28岁上下',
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
    // CharacterDesigner (2 runs) + SceneDesigner (1 run) all register via startActivation with delivery: 'caller' for DSH WebUI visibility
    assert.equal(env.subagentStartCalls.length, 3);
    assert.ok(env.subagentStartCalls.every((c) => c.delivery === 'caller' && c.parent === storyAgent));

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
ageRange: 26岁上下
explorationKeywords: ["沉稳"]
rationale: 生成态校验
---

# 角色候选${generatedVersion}

## 性格

- 言简意赅、做事稳妥

## 外貌

- 眉目沉静、中等身材

## 常穿的打扮

- 深蓝呢绒短外套、帆布挎包

## 日常的身份

- 港务局文书（第 ${generatedVersion} 版）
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
      gender: '女',
      ageRange: '26岁上下',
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

    // Every agent ModelRole (all roles except direct-LLM `decision`) maps to a distinct polymorphic TarvenAgent instance
    const agentRoles = (Object.keys(MODEL_ROLES) as ModelRole[]).filter((r) => r !== 'decision');
    assert.equal(agentRoles.includes('direction'), true);
    assert.equal('wishAssistant' in MODEL_ROLES, false);
    for (const role of agentRoles) {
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
ageRange: 25岁上下
explorationKeywords: ["手艺人"]
rationale: 修钟学徒短词条
---

# 程墨

## 性格

- 沉静、专注、守时重诺

## 外貌

- 青年、清瘦、鼻梁浅痕

## 常穿的打扮

- 深灰亚麻工作衫、鹿皮工具袋

## 日常的身份

- 钟表铺修表师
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
    assert.match(charSysPrompt, /去文风、词汇优先/);
    assert.match(charSysPrompt, /客观短词条/);
    assert.match(charSysPrompt, /禁比喻抒情/);
    assert.match(sceneSysPrompt, /能用词汇就用词汇/);
    assert.match(sceneSysPrompt, /其次是短句/);
    assert.match(sceneSysPrompt, /严禁使用长句描述/);

    // 2. Trigger initial proposal runs and inspect initial task prompts
    await service.characterDesigner.generateProposal({
      reviewId: 'r-iso-char',
      gameId: game.gameId,
      chapterId: chapter.id,
      parentSessionId: parentSession.id,
      gender: '男',
      ageRange: '25岁上下',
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
ageRange: 30岁上下
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 性格

- 干练、守信

## 外貌

- 高挑利落、右手虎口老茧

## 常穿的打扮

- 靛蓝短袄、牛皮护腕、铜哨

## 日常的身份

她自幼跟随老船工在烟波浩渺的江面上漂泊往来并独自撑起了整座临津北岸货栈的繁杂账目与船期调度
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
ageRange: 30岁上下
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 性格

她说话向来简短有力，眼神里透着几分审视，遇事从不拖泥带水，对账目更是分毫不让

## 外貌

- 高挑利落

## 常穿的打扮

- 靛蓝短袄、牛皮护腕

## 日常的身份

- 北岸货栈管事
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /多逗号连绵复句/);

    // 1c. Reject multi-sentence paragraph (>= 3 sentence stops in one entry)
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
ageRange: 30岁上下
explorationKeywords: ["果决"]
rationale: 货运管事
---

# 梁秋水

## 性格

- 干练、果决

## 外貌

- 高挑利落

## 常穿的打扮

- 靛蓝短袄、牛皮护腕

## 日常的身份

- 北岸货栈管事。早年随船跑江。如今专管大宗茶叶入库。
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /多句连贯段落描写/);

    // 1d. Reject internal filename or machine ID leak in body
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
ageRange: 30岁上下
explorationKeywords: []
rationale: 货运管事
---

# 梁秋水

## 性格

- 干练

## 外貌

- 高挑利落

## 常穿的打扮

- 靛蓝短袄

## 日常的身份

- 货栈管事，隶属 subj-guild，参见 PROFILE.md
`,
    );
    assert.match(service.characterDesigner.validateTurnStop(charSub) ?? '', /不得包含内部文件名|不得暴露内部机器编号/);

    // 1e. Accept valid vocabulary-first 4-field proposal and promote cleanly
    writeFileAtomic(
      path.join(charStaging, 'PROPOSAL.md'),
      `---
name: 梁秋水
gender: 女
ageRange: 30岁上下
explorationKeywords: ["冷面心热"]
rationale: 水运管事特征词
---

# 梁秋水

## 性格

- 干练、守信、外冷内热
- 报数简短清晰；照顾学徒

## 外貌

- 高挑利落、眉眼端正、右手虎口老茧

## 常穿的打扮

- 靛蓝布短袄、牛皮护腕、黄铜船哨、腰挂木牌

## 日常的身份

- 北岸货栈管事 / 船期与仓单核验
`,
    );
    assert.equal(service.characterDesigner.validateTurnStop(charSub), undefined);
    const parsedChar = service.characterDesigner.parseProposal(game.gameId, charRev);
    assert.doesNotThrow(() => assertConciseCharacterProposal(parsedChar));
    assert.equal(parsedChar.ageRange, '30岁上下');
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
    assert.equal(env.subagentStartCalls.length, 2, 'FlowDesigner must register via startActivation(delivery: caller) for DSH UI visibility');
    assert.ok(
      env.subagentStartCalls.every(
        (c) => c.agentPreset === 'tarven-flow' && c.delivery === 'caller' && c.parent === storySession,
      ),
    );

    await service.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('3-tier Direction -> Flow -> Story integration with Decision gating, quiet delta buffering, archive ARC_LEDGER, and zero SubAgent context pollution', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-3tier-host-test-'));
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  fs.writeFileSync(path.join(capsDir, 'sample.md'), '茶馆账房，算盘轻快。\n', 'utf-8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const directionWakePrompts: string[] = [];
  const flowPrompts: string[] = [];
  let directionCalls = 0;

  const env = createMockHostEnvironment({
    workspaceDir: path.join(root, 'ws'),
    personaCapsDir: capsDir,
    subagentBehavior: async (spec) => {
      const promptText = (spec.prompt ?? []).map((b: any) => b.text ?? '').join('\n');
      if (spec.agentPreset === 'tarven-direction-designer') {
        directionCalls += 1;
        directionWakePrompts.push(promptText);
        const setDirTool = spec.agent.registeredTools.get('set_chapter_direction');
        const setCueTool = spec.agent.registeredTools.get('set_stage_cue');
        const keepDirTool = spec.agent.registeredTools.get('keep_direction');
        assert.ok(setDirTool, 'DirectionDesignerAgent must register set_chapter_direction');
        assert.ok(setCueTool, 'DirectionDesignerAgent must register set_stage_cue');
        assert.ok(keepDirTool, 'DirectionDesignerAgent must register keep_direction');
        if (directionCalls === 1) {
          // Chapter init wake -> sets initial lead + replans flow + sets stage cue
          await setDirTool.execute(
            {
              chapterLead: '沈雾',
              leadAction: 'set',
              relationshipArc: '与书店掌柜沈雾从旧书借阅试探走向默契互助',
              curiosityHook: '夹在残本里的港务密电页脚指向今晚的渡船',
              selfActualization: '主角独立还原残本编码并在夜渡前抢占先机',
              freshnessNote: '首章采用旧书残页解谜切入',
              directionBrief: '围绕沈雾与旧书密电推进初遇与合作，严禁原地寒暄',
              replanFlow: true,
            },
            { agent: spec.agent },
          );
          await setCueTool.execute(
            {
              cue: '先让沈雾在柜台后抬眼点破残本页码缺失',
              ttlTurns: 2,
            },
            { agent: spec.agent },
          );
        } else if (directionCalls === 2) {
          // Lead shift wake -> switches lead to 苏晚 + replans flow
          await setDirTool.execute(
            {
              chapterLead: '苏晚',
              leadAction: 'switch',
              relationshipArc: '顺应玩家转向，与码头调度员苏晚展开针锋相对的合作',
              curiosityHook: '苏晚手中握有同批货船的真正舱单',
              selfActualization: '主角以细致观察赢得苏晚认可并掌握夜航情报',
              freshnessNote: '由书店查证转向码头实务谈判',
              directionBrief: '主角已转向苏晚，围绕舱单核验推进本章后段',
              replanFlow: true,
            },
            { agent: spec.agent },
          );
        } else {
          // Flow completed wake -> keep current direction without forcing another replan
          await keepDirTool.execute(
            {
              reason: '当前节点已完成，保持收束节奏等待归档',
            },
            { agent: spec.agent },
          );
        }
      } else if (spec.agentPreset === 'tarven-flow') {
        flowPrompts.push(promptText);
        writeFileAtomic(
          path.join(spec.cwd, 'PROPOSAL.md'),
          `# 剧情流向节点方案

## 剧情情绪比较

- 顺应本章走向，保持克制而紧凑的悬念推进

## 剧情逻辑比较

- 先抛出关键物件细节，再引出正面对谈

## 节点序列

### [node-1] maxTurns: 3 | owners: 顾行, ${directionCalls === 1 ? '沈雾' : '苏晚'}

${directionCalls === 1 ? 'FLOW_NODE_INIT_1：沈雾在柜台点出旧书缺页与渡船时刻的对应关系' : 'FLOW_NODE_SHIFT_1：苏晚展开货船舱单，提出以情报互换为条件'}
`,
        );
      }
    },
  });

  const service = new TarvenService(env.ctx, env.config);
  service.installHostHooks();

  // Inject deterministic mock DecisionDriver so tests don't make network calls
  let paddingScore = 0;
  let triggerLeadShift = false;
  let triggerNodeReached = false;
  const mockDriver: DecisionDriver = {
    name: 'mock-decision-driver',
    isAvailable: () => true,
    async evaluateBatch(request: DecisionBatchRequest) {
      const verdicts: Record<string, DecisionVerdict> = {};
      for (const [id, question] of Object.entries(request.questions)) {
        if (id === 'lead_shift' && question.type === 'choice') {
          if (triggerLeadShift && Object.hasOwn(question.criteria, 'char-suwan')) {
            verdicts[id] = {
              type: 'choice',
              choice: 'char-suwan',
              probabilities: { 'char-suwan': 0.92, stay_current: 0.05, none: 0.03 },
              probability: 0.92,
              confidence: 0.92,
            };
          } else {
            verdicts[id] = {
              type: 'choice',
              choice: 'stay_current',
              probabilities: { stay_current: 0.92, none: 0.08 },
              probability: 0.92,
              confidence: 0.92,
            };
          }
        } else if (id === 'padding_check' && question.type === 'score') {
          const probs = [0.01, 0.01, 0.01, 0.01];
          probs[paddingScore] = 0.95;
          verdicts[id] = {
            type: 'score',
            score: paddingScore,
            probabilities: probs,
            confidence: 0.95,
          };
        } else if (id === 'flow_node_reached' && question.type === 'noul') {
          const prob = triggerNodeReached ? 0.91 : 0.08;
          verdicts[id] = {
            type: 'noul',
            noul: prob,
            value: prob >= 0.5,
            confidence: 0.9,
          };
        } else if (question.type === 'noul') {
          verdicts[id] = { type: 'noul', noul: 0.05, value: false, confidence: 0.95 };
        }
      }
      return {
        driver: 'mock-decision-driver',
        model: 'mock-decision-1',
        verdicts,
        latencyMs: 1,
      };
    },
  };
  (service.decisionEngine as any).drivers = [mockDriver];

  // Setup game, protagonist, 2 characters (`沈雾`, `苏晚`), and chapter 1
  const { game } = await service.gamesCoCreateStart({ gameId: 'g-3tier' });
  writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 盐港夜渡\n\n老码头与旧书店。\n');
  writeFileAtomic(
    path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
    '---\nrevision: 1\nname: 顾行\n---\n\n调查员。\n',
  );
  writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n雨夜推开旧书店木门。\n');
  const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

  service.workspace.writeCharacterProposal(game.gameId, 'seed-c1', {
    name: '沈雾',
    gender: '女',
    ageRange: '26岁上下',
    personality: '克制、敏锐',
    appearance: '黑框眼镜、瘦削',
    usualAttire: '深褐针织开衫',
    dailyIdentity: '旧书店掌柜',
    content: '',
    explorationKeywords: ['克制'],
    rationale: '测试角色1',
  });
  service.workspace.promoteCharacterProposal(game.gameId, 'seed-c1', { charId: 'char-shenwu' });

  service.workspace.writeCharacterProposal(game.gameId, 'seed-c2', {
    name: '苏晚',
    gender: '女',
    ageRange: '28岁上下',
    personality: '干练、警觉',
    appearance: '利落短发',
    usualAttire: '藏青防风外套',
    dailyIdentity: '码头夜航调度员',
    content: '',
    explorationKeywords: ['干练'],
    rationale: '测试角色2',
  });
  service.workspace.promoteCharacterProposal(game.gameId, 'seed-c2', { charId: 'char-suwan' });

  const storySession = env.registerMockAgent('sess-3tier-story', { cwd: root });
  env.emitter.emit('agent/created', { agent: storySession });
  await service.bind({ dshSessionId: storySession.id, gameId: game.gameId, chapterId: chapter.id });

  const appendTurn = (turn: number, userText: string, assistantText: string) => {
    storySession.session.append('turn/start', { turn });
    storySession.session.append('user/message', {
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user' },
    });
    storySession.session.append('assistant/message', {
      turn,
      message: { id: `m-3t-${turn}`, role: 'assistant', content: [{ type: 'text', text: assistantText }] },
    });
    storySession.session.append('turn/end', { turn, reason: { kind: 'completed' } });
  };

  // 1. Turn 1 `onAgentOutput` -> no CHAPTER_DIRECTION yet -> wakes DirectionDesigner (`chapter_init`) -> replans Flow!
  appendTurn(1, '我把雨伞立在门边，走向书店柜台。', '沈雾抬头看了一眼你手里的旧抄本。');
  await service.onAgentOutput({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
    playerInput: '我把雨伞立在门边，走向书店柜台。',
    assistantText: '沈雾抬头看了一眼你手里的旧抄本。',
    latestSeq: storySession.session.snapshotEvents().at(-1)?.seq ?? 0,
    advancedFlowInTurn: false,
  });

  assert.equal(directionCalls, 1);
  assert.equal(flowPrompts.length, 1);
  // Wake 1 DirectionDesigner + Tier-2 FlowDesigner both register in Story's subagent/catalog with delivery: 'caller'
  assert.equal(env.subagentStartCalls.length, 2);
  assert.equal(env.subagentStartCalls[0].agentPreset, 'tarven-direction-designer');
  assert.equal(env.subagentStartCalls[0].delivery, 'caller');
  assert.equal(env.subagentStartCalls[0].parent, storySession);
  assert.equal(env.subagentStartCalls[1].agentPreset, 'tarven-flow');
  assert.equal(env.subagentStartCalls[1].delivery, 'caller');
  assert.equal(env.subagentStartCalls[1].parent, storySession);

  const dir1 = service.workspace.readChapterDirection(game.gameId, chapter.id);
  assert.ok(dir1);
  assert.equal(dir1.chapterLead, '沈雾');
  const chState1 = service.workspace.readDirectionChannelState(game.gameId, chapter.id);
  assert.equal(chState1.activeCue?.cue, '先让沈雾在柜台后抬眼点破残本页码缺失');
  const flow1 = service.workspace.readChapterFlow(game.gameId, chapter.id);
  assert.ok(flow1);
  assert.match(flow1.nodes[0]!.summary, /FLOW_NODE_INIT_1/);

  // StoryAgent's `@D0` pull block surfaces the new direction + stage cue + active flow node
  const d0AfterInit = service.storyAgent.buildRuntimeContext({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
  });
  assert.match(d0AfterInit, /沈雾/);
  assert.match(d0AfterInit, /FLOW_NODE_INIT_1/);
  assert.match(d0AfterInit, /先让沈雾在柜台后抬眼点破残本页码缺失/);

  // 2. Turn 2 quiet turn + padding_check = 2 -> does NOT wake DirectionDesigner (buffers 0-token delta), sets ephemeral micro-anchor!
  paddingScore = 2;
  appendTurn(2, '我把抄本放在桌面上。', '雨点敲打窗玻璃，店里灯影微微晃动。');
  await service.onAgentOutput({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
    playerInput: '我把抄本放在桌面上。',
    assistantText: '雨点敲打窗玻璃，店里灯影微微晃动。',
    latestSeq: storySession.session.snapshotEvents().at(-1)?.seq ?? 0,
    advancedFlowInTurn: false,
  });

  assert.equal(directionCalls, 1, 'Quiet turn must buffer delta without waking DirectionDesigner LLM');
  const microAnchor = service.peekStoryMicroAnchor(game.gameId, chapter.id);
  assert.ok(microAnchor);
  assert.match(microAnchor!, /推进节奏|实质/);
  const d0WithAnchor = service.storyAgent.buildRuntimeContext({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
  });
  assert.match(d0WithAnchor, /\[本轮纠偏\]/);
  service.clearStoryMicroAnchor(game.gameId, chapter.id);
  assert.equal(service.peekStoryMicroAnchor(game.gameId, chapter.id), undefined);

  // 3. Player shifts focus to 苏晚 (`onPlayerInput` + `lead_shift` verdict) -> wakes DirectionDesigner & switches lead + replans Flow!
  paddingScore = 0;
  triggerLeadShift = true;
  await service.onPlayerInput({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
    playerInput: '我合上抄本，直接转身去码头调度室找苏晚核对今晚的货船舱单。',
  });

  assert.equal(directionCalls, 2);
  assert.equal(flowPrompts.length, 2);
  const dir2 = service.workspace.readChapterDirection(game.gameId, chapter.id);
  assert.equal(dir2?.chapterLead, '苏晚');
  const flow2 = service.workspace.readChapterFlow(game.gameId, chapter.id);
  assert.match(flow2?.nodes[0]?.summary ?? '', /FLOW_NODE_SHIFT_1/);

  // 4. `onAgentOutput` with `flow_node_reached` -> Decision Layer automatically advances flow node to completed
  triggerLeadShift = false;
  triggerNodeReached = true;
  appendTurn(3, '我推开调度室门把残本编号报给苏晚。', '苏晚摊开舱单，提出以旧书线索换取夜航船号。');
  await service.onAgentOutput({
    gameId: game.gameId,
    chapterId: chapter.id,
    sessionId: storySession.id,
    playerInput: '我推开调度室门把残本编号报给苏晚。',
    assistantText: '苏晚摊开舱单，提出以旧书线索换取夜航船号。',
    latestSeq: storySession.session.snapshotEvents().at(-1)?.seq ?? 0,
    advancedFlowInTurn: false,
  });
  assert.equal(service.workspace.readChapterFlow(game.gameId, chapter.id)?.status, 'completed');
  assert.equal(directionCalls, 3, 'Completing the final flow node must wake DirectionDesigner with flow_completed');

  // 5. Chapter archived -> appends chapter direction summary into ARC_LEDGER.md & disposes resident Direction session
  await service.onChapterArchived(game.gameId, chapter.id, '顾行与苏晚达成夜航情报交换约定。');
  const ledger = service.workspace.readArcLedger(game.gameId);
  assert.equal(ledger.length, 1);
  assert.match(ledger[0]!, /苏晚/);
  // DirectionDesigner used startActivation ONCE (Wake 1) and resumed via ctx.agents.resume on Wake 2+ (ZERO sendMessage, ZERO duplicate catalog rows!)
  const directionActivations = env.subagentStartCalls.filter((c) => c.agentPreset === 'tarven-direction-designer');
  const flowActivations = env.subagentStartCalls.filter((c) => c.agentPreset === 'tarven-flow');
  assert.equal(directionActivations.length, 1);
  assert.equal(flowActivations.length, 2);
  assert.ok(env.subagentStartCalls.every((c) => c.delivery === 'caller' && c.parent === storySession));
  assert.equal(env.resumedAgentCalls.length, 1);
  assert.equal(env.resumedAgentCalls[0].resumeSessionId, directionActivations[0].childId);
  assert.equal(storySession.sent.length, 0);
  assert.equal(storySession.steered.length, 0);

  await service.dispose();
});

test('Fresh game automatically feeds default anti-AI-slop writing preference into StoryAgent and DecisionEngine style_check', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-default-writing-test-'));
  const env = createMockHostEnvironment({
    workspaceDir: path.join(root, 'ws'),
    personaCapsDir: path.join(root, 'caps'),
  });
  const service = new TarvenService(env.ctx, env.config);

  try {
    service.installHostHooks();
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-default-writing' });
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'WORLD.md'), '# 青石渡口\n\n江南水乡旧渡口。\n');
    writeFileAtomic(
      path.join(service.workspace.worldDir(game.gameId), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 周宁\n---\n\n渡口茶摊伙计。\n',
    );
    writeFileAtomic(path.join(service.workspace.worldDir(game.gameId), 'OPENING.md'), '# 开篇情境\n\n清晨支起茶摊棚子。\n');
    const { chapter } = await service.gamesConfirmCoCreation({ gameId: game.gameId });

    // 1. StoryAgent automatically picks up the default anti-AI-slop writing preference
    const storyContext = service.storyAgent.buildRuntimeContext({
      gameId: game.gameId,
      chapterId: chapter.id,
    });
    assert.match(storyContext, /行文与笔触倾向/);
    assert.match(storyContext, /不是……而是……/);
    assert.match(storyContext, /段尾总结升华/);

    // 2. DecisionEngine (`style_check`) receives `writingPrefs` automatically on `onAgentOutput`
    let capturedStyleState: Record<string, unknown> | undefined;
    const mockStyleDriver: DecisionDriver = {
      name: 'mock-style-driver',
      isAvailable: () => true,
      async evaluateBatch(request: DecisionBatchRequest) {
        if ('style_check' in request.questions) {
          capturedStyleState = request.state;
        }
        const verdicts: Record<string, DecisionVerdict> = {};
        for (const [id, question] of Object.entries(request.questions)) {
          if (id === 'style_check' && question.type === 'noul') {
            verdicts[id] = { type: 'noul', noul: 0.91, value: true, confidence: 0.85 };
          } else if (question.type === 'score') {
            verdicts[id] = { type: 'score', score: 0, probabilities: [0.95, 0.02, 0.02, 0.01], confidence: 0.9 };
          } else if (question.type === 'noul') {
            verdicts[id] = { type: 'noul', noul: 0.05, value: false, confidence: 0.9 };
          }
        }
        return { driver: 'mock-style-driver', model: 'mock-style-1', verdicts, latencyMs: 1 };
      },
    };
    (service.decisionEngine as any).drivers = [mockStyleDriver];

    const storySession = env.registerMockAgent('sess-default-writing', { cwd: root });
    env.emitter.emit('agent/created', { agent: storySession });
    await service.bind({ dshSessionId: storySession.id, gameId: game.gameId, chapterId: chapter.id });

    await service.onAgentOutput({
      gameId: game.gameId,
      chapterId: chapter.id,
      sessionId: storySession.id,
      playerInput: '我拎起茶壶给客人添水。',
      assistantText: '他眼里闪过一丝复杂，空气仿佛凝固了——这不仅是一杯茶，更是命运的序章。',
      latestSeq: 2,
      advancedFlowInTurn: false,
    });

    assert.ok(capturedStyleState, 'style_check should run automatically with default writingPrefs');
    assert.match(String(capturedStyleState?.writingPrefs ?? ''), /句式自然平实/);
    assert.match(String(capturedStyleState?.writingPrefs ?? ''), /模板化情绪贴标签/);
    assert.match(service.peekStoryMicroAnchor(game.gameId, chapter.id) ?? '', /文笔偏好/);
  } finally {
    await service.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
