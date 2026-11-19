import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  BUILTIN_WORKSPACE_TOOL_NAMES,
  type ConsultationReviewGatePort,
  type ObserverCoordinatorPort,
  type SessionBinding,
  type TarvenHostRuntime,
} from '../src/agents/base.ts';
import {
  ArchiveAgent,
  CoCreationAgent,
  StoryAgent,
  effectiveAssistantMessageIds,
  effectiveDialogueEvents,
  extractChapterTranscript,
  isBlockedSubagentMessage,
} from '../src/agents/story/index.ts';
import { FlowDesignerAgent } from '../src/agents/designers/index.ts';
import { FlowObserverAgent, validateFlowObserverDirectory } from '../src/agents/observers/index.ts';
import {
  GameWorkspace,
  MIN_EVENT_LOG_CHARS,
  countNonWhitespaceChars,
  measureEventSourceAndCap,
  writeFileAtomic,
  type ObservationEnvelope,
} from '../src/agents/workspace.ts';
import { SUBJECT_KINDS, type ConsultationReviewRow } from '../src/ui/remote.ts';

interface MockAgentRecord {
  id: string;
  status: 'idle' | 'running';
  cwd?: string;
  deniedTools: string[];
  guards: ((exec: any) => string | undefined)[];
  preStepListeners: ((payload: any, next: () => Promise<any>) => Promise<any>)[];
  turnStoppingListeners: ((payload: any) => Promise<void> | void)[];
  steeredMessages: any[];
  sentMessages: { message: any; target: string; wakeup: boolean }[];
  events: any[];
  surfaceNodes: number[];
  session: any;
  ctx: any;
  model: { current: () => { provider: string; model: string } };
  runMaintenance: <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  steer: (msg: any) => void;
  send: (msg: any, target: string, wakeup: boolean) => void;
  followup: (msg: any) => void;
  whenIdle: () => Promise<void>;
  interrupt: () => Promise<void>;
  cancel: () => void;
}

function createMockHarness(rootDir: string) {
  const workspace = new GameWorkspace(rootDir);
  const globalTools = new Map<string, ToolDefinition>();
  for (const name of [...BUILTIN_WORKSPACE_TOOL_NAMES, 'glob', 'grep', 'web_search', 'todo_write']) {
    globalTools.set(name, {
      name,
      description: `builtin ${name}`,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a: unknown, v: string) => [{ type: 'text', text: v }] },
      execute: async () => 'ok',
    } as ToolDefinition);
  }

  const agentsMap = new Map<string, MockAgentRecord>();
  const sessionEventListeners: ((session: any, event: any) => void)[] = [];
  const interruptedSubagents: string[] = [];
  const subagentStarts: any[] = [];
  const processedFeedbacks: ObservationEnvelope[] = [];
  const characterReviewCalls: any[] = [];
  const sceneReviewCalls: any[] = [];

  function makeAgent(sessionId: string, initialCwd?: string): MockAgentRecord {
    const record: MockAgentRecord = {
      id: sessionId,
      status: 'idle',
      cwd: initialCwd,
      deniedTools: [],
      guards: [],
      preStepListeners: [],
      turnStoppingListeners: [],
      steeredMessages: [],
      sentMessages: [],
      events: [],
      surfaceNodes: [],
      model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      session: null as any,
      ctx: null as any,
      async runMaintenance<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
        return fn(new AbortController().signal);
      },
      steer(msg: any) {
        record.steeredMessages.push(msg);
      },
      send(message: any, target: string, wakeup: boolean) {
        record.sentMessages.push({ message, target, wakeup });
        record.session.append('user/message', message, { surfaceOp: 'append' });
      },
      followup(message: any) {
        record.sentMessages.push({ message, target: 'next-turn', wakeup: true });
        record.session.append('user/message', message, { surfaceOp: 'append' });
      },
      async whenIdle() {},
      async interrupt() {
        record.status = 'idle';
      },
      cancel() {
        record.status = 'idle';
      },
    };

    record.session = {
      id: sessionId,
      header: { cwd: initialCwd },
      surface: {
        get nodes() {
          return record.surfaceNodes;
        },
      },
      snapshotEvents: () => [...record.events],
      append(type: string, data: any, meta: any = {}) {
        const seq = record.events.length;
        const evt = {
          seq,
          type,
          data,
          surfaceOp: meta.surfaceOp,
          sourceEventSeqs: meta.sourceEventSeqs,
        };
        record.events.push(evt);
        if (meta.surfaceOp === 'append') {
          record.surfaceNodes.push(seq);
        } else if (meta.surfaceOp?.op === 'replace') {
          const sIdx = record.surfaceNodes.indexOf(meta.surfaceOp.startSeq);
          const eIdx = record.surfaceNodes.indexOf(meta.surfaceOp.endSeq);
          if (sIdx >= 0 && eIdx >= sIdx) {
            record.surfaceNodes.splice(sIdx, eIdx - sIdx + 1, seq);
          }
        }
        for (const listener of sessionEventListeners) {
          listener(record.session, evt);
        }
        return evt;
      },
    };

    record.ctx = {
      tools: {
        restrict(filter: { deny?: string[]; allow?: string[] }) {
          const denied = filter.deny ?? [];
          record.deniedTools.push(...denied);
          return () => {
            record.deniedTools = record.deniedTools.filter((n) => !denied.includes(n));
          };
        },
        guard(fn: (exec: any) => string | undefined) {
          record.guards.push(fn);
          return () => {};
        },
      },
      on(event: string, fn: any) {
        if (event === 'agent/pre-step') record.preStepListeners.push(fn);
        if (event === 'agent/turn-stopping') record.turnStoppingListeners.push(fn);
        return () => {};
      },
    };

    agentsMap.set(sessionId, record);
    return record;
  }

  const ctx: any = {
    tools: {
      definitions(agent?: MockAgentRecord) {
        const denied = new Set(agent?.deniedTools ?? []);
        return [...globalTools.values()].filter((d) => !denied.has(d.name));
      },
      register(def: ToolDefinition) {
        globalTools.set(def.name, def);
        return () => globalTools.delete(def.name);
      },
    },
    workingDirectory: {
      async set(agent: MockAgentRecord, cwd: string) {
        agent.cwd = cwd;
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
    },
    agents: {
      get: (id: string) => agentsMap.get(id),
      async create(opts: { sessionId: string; meta?: { cwd?: string } }) {
        const agent = makeAgent(opts.sessionId, opts.meta?.cwd);
        return {
          agent,
          dispose: async () => {
            agentsMap.delete(opts.sessionId);
          },
        };
      },
    },
    subagents: {
      async startActivation(spec: any) {
        subagentStarts.push(spec);
        const child = makeAgent(spec.childId ?? `sub-${subagentStarts.length}`, spec.cwd);
        return {
          childId: child.id,
          result: Promise.resolve({ stopReason: 'completed' }),
          dispose: async () => {},
        };
      },
      interrupt(targetId: string) {
        interruptedSubagents.push(targetId);
      },
    },
    on(event: string, fn: any) {
      if (event === 'session/event') sessionEventListeners.push(fn);
      return () => {};
    },
    async parallel() {},
  };

  const observers: ObserverCoordinatorPort = {
    async processFeedback(feedback) {
      processedFeedbacks.push(feedback);
      if (feedback.domain !== 'shared') {
        writeFileAtomic(
          path.join(workspace.observerDir(feedback.gameId, feedback.domain), 'SUMMARY.md'),
          `# 当前偏好摘要\n\n- 已结合反馈（${String(feedback.payload.freeText ?? '')}）更新${feedback.domain}偏好\n`,
        );
      }
      return { updatedSummary: true, nativeSessionId: 'obs-1' };
    },
    enqueueFeedback(feedback) {
      processedFeedbacks.push(feedback);
      return { accepted: true, feedbackEventId: feedback.eventId };
    },
    async withStablePlayer(_gameId, fn) {
      return await fn();
    },
    buildTrailingPreferenceContext(gameId) {
      const plotSummary = workspace.readObserverDocs(gameId, 'plot').summaryMd.trim();
      const writingSummary = workspace.readObserverDocs(gameId, 'writing').summaryMd.trim();
      return `近期阅读偏好提示：\n${plotSummary}\n${writingSummary}`;
    },
    getFailures() {
      return [];
    },
    dispose() {},
  };

  const reviews: ConsultationReviewGatePort = {
    async runCharacterReview(params) {
      characterReviewCalls.push(params);
      return { reviewStatus: 'accepted', characterId: 'char-mock', name: '新角色' };
    },
    async runSceneReview(params) {
      sceneReviewCalls.push(params);
      return { reviewStatus: 'accepted', sceneId: 'scene-mock', name: params.name };
    },
    state(): ConsultationReviewRow[] {
      return [];
    },
    async decide(): Promise<ConsultationReviewRow> {
      throw new Error('not called');
    },
    dispose() {},
  };

  let hostRuntime!: TarvenHostRuntime;
  const coCreationAgent = new CoCreationAgent(() => hostRuntime);
  const storyAgent = new StoryAgent(() => hostRuntime);
  const archiveAgent = new ArchiveAgent(() => hostRuntime);

  for (const def of [...coCreationAgent.extraTools(ctx), ...storyAgent.extraTools(ctx)]) {
    globalTools.set(def.name, def);
  }

  function tryResolveSession(sessionId: string): SessionBinding | undefined {
    for (const summary of workspace.listGames()) {
      const game = workspace.getGame(summary.gameId);
      if (game.coCreationSessionId === sessionId) {
        return { gameId: game.gameId, phase: 'co_creation' };
      }
      for (const ch of workspace.listChapters(game.gameId)) {
        if (ch.summarySessionId === sessionId) {
          return { gameId: game.gameId, chapterId: ch.id, phase: 'playing', isSummarySession: true };
        }
        if (ch.sessionId === sessionId) {
          return { gameId: game.gameId, chapterId: ch.id, phase: 'playing' };
        }
      }
    }
    return undefined;
  }

  hostRuntime = {
    ctx,
    config: {
      observerTimeoutMs: 600_000,
      workspaceDirectory: rootDir,
      personaCapsDirectory: path.join(rootDir, 'caps'),
      models: { get: () => ({}) },
      storyPreset: { get: () => 'SFW·AI助手' as const },
    },
    workspace,
    observers,
    reviews,
    tryResolveSession,
    resolveSession(sessionId: string) {
      const found = tryResolveSession(sessionId);
      if (!found) throw new Error(`会话未绑定篇章：${sessionId}`);
      return found;
    },
    getAgentByRole(role) {
      if (role === 'coCreation') return coCreationAgent;
      if (role === 'story') return storyAgent;
      if (role === 'archive') return archiveAgent;
      throw new Error(`Unexpected role in story test: ${role}`);
    },
  };

  return {
    hostRuntime,
    workspace,
    ctx,
    globalTools,
    agentsMap,
    makeAgent,
    processedFeedbacks,
    characterReviewCalls,
    sceneReviewCalls,
    subagentStarts,
    interruptedSubagents,
    coCreationAgent,
    storyAgent,
    archiveAgent,
  };
}

test('CoCreationAgent uses world/ cwd with built-in file tools and exposes ONLY complete_co_creation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g-co', title: '未命名篇章' });

    const legacyConfig = {
      ...h.hostRuntime.config,
      tones: { get: () => ({ coCreation: 'gentle-older-sister', story: 'teahouse-storyteller' }) },
      coCreationScene: { get: () => 'qq-chat' },
    };
    const coCreationAgent = new CoCreationAgent(() => ({ ...h.hostRuntime, config: legacyConfig }));
    const target = { gameId: 'g-co' };

    assert.equal(coCreationAgent.role, 'coCreation');
    assert.equal(coCreationAgent.useBuiltinWorkspaceTools, true);
    assert.equal(coCreationAgent.sandboxMode, 'workspace-write');

    const extraTools = coCreationAgent.extraTools(h.ctx);
    assert.deepEqual(extraTools.map((t) => t.name), ['complete_co_creation']);

    const prompt = coCreationAgent.buildSystemPrompt();
    assert.doesNotMatch(prompt, /save_co_creation_draft/);
    assert.match(prompt, /WORLD\.md/);
    assert.match(prompt, /PROTAGONIST\.md/);
    assert.match(prompt, /不做长线规划与伏笔/);
    assert.match(prompt, /开篇共创/);
    assert.match(prompt, /注明相关事物、信息或事件由谁持有、提供或推动/);
    assert.ok(prompt.includes(SUBJECT_KINDS.join('/')));
    assert.doesNotMatch(prompt, /引导语气|<live_voice>|温柔年上姐姐|QQ/);

    const initialContext = coCreationAgent.buildRuntimeContext(target);
    assert.match(initialContext, /正在共创交流中/);
    assert.match(initialContext, /玩家姓名：未确认/);
    assert.doesNotMatch(initialContext, /台前发声锁|温柔年上姐姐|QQ/);

    const { sessionId } = await coCreationAgent.createCoCreationSession(target);

    const agent = h.agentsMap.get(sessionId)!;
    assert.equal(agent.cwd, h.workspace.worldDir('g-co'));
    const visibleToolNames = h.ctx.tools.definitions(agent).map((d: ToolDefinition) => d.name);
    for (const builtin of BUILTIN_WORKSPACE_TOOL_NAMES) {
      assert.equal(visibleToolNames.includes(builtin), true, `expected ${builtin} visible`);
    }
    assert.equal(visibleToolNames.includes('complete_co_creation'), true);
    assert.equal(visibleToolNames.includes('design_character'), false);
    assert.equal(visibleToolNames.includes('web_search'), false);

    // Rejects complete_co_creation before player name & world are written
    const completeTool = extraTools[0];
    await assert.rejects(
      () => completeTool.execute({} as never, { agent } as any),
      /确认世界背景、玩家姓名/,
    );

    // Continue the existing session from its saved setting and preferences.
    writeFileAtomic(path.join(h.workspace.worldDir('g-co'), 'WORLD.md'), '# 停云钟表铺\n\n南方老县城修表铺。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-co'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: "沈砚"\n---\n\n# 沈砚\n\n二十出头，手稳。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-co'), 'OPENING.md'),
      '# 开篇情境\n\n梅雨天午后拆老怀表。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-co'), 'DIRECTION.md'),
      '# 本篇故事基调\n\n- 简练白描，不排比煽情。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.playerDir('g-co'), 'PROFILE.md'),
      '# 阅读偏好画像\n\n偏爱市井慢节奏日常。\n',
    );

    const reused = await coCreationAgent.createCoCreationSession(target);
    assert.equal(reused.sessionId, sessionId);
    const readyContext = coCreationAgent.buildRuntimeContext(target);
    assert.match(readyContext, /待玩家最终确认后可归档/);
    assert.match(readyContext, /停云钟表铺/);
    assert.match(readyContext, /玩家姓名：沈砚/);
    assert.match(readyContext, /午后拆老怀表/);
    assert.match(readyContext, /简练白描，不排比煽情/);
    assert.match(readyContext, /既往阅读偏好参考[\s\S]*偏爱市井慢节奏日常/);
    assert.doesNotMatch(readyContext, /台前发声锁|温柔年上姐姐|QQ/);

    const rawOut = await completeTool.execute({} as never, { agent } as any);
    const parsedOut = JSON.parse(String(rawOut));
    assert.equal(parsedOut.ok, true);
    assert.equal(parsedOut.phase, 'playing');
    assert.equal(h.workspace.getGame('g-co').coCreationConfirmed, true);
    assert.equal(h.workspace.listChapters('g-co').length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StoryAgent denies bash/file tools, omits Root/Owner & foreshadowing framing, and enforces mainline vs episode tool rules', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g1' });
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'WORLD.md'), '# 晴川镇\n\n河谷集镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g1'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 沈舟\n---\n\n渡口摆渡人。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n清晨薄雾笼罩渡口。\n');
    const { chapter } = h.workspace.confirmCoCreation('g1');

    // Seed a character and two scenes
    h.workspace.writeCharacterProposal('g1', 'rev-c1', {
      name: '温宁',
      gender: '女',
      ageRange: '二十多岁',
      personality: '爽朗健谈',
      appearance: '黑发利落束起，眉眼明快',
      usualAttire: '青布围裙配棉布短衫',
      dailyIdentity: '渡口茶摊摊主',
      content: '',
      explorationKeywords: [],
      rationale: '日常人物',
    });
    const charCard = h.workspace.promoteCharacterProposal('g1', 'rev-c1', { charId: 'char-wen' });

    h.workspace.writeSceneProposal('g1', 'rev-s1', {
      name: '渡口茶摊',
      spaceType: '摊铺',
      parentSceneId: null,
      structure: '竹棚支起的临河茶摊。',
      atmosphere: '茶香与河风交织。',
      ownerId: charCard.id,
    });
    h.workspace.promoteSceneProposal('g1', 'rev-s1', {
      chapterId: chapter.id,
      sceneId: 'scene-tea',
      operationSeq: 0,
    });

    h.workspace.writeSceneProposal('g1', 'rev-s2', {
      name: '河岸石阶',
      spaceType: '户外',
      parentSceneId: null,
      structure: '通往渡船的青石台阶。',
      atmosphere: '水声潺潺。',
      ownerId: 'protagonist',
    });
    h.workspace.promoteSceneProposal('g1', 'rev-s2', {
      chapterId: chapter.id,
      sceneId: 'scene-steps',
      operationSeq: 0,
    });

    // Verify StoryAgent tool boundary (Decision A2)
    assert.equal(h.storyAgent.useBuiltinWorkspaceTools, false);
    assert.equal(h.storyAgent.sandboxMode, 'read-only');

    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g1',
      chapterId: chapter.id,
    });
    const agent = h.agentsMap.get(sessionId)!;
    const visibleNames = h.ctx.tools.definitions(agent).map((d: ToolDefinition) => d.name);
    for (const forbidden of [...BUILTIN_WORKSPACE_TOOL_NAMES, 'glob', 'grep', 'web_search', 'complete_co_creation']) {
      assert.equal(visibleNames.includes(forbidden), false, `StoryAgent must NOT see ${forbidden}`);
    }
    assert.deepEqual(visibleNames.sort(), [
      'advance_flow_node',
      'consult_scene',
      'design_character',
      'enter_scene',
      'list_chapter_archives',
      'read_chapter_archive',
      'read_chapter_source',
      'read_entity',
      'read_event_logs',
      'read_subject',
    ]);

    // Verify Board #9 & REIMPLEMENT #3: zero Root/Owner/群体意志/神秘意志 ontology in prompt, context, and tool descriptions
    const sysPrompt = h.storyAgent.buildSystemPrompt();
    const runtimeCtx = h.storyAgent.buildRuntimeContext({ gameId: 'g1', chapterId: chapter.id });
    const toolDescs = h.storyAgent
      .extraTools(h.ctx)
      .map((t) => `${t.name}: ${t.description} ${JSON.stringify(t.parameters)}`)
      .join('\n');

    for (const text of [sysPrompt, runtimeCtx, toolDescs]) {
      assert.doesNotMatch(text, /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体/i);
    }

    // Verify pre-step injects chapter opening on first step and clears `chapter.opening` once committed
    assert.equal(agent.preStepListeners.length, 1);
    const userFirst = createUserMessage({
      content: [{ type: 'text', text: '请开启第一幕。' }],
      source: { kind: 'user' } as any,
    });
    const preStepDecision = await agent.preStepListeners[0](
      { agent, messages: [userFirst], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [userFirst] }),
    );
    assert.equal(preStepDecision.kind, 'enter');
    assert.equal(preStepDecision.messages.length, 2);
    assert.match(preStepDecision.messages[0].content[0].text, /清晨薄雾笼罩渡口/);
    agent.session.append('user/message', preStepDecision.messages[0], { surfaceOp: 'append' });
    assert.equal(h.workspace.readChapter('g1', chapter.id).opening, undefined);

    // Verify mainline tools work (`design_character`, `consult_scene`, `enter_scene`, `read_entity`, `read_subject`)
    const storyTools = new Map(h.storyAgent.extraTools(h.ctx).map((t) => [t.name, t]));
    await storyTools.get('design_character')!.execute(
      { gender: '女', ageRange: '二十出头' } as any,
      { agent, callId: 'c-1', signal: new AbortController().signal } as any,
    );
    assert.equal(h.characterReviewCalls.length, 1);
    assert.equal(h.characterReviewCalls[0].gender, '女');
    assert.equal(h.characterReviewCalls[0].ageRange, '二十出头');

    await storyTools.get('consult_scene')!.execute(
      { name: '渡船船舱', spaceType: '船只' } as any,
      { agent, callId: 'c-2', signal: new AbortController().signal } as any,
    );
    assert.equal(h.sceneReviewCalls.length, 1);

    const entityJson = String(
      await storyTools.get('read_entity')!.execute({ entityId: 'scene-tea' } as any, { agent } as any),
    );
    assert.doesNotMatch(entityJson, /ownerId/);

    // Verify parallel Episode (`单元剧`) strict boundaries
    const ep = h.workspace.createChapter('g1', {
      kind: 'episode',
      characterIds: ['char-wen'],
      locationId: 'scene-tea',
      opening: '午后茶歇。',
    });
    const { sessionId: epSessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g1',
      chapterId: ep.id,
    });
    const epAgent = h.agentsMap.get(epSessionId)!;

    await assert.rejects(
      () =>
        storyTools.get('design_character')!.execute(
          { gender: '男', ageRange: '三十岁左右' } as any,
          { agent: epAgent } as any,
        ),
      /单元剧仅限开章所选人物登场/,
    );
    await assert.rejects(
      () =>
        storyTools.get('consult_scene')!.execute(
          { name: '后院', spaceType: '庭院' } as any,
          { agent: epAgent } as any,
        ),
      /单元剧固定在开章所选场所进行/,
    );
    await assert.rejects(
      () => storyTools.get('enter_scene')!.execute({ sceneId: 'scene-steps' } as any, { agent: epAgent } as any),
      /单元剧只能在所选固定地点内进行/,
    );
    await assert.rejects(
      () => storyTools.get('read_entity')!.execute({ entityId: 'scene-steps' } as any, { agent: epAgent } as any),
      /不在当前单元剧参与范围内/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StoryAgent records turn exposures/checkpoints and supports instant Undo vs Observer-driven Regenerate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g1' });
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'WORLD.md'), '# 晴川镇\n\n河谷集镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g1'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 沈舟\n---\n\n渡口摆渡人。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n清晨。\n');
    const { chapter } = h.workspace.confirmCoCreation('g1');

    h.workspace.writeSceneProposal('g1', 's1', {
      name: '渡口码头',
      spaceType: '户外',
      parentSceneId: null,
      structure: '木栈码头',
      atmosphere: '晨雾微凉',
      ownerId: 'protagonist',
    });
    h.workspace.promoteSceneProposal('g1', 's1', {
      chapterId: chapter.id,
      sceneId: 'scene-dock',
      operationSeq: 0,
    });
    h.workspace.writeSceneProposal('g1', 's2', {
      name: '船夫小屋',
      spaceType: '室内',
      parentSceneId: null,
      structure: '岸边木屋',
      atmosphere: '炉火温暖',
      ownerId: 'protagonist',
    });
    h.workspace.promoteSceneProposal('g1', 's2', {
      chapterId: chapter.id,
      sceneId: 'scene-hut',
      operationSeq: 0,
    });
    // Start at dock
    h.workspace.enterScene('g1', chapter.id, 'scene-dock', 0);

    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g1',
      chapterId: chapter.id,
    });
    const agent = h.agentsMap.get(sessionId)!;

    // Simulate Turn 1
    agent.session.append('turn/start', { turn: 1 });
    agent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '查看系船缆绳' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    agent.session.append(
      'assistant/message',
      {
        turn: 1,
        message: { id: 'asst-1', role: 'assistant', content: [{ type: 'text', text: '麻绳浸了夜露，依然结实。' }] },
      },
      { surfaceOp: 'append' },
    );
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    // Check snapshot, checkpoint & Exposure recorded
    assert.equal(h.workspace.readTextSnapshot('g1', 'asst-1'), '麻绳浸了夜露，依然结实。');
    assert.equal(h.workspace.listTurnCheckpoints('g1', chapter.id).length, 1);
    assert.equal(h.workspace.listObservationEvents('g1').some((e) => e.kind === 'Exposure'), true);

    // Simulate Turn 2 (moves to `scene-hut`, then player calls Undo)
    agent.session.append('turn/start', { turn: 2 });
    const u2 = agent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '走进船夫小屋生火' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    h.workspace.enterScene('g1', chapter.id, 'scene-hut', u2.seq);
    agent.session.append(
      'assistant/message',
      {
        turn: 2,
        message: { id: 'asst-2', role: 'assistant', content: [{ type: 'text', text: '你推开木门生起炉火。' }] },
      },
      { surfaceOp: 'append' },
    );
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

    assert.equal(h.workspace.getScenePosition('g1', chapter.id).currentSceneId, 'scene-hut');

    const undoResult = await h.storyAgent.undoLastTurn({
      gameId: 'g1',
      chapterId: chapter.id,
      sessionId,
    });
    assert.equal(undoResult.restoredInput, '走进船夫小屋生火');
    assert.equal(undoResult.currentSceneId, 'scene-dock');
    assert.equal(h.processedFeedbacks.length, 0, 'Undo must NOT invoke Observer');
    assert.deepEqual([...effectiveAssistantMessageIds(agent.session.snapshotEvents())], ['asst-1']);

    // Simulate Turn 3, then Regenerate with domain='writing'
    agent.session.append('turn/start', { turn: 3 });
    const u3 = agent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '向河面望去' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    h.workspace.enterScene('g1', chapter.id, 'scene-hut', u3.seq);
    agent.session.append(
      'assistant/message',
      {
        turn: 3,
        message: { id: 'asst-3', role: 'assistant', content: [{ type: 'text', text: '过于华丽空洞的辞藻堆砌。' }] },
      },
      { surfaceOp: 'append' },
    );
    agent.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });

    const regenResult = await h.storyAgent.regenerateLastTurn({
      gameId: 'g1',
      chapterId: chapter.id,
      sessionId,
      domain: 'writing',
      reason: '希望描写更克制朴实',
    });
    assert.equal(regenResult.accepted, true);
    assert.equal(h.processedFeedbacks.length, 1);
    assert.equal(h.processedFeedbacks[0].domain, 'writing');
    assert.equal(h.workspace.getScenePosition('g1', chapter.id).currentSceneId, 'scene-dock');
    assert.equal(agent.sentMessages.length, 1);
    assert.equal(agent.sentMessages[0].message.content[0].text, '向河面望去');
    assert.equal(effectiveDialogueEvents(agent.session.snapshotEvents()).some((e) => e.data?.message?.id === 'asst-3'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ArchiveAgent snapshots effective dialogue, validates ARCHIVE_DRAFT.md on turn-stop, and publishes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g1' });
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'WORLD.md'), '# 晴川镇\n\n河谷集镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g1'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 沈舟\n---\n\n渡口摆渡人。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n清晨。\n');
    const { chapter } = h.workspace.confirmCoCreation('g1');
    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g1',
      chapterId: chapter.id,
    });
    const storySession = h.agentsMap.get(sessionId)!.session;

    storySession.append('turn/start', { turn: 1 });
    storySession.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '把竹篙递给岸边的老渔夫' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    storySession.append(
      'assistant/message',
      {
        turn: 1,
        message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: '老渔夫笑着接过竹篙，顺手抛来一篓河虾。' }] },
      },
      { surfaceOp: 'append' },
    );
    storySession.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    const extracted = extractChapterTranscript(storySession.snapshotEvents());
    assert.equal(extracted.length, 2);

    const opened = await h.archiveAgent.openOrResumeArchiveSession({
      gameId: 'g1',
      chapterId: chapter.id,
      parentSessionId: sessionId,
    });
    assert.ok(opened.summarySessionId);
    assert.equal(opened.draft?.ready, false);

    // Story session pre-step is blocked while archive summarySessionId is open
    const storyLiveAgent = h.agentsMap.get(sessionId)!;
    const blockedDecision = await storyLiveAgent.preStepListeners[0](
      { agent: storyLiveAgent, messages: [], turn: 2, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.equal(blockedDecision.kind, 'reject');

    // Read chapter source via ArchiveAgent's extra tool
    const archiveLiveAgent = h.agentsMap.get(opened.summarySessionId)!;
    const readSourceTool = h.archiveAgent.extraTools(h.ctx)[0];
    const sourcePayload = JSON.parse(
      String(await readSourceTool.execute({ offset: 1 } as any, { agent: archiveLiveAgent } as any)),
    );
    assert.equal(sourcePayload.chapterId, chapter.id);
    assert.ok(sourcePayload.sourceId);
    assert.ok(sourcePayload.lineCount >= 4);

    // Turn-stop validation catches missing ARCHIVE_DRAFT.md first
    assert.match(h.archiveAgent.validateTurnStop(archiveLiveAgent as any) ?? '', /ARCHIVE_DRAFT\.md/);

    // Turn-stop validation catches out-of-range line numbers
    const draftDir = h.workspace.chapterDraftDir('g1', chapter.id);
    writeFileAtomic(
      path.join(draftDir, 'ARCHIVE_DRAFT.md'),
      `---
sourceId: "${sourcePayload.sourceId}"
subjects: []
eventTransfers: []
---

# 章节归档草稿

## 事件记录

### [evt-1] owners: protagonist | lines: 1:999

越界行号测试。

## 接续状态

渡口清晨。
`,
    );
    assert.match(h.archiveAgent.validateTurnStop(archiveLiveAgent as any) ?? '', /超出有效范围/);

    // Valid ARCHIVE_DRAFT.md registering simple subject `subj-fisher`
    writeFileAtomic(
      path.join(draftDir, 'ARCHIVE_DRAFT.md'),
      `---
sourceId: "${sourcePayload.sourceId}"
subjects: [{"id":"subj-fisher","name":"岸边老渔夫","kind":"individual","knownFacts":"常在晴川渡口打鱼的老人"}]
eventTransfers: []
---

# 章节归档草稿

## 事件记录

### [evt-1] owners: protagonist, subj-fisher | lines: 1:${sourcePayload.lineCount}

沈舟递竹篙给岸边老渔夫，获赠一篓河虾。

## 接续状态

沈舟在渡口收下河虾，准备出船。
`,
    );
    assert.equal(h.archiveAgent.validateTurnStop(archiveLiveAgent as any), undefined);

    const readyView = h.archiveAgent.getDraftView('g1', chapter.id);
    assert.equal(readyView?.ready, true);
    assert.ok((readyView?.version ?? 0) > 0);

    // Rejects mismatched version
    await assert.rejects(
      () =>
        h.archiveAgent.confirmArchive({
          gameId: 'g1',
          chapterId: chapter.id,
          version: readyView!.version + 1,
        }),
      /发生变化/,
    );

    const archivedChapter = await h.archiveAgent.confirmArchive({
      gameId: 'g1',
      chapterId: chapter.id,
      version: readyView!.version,
    });
    assert.equal(archivedChapter.status, 'archived');
    assert.equal(archivedChapter.events.length, 1);
    assert.equal(h.workspace.getSubject('g1', 'subj-fisher').name, '岸边老渔夫');
    assert.equal(h.interruptedSubagents.includes(opened.summarySessionId), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ArchiveAgent programmatic tools assemble ARCHIVE_DRAFT.md one EventLog per call with immediate validation, interactive edits, and zero-rework confirmArchive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-archive-tools-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g-arch' });
    writeFileAtomic(path.join(h.workspace.worldDir('g-arch'), 'WORLD.md'), '# 卡兰镇\n\n边坡山谷集镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-arch'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 乔伊\n---\n\n外乡旅人。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g-arch'), 'OPENING.md'), '# 开篇情境\n\n坡道酒馆清晨。\n');
    const { chapter } = h.workspace.confirmCoCreation('g-arch');

    // Seed an existing simple subject (`subj-mystery`), innkeeper (`subj-innkeeper`), full character (`char-taren`), and scene (`scene-guild`)
    h.workspace.upsertSubject('g-arch', {
      id: 'subj-innkeeper',
      name: '坡道酒馆店主',
      kind: 'individual',
      knownFacts: '经营主街坡道边的酒馆兼旅店。',
    });
    h.workspace.upsertSubject('g-arch', {
      id: 'subj-mystery',
      name: '长桌旁转木钉的青年',
      kind: 'individual',
      knownFacts: '常坐在公会角落摆弄木钉。',
      heldItemsAndInfo: '一枚野猪牙护身符',
    });
    h.workspace.writeCharacterProposal('g-arch', 'rev-taren', {
      name: '泰伦·奥克利',
      gender: '男',
      ageRange: '三十岁出头',
      personality: '健谈精明',
      appearance: '短须浓眉，小麦肤色',
      usualAttire: '旧皮猎装，颈挂野猪牙护身符',
      dailyIdentity: '熟悉后山兽道的本地猎手',
      content: '',
      explorationKeywords: [],
      rationale: '日常猎手',
    });
    h.workspace.promoteCharacterProposal('g-arch', 'rev-taren', { charId: 'char-taren' });

    h.workspace.writeSceneProposal('g-arch', 'rev-guild', {
      name: '卡兰冒险者公会',
      spaceType: '室内',
      parentSceneId: null,
      structure: '矮石阶下的木梁大厅，左墙挂满委托板。',
      atmosphere: '光线斜照，纸张微旧。',
      ownerId: 'protagonist',
    });
    h.workspace.promoteSceneProposal('g-arch', 'rev-guild', {
      chapterId: chapter.id,
      sceneId: 'scene-guild',
      operationSeq: 0,
    });

    // Verify ArchiveAgent tool surface & system prompt rules
    assert.equal(h.archiveAgent.useBuiltinWorkspaceTools, false);
    assert.equal(h.archiveAgent.sandboxMode, 'read-only');
    const sysPrompt = h.archiveAgent.buildSystemPrompt();
    assert.match(sysPrompt, /record_archive_event/);
    assert.match(sysPrompt, /update_archive_overview/);
    assert.match(sysPrompt, /remove_archive_event/);
    assert.match(sysPrompt, /严禁长线规划/);
    assert.match(sysPrompt, /严禁暴露内部文件名/);

    const archiveTools = new Map(h.archiveAgent.extraTools(h.ctx).map((t) => [t.name, t]));
    assert.deepEqual([...archiveTools.keys()], [
      'read_chapter_source',
      'update_archive_overview',
      'record_archive_event',
      'remove_archive_event',
    ]);

    // Populate multi-turn story dialogue
    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g-arch',
      chapterId: chapter.id,
    });
    const storySession = h.agentsMap.get(sessionId)!.session;

    const appendTurn = (turn: number, userText: string, asstText: string) => {
      storySession.append('turn/start', { turn });
      storySession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } as any }),
        { surfaceOp: 'append' },
      );
      storySession.append(
        'assistant/message',
        {
          turn,
          message: { id: `m-${turn}`, role: 'assistant', content: [{ type: 'text', text: asstText }] },
        },
        { surfaceOp: 'append' },
      );
      storySession.append('turn/end', { turn, reason: { kind: 'completed' } });
    };

    appendTurn(1, '下楼去酒堂打碗热汤，顺便向店主打听近况。', '店主盛了热汤，说后山菜地被拱，还听说领主府前两日请外人修旧渠却没留饭。');
    appendTurn(2, '走上坡道去公会看看委托板。', '委托板最上头贴着后山菜地委托，角落里转木钉的青年看了过来。');
    appendTurn(3, '问问有没有人愿意组队去后山。', '那青年挪凳凑近，自报姓名泰伦·奥克利，先问分成、担责与定钱三件事。');

    const opened = await h.archiveAgent.openOrResumeArchiveSession({
      gameId: 'g-arch',
      chapterId: chapter.id,
      parentSessionId: sessionId,
    });
    const archiveLive = h.agentsMap.get(opened.summarySessionId)!;

    // Record a character preference feedback so `read_chapter_source` exposes it to ArchiveAgent
    h.workspace.recordFeedback({
      gameId: 'g-arch',
      chapterId: chapter.id,
      uiEntry: 'character_card',
      target: { type: 'character', id: 'char-taren' },
      domain: 'character',
      polarity: 'like',
      continueSeeingRating: 'more',
      freeText: '很喜欢泰伦务实干脆的说话风格，希望下一章继续同行',
    });

    // 1. Read chapter source
    const srcOut = JSON.parse(
      String(await archiveTools.get('read_chapter_source')!.execute({ offset: 1 } as any, { agent: archiveLive } as any)),
    );
    const totalLines: number = srcOut.lineCount;
    assert.ok(totalLines >= 10);
    assert.equal(srcOut.draft, null);
    assert.deepEqual(
      srcOut.characters.map((c: any) => c.id),
      ['char-taren'],
      'read_chapter_source characters list must include only full characters (excluding protagonist and simple subjects)',
    );
    assert.equal(srcOut.characterPreferences.feedbacks.length, 1);
    assert.equal(srcOut.characterPreferences.feedbacks[0].characterId, 'char-taren');
    assert.equal(srcOut.characterPreferences.feedbacks[0].continueSeeingRating, 'more');

    //    - Rejects simple subject (`subj-innkeeper`) or `protagonist` in `nextCharacterIds`
    await assert.rejects(
      () =>
        archiveTools.get('update_archive_overview')!.execute(
          {
            continuation: '乔伊站在柜台前。',
            nextCharacterIds: ['subj-innkeeper'],
          } as any,
          { agent: archiveLive } as any,
        ),
      /主体不算人物[\s\S]*char-taren（泰伦·奥克利）/,
    );
    await assert.rejects(
      () =>
        archiveTools.get('update_archive_overview')!.execute(
          {
            continuation: '乔伊站在柜台前。',
            nextCharacterIds: ['protagonist'],
          } as any,
          { agent: archiveLive } as any,
        ),
      /不含主角 protagonist/,
    );

    // 2. Immediate validation in `update_archive_overview`:
    //    - Rejects invalid subject `kind` (e.g. "organization" from real session transcript!) with explicit allowed values
    await assert.rejects(
      () =>
        archiveTools.get('update_archive_overview')!.execute(
          {
            newSubjects: [
              {
                id: 'subj-lord',
                name: '领主府',
                kind: 'organization' as any,
                knownFacts: '据店主说请人修旧渠。',
              },
            ],
          } as any,
          { agent: archiveLive } as any,
        ),
      /individual.*collective.*mystic.*construct/,
    );

    //    - Rejects modifying `protagonist`
    await assert.rejects(
      () =>
        archiveTools.get('update_archive_overview')!.execute(
          {
            newSubjects: [
              {
                id: 'protagonist',
                name: '乔伊',
                kind: 'individual',
                knownFacts: '试图覆盖主角',
              },
            ],
          } as any,
          { agent: archiveLive } as any,
        ),
      /protagonist/,
    );

    //    - Valid `update_archive_overview` registering `领主府` (auto-ID or explicit ID), transfer, setting change, title, continuation & nextCharacterIds
    const overviewOut = JSON.parse(
      String(
        await archiveTools.get('update_archive_overview')!.execute(
          {
            title: '坡道热汤与公会三问',
            continuation: '乔伊站在卡兰冒险者公会柜台前尚未揭下委托，泰伦·奥克利刚提出分成、担责与定钱三问等待回答。',
            nextCharacterIds: ['char-taren'],
            newSubjects: [
              {
                name: '领主府',
                kind: 'collective',
                knownFacts: '卡兰镇领主府；据酒馆店主说法，前两日请外人来看旧渠但未在镇上用饭。',
              },
            ],
            transfers: [{ fromSubjectId: 'subj-mystery', toCharacterId: 'char-taren' }],
            changes: [
              {
                type: 'location',
                id: 'scene-guild',
                structure: '矮石阶下的木梁大厅，左手整面墙挂满新旧委托木牌，长条桌位于里侧。',
                atmosphere: '高窗漏下斜光，空气里有旧纸与木头气味。',
              },
            ],
          } as any,
          { agent: archiveLive } as any,
        ),
      ),
    );
    assert.equal(overviewOut.ok, true);
    assert.deepEqual(overviewOut.nextCharacterIds, ['char-taren']);
    assert.equal(overviewOut.newSubjects.length, 1);
    const lordHallSubjectId: string = overviewOut.newSubjects[0].id;
    assert.match(lordHallSubjectId, /^subj-/);

    // Turn-stop safety net still catches 0 events before any EventLog is recorded
    assert.match(h.archiveAgent.validateTurnStop(archiveLive as any) ?? '', /事件记录不能为空/);
    assert.equal(h.archiveAgent.getDraftView('g-arch', chapter.id)?.ready, false);

    // 3. Immediate per-call validation in `record_archive_event`:
    //    - Out-of-range line numbers (`end > totalLines` and `start > end` and `start < 1`)
    await assert.rejects(
      () =>
        archiveTools.get('record_archive_event')!.execute(
          {
            owners: ['protagonist'],
            lines: [{ start: 1, end: totalLines + 5 }],
            text: '越界行号事件。',
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(`1 <= start <= end <= ${totalLines}`),
    );
    await assert.rejects(
      () =>
        archiveTools.get('record_archive_event')!.execute(
          {
            owners: ['protagonist'],
            lines: [{ start: 6, end: 3 }],
            text: '起止颠倒事件。',
          } as any,
          { agent: archiveLive } as any,
        ),
      /超出有效范围/,
    );

    //    - Unknown owner ID immediately returns actionable list of valid IDs (including protagonist & staged subjects)
    await assert.rejects(
      () =>
        archiveTools.get('record_archive_event')!.execute(
          {
            owners: ['subj-nonexistent'],
            lines: [{ start: 1, end: 4 }],
            text: '未知归属主体事件。',
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(`未知主体 ID：subj-nonexistent[\\s\\S]*protagonist（乔伊）[\\s\\S]*${lordHallSubjectId}（领主府）`),
    );

    // 4. Single-event-at-a-time recording (including concurrent batch calls in the same step!)
    const [r1, r2, r3] = await Promise.all([
      archiveTools.get('record_archive_event')!.execute(
        {
          owners: ['subj-innkeeper'],
          participants: ['protagonist', lordHallSubjectId],
          lines: [{ start: 1, end: 5 }],
          text: '店主盛汤时谈起菜地被拱与领主府修渠传闻（店家说法）。',
        } as any,
        { agent: archiveLive } as any,
      ),
      archiveTools.get('record_archive_event')!.execute(
        {
          owners: ['protagonist'],
          lines: [{ start: 5, end: 8 }],
          text: '乔伊前往公会查看委托板上的后山菜地委托。',
        } as any,
        { agent: archiveLive } as any,
      ),
      archiveTools.get('record_archive_event')!.execute(
        {
          // Passing transferred `subj-mystery` automatically maps to `char-taren`
          owners: ['subj-mystery'],
          participants: ['protagonist'],
          lines: [{ start: 9, end: totalLines }],
          text: '泰伦·奥克利凑近自报姓名，向乔伊提出分成、担责与定钱三问。',
        } as any,
        { agent: archiveLive } as any,
      ),
    ]);

    assert.equal(JSON.parse(String(r1)).event.eventId, 'evt-1');
    assert.equal(JSON.parse(String(r2)).event.eventId, 'evt-2');
    const evt3Parsed = JSON.parse(String(r3));
    assert.equal(evt3Parsed.event.eventId, 'evt-3');
    assert.deepEqual(evt3Parsed.event.owners, ['char-taren']);

    // Turn-stop passes on the VERY FIRST check with zero rework!
    assert.equal(h.archiveAgent.validateTurnStop(archiveLive as any), undefined);
    const initialView = h.archiveAgent.getDraftView('g-arch', chapter.id);
    assert.equal(initialView?.ready, true);
    assert.equal(initialView?.draft?.events.length, 3);

    // 5. Interactive conversational follow-up adjustments:
    //    - Update `evt-2` in-place via `record_archive_event({ eventId: 'evt-2', ... })`
    //    - Add a temporary `evt-4` and then delete it via `remove_archive_event({ eventId: 'evt-4' })`
    const updatedEvt2 = JSON.parse(
      String(
        await archiveTools.get('record_archive_event')!.execute(
          {
            eventId: 'evt-2',
            owners: ['protagonist'],
            lines: [{ start: 6, end: 9 }],
            text: '乔伊走入卡兰冒险者公会，端详委托板顶端的后山菜地委托。',
          } as any,
          { agent: archiveLive } as any,
        ),
      ),
    );
    assert.equal(updatedEvt2.action, 'updated');
    assert.equal(updatedEvt2.eventCount, 3);

    const addedEvt4 = JSON.parse(
      String(
        await archiveTools.get('record_archive_event')!.execute(
          {
            owners: ['protagonist'],
            lines: [{ start: 1, end: 2 }],
            text: '待删减的冗余细节。',
          } as any,
          { agent: archiveLive } as any,
        ),
      ),
    );
    assert.equal(addedEvt4.event.eventId, 'evt-4');

    await assert.rejects(
      () =>
        archiveTools.get('remove_archive_event')!.execute(
          { eventId: 'evt-99' } as any,
          { agent: archiveLive } as any,
        ),
      /evt-1, evt-2, evt-3, evt-4/,
    );

    const removedOut = JSON.parse(
      String(
        await archiveTools.get('remove_archive_event')!.execute(
          { eventId: 'evt-4' } as any,
          { agent: archiveLive } as any,
        ),
      ),
    );
    assert.deepEqual(removedOut.remainingEventIds, ['evt-1', 'evt-2', 'evt-3']);

    // Verify `ARCHIVE_DRAFT.md` on disk is clean Markdown and version advanced
    const draftMd = fs.readFileSync(
      path.join(h.workspace.chapterDraftDir('g-arch', chapter.id), 'ARCHIVE_DRAFT.md'),
      'utf-8',
    );
    assert.match(draftMd, /# 坡道热汤与公会三问/);
    assert.match(draftMd, /### \[evt-2\] owners: protagonist \| lines: 6:9/);
    assert.doesNotMatch(draftMd, /evt-4/);

    const finalView = h.archiveAgent.getDraftView('g-arch', chapter.id)!;
    assert.equal(finalView.ready, true);
    assert.notEqual(finalView.version, initialView!.version);

    // 6. Publish archive cleanly with zero rework
    const published = await h.archiveAgent.confirmArchive({
      gameId: 'g-arch',
      chapterId: chapter.id,
      version: finalView.version,
    });
    assert.equal(published.status, 'archived');
    assert.equal(published.title, '坡道热汤与公会三问');
    assert.deepEqual(published.nextCharacterIds, ['char-taren']);
    assert.equal(published.events.length, 3);
    assert.equal(published.events[1].text, '乔伊走入卡兰冒险者公会，端详委托板顶端的后山菜地委托。');
    assert.equal(h.workspace.getSubject('g-arch', lordHallSubjectId).kind, 'collective');
    assert.equal(h.workspace.hasSubject('g-arch', 'subj-mystery'), false);
    assert.match(h.workspace.getSubject('g-arch', 'char-taren').heldItemsAndInfo ?? '', /野猪牙护身符/);
    assert.match(h.workspace.getScene('g-arch', 'scene-guild').structure, /长条桌位于里侧/);

    // 6b. Next mainline chapter with selected `characterIds: ['char-taren']` preloads Taren's profile
    //     into StoryAgent runtime context while keeping other unselected characters in `read_entity` catalog
    h.workspace.writeCharacterProposal('g-arch', 'rev-other', {
      name: '米拉',
      gender: '女',
      ageRange: '十八九岁',
      personality: '慢热稳重',
      appearance: '浅棕编发，指尖微带草汁色',
      usualAttire: '麻布围裙沾着晒干薄荷叶',
      dailyIdentity: '草药铺学徒',
      content: '',
      explorationKeywords: [],
      rationale: '',
    });
    h.workspace.promoteCharacterProposal('g-arch', 'rev-other', { charId: 'char-mira' });

    const nextMainline = h.workspace.createChapter('g-arch', {
      kind: 'mainline',
      characterIds: ['char-taren'],
      opening: '与泰伦商议后准备前往后山菜地。',
    });
    const nextMainlineCtx = h.storyAgent.buildRuntimeContext({
      gameId: 'g-arch',
      chapterId: nextMainline.id,
    });
    assert.match(nextMainlineCtx, /## 本章选定登场人物/);
    assert.match(nextMainlineCtx, /泰伦·奥克利/);
    assert.match(nextMainlineCtx, /熟悉后山兽道的本地猎手/);
    // Unselected character `米拉` (`char-mira`) is NOT preloaded in full, but remains in the `可用档案目录`
    assert.doesNotMatch(nextMainlineCtx, /草药铺学徒/);
    assert.match(nextMainlineCtx, /"id":"char-mira","type":"character","name":"米拉"/);

    // 7. Episode (`单元剧`) archive session forbids `newSubjects` / `transfers` / `changes` immediately on tool call
    const ep = h.workspace.createChapter('g-arch', {
      kind: 'episode',
      characterIds: ['char-taren'],
      locationId: 'scene-guild',
      opening: '公会角落闲聊。',
    });
    const { sessionId: epStoryId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g-arch',
      chapterId: ep.id,
    });
    const epSession = h.agentsMap.get(epStoryId)!.session;
    epSession.append('turn/start', { turn: 1 });
    epSession.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '递给泰伦半块干粮。' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    epSession.append(
      'assistant/message',
      { turn: 1, message: { id: 'ep-a1', role: 'assistant', content: [{ type: 'text', text: '泰伦接过干粮道谢。' }] } },
      { surfaceOp: 'append' },
    );
    epSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    const epOpened = await h.archiveAgent.openOrResumeArchiveSession({
      gameId: 'g-arch',
      chapterId: ep.id,
      parentSessionId: epStoryId,
    });
    const epArchiveLive = h.agentsMap.get(epOpened.summarySessionId)!;

    await assert.rejects(
      () =>
        archiveTools.get('record_archive_event')!.execute(
          {
            owners: ['protagonist'],
            lines: [{ start: 1, end: 2 }],
            text: '递干粮。',
            newSubjects: [{ name: '路人', kind: 'individual', knownFacts: '不应允许' }],
          } as any,
          { agent: epArchiveLive } as any,
        ),
      /单元剧不能新增或修改主体/,
    );
    await assert.rejects(
      () =>
        archiveTools.get('update_archive_overview')!.execute(
          {
            continuation: '闲聊结束。',
            newSubjects: [{ name: '路人', kind: 'individual', knownFacts: '不应允许' }],
          } as any,
          { agent: epArchiveLive } as any,
        ),
      /单元剧不能新增或修改主体/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ArchiveAgent enforces concise index-style EventLog prompt and <= 1/5 source-length validation with minimum floor & range deduplication', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-archive-concise-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g-concise' });
    writeFileAtomic(path.join(h.workspace.worldDir('g-concise'), 'WORLD.md'), '# 溪谷镇\n\n山脚小镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-concise'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 乔伊\n---\n\n外乡旅人。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g-concise'), 'OPENING.md'), '# 开篇情境\n\n客栈清晨。\n');
    const { chapter } = h.workspace.confirmCoCreation('g-concise');
    h.workspace.upsertSubject('g-concise', {
      id: 'subj-arthur',
      name: '阿瑟',
      kind: 'individual',
      knownFacts: '镇上修表学徒。',
    });

    // 1. Prompt & schema explicitly require ultra-brief index-style factual summaries and forbid environmental descriptions
    const sysPrompt = h.archiveAgent.buildSystemPrompt();
    assert.match(sysPrompt, /极简索引式事实摘要/);
    assert.match(sysPrompt, /1\/5/);
    assert.match(sysPrompt, new RegExp(String(MIN_EVENT_LOG_CHARS)));
    assert.match(sysPrompt, /严禁.*环境与氛围描写/);

    const archiveTools = new Map(h.archiveAgent.extraTools(h.ctx).map((t) => [t.name, t]));
    const recordTool = archiveTools.get('record_archive_event')!;
    const textParamDesc = String(
      (recordTool.parameters as any).properties?.text?.description ??
        (recordTool.parameters as any).text?.description ??
        '',
    );
    assert.match(recordTool.description, /1\/5/);
    assert.match(recordTool.description, /环境与氛围描写/);
    assert.match(textParamDesc, /极简索引式事实摘要/);
    assert.match(textParamDesc, /1\/5/);

    // 2. Populate chapter with:
    //    - Turn 1: a long atmospheric passage (~260 non-whitespace chars)
    //    - Turn 2: a very short 8-char exchange ("谁？" + "门后是阿瑟。")
    //    - Turn 3: a medium passage (~160 non-whitespace chars) to test disjoint multi-segment ranges
    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g-concise',
      chapterId: chapter.id,
    });
    const storySession = h.agentsMap.get(sessionId)!.session;

    const longUser = '我走下楼梯，去灶台边打一碗热汤喝。';
    const longAsst = [
      '楼梯很窄，踩下去每一步都咯吱作响，扶手被摸得发亮，掌心贴上去有点微凉。下到一半，堂屋的气味就整个扑了上来：柴烟、麦粥，还有昨夜没散干净的酒酸味。敞开的木门外，坡道上的晨光斜斜铺到靠门那两张旧木桌上。',
      '灶台那头还在暗影里，大铁壶的壶盖半跳着直冒白气。店家系着围裙站在灶边搅动铜锅，听见脚步声便抬了抬下巴，让你自己去矮柜上取木碗盛热汤；堂屋靠里的长桌旁坐着个低头看卷边旧纸的人，听见动静抬眼瞥了你一下。',
    ].join('\n\n');

    const terseUser = '谁？'; // 2 chars
    const terseAsst = '门后是阿瑟。'; // 6 chars -> Turn 2 total = 8 chars!

    const tailUser = '问问阿瑟怀表修好了没有。';
    const tailAsst =
      '阿瑟从门后走出来，从绒布袋里取出那只银壳怀表递给你，说发条已经换新，只是表盖内侧刻着一行磨损的旧字，需要你自己辨认；说完他便收起工具包准备回钟表铺去。';

    const appendTurn = (turn: number, u: string, a: string) => {
      storySession.append('turn/start', { turn });
      storySession.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: u }], source: { kind: 'user' } as any }),
        { surfaceOp: 'append' },
      );
      storySession.append(
        'assistant/message',
        { turn, message: { id: `msg-${turn}`, role: 'assistant', content: [{ type: 'text', text: a }] } },
        { surfaceOp: 'append' },
      );
      storySession.append('turn/end', { turn, reason: { kind: 'completed' } });
    };

    appendTurn(1, longUser, longAsst);
    appendTurn(2, terseUser, terseAsst);
    appendTurn(3, tailUser, tailAsst);

    const opened = await h.archiveAgent.openOrResumeArchiveSession({
      gameId: 'g-concise',
      chapterId: chapter.id,
      parentSessionId: sessionId,
    });
    const archiveLive = h.agentsMap.get(opened.summarySessionId)!;
    const source = h.workspace.readChapterSource('g-concise', chapter.id);

    const turn1Range = { start: 1, end: source.ranges[1].endLine };
    const turn2Range = { start: source.ranges[2].startLine, end: source.ranges[3].endLine };
    const turn3Range = { start: source.ranges[4].startLine, end: source.ranges[5].endLine };

    // Verify speaker prefixes (`【玩家】` / `【叙述】`) and whitespace are NOT counted in sourceChars
    const expectedTurn1Chars = countNonWhitespaceChars(longUser) + countNonWhitespaceChars(longAsst);
    const measuredTurn1 = measureEventSourceAndCap(source.text, [
      { startLine: turn1Range.start, endLine: turn1Range.end },
    ]);
    assert.equal(measuredTurn1.sourceChars, expectedTurn1Chars);
    assert.ok(expectedTurn1Chars > 200);
    assert.equal(measuredTurn1.maxAllowedChars, Math.floor(expectedTurn1Chars / 5));

    // (a) Long source passage: verbose EventLog (> 1/5) is rejected with exact char counts & environmental reminder
    const verboseText =
      '清晨乔伊踩着咯吱作响的窄楼梯走进充满柴烟麦粥与酒酸气味的堂屋，坡道晨光铺在旧木桌上；灶边店家搅动铜锅让他自取木碗盛热汤，靠里长桌旁看卷边纸的人抬头瞥了他一眼。';
    const verboseLen = countNonWhitespaceChars(verboseText);
    assert.ok(verboseLen > measuredTurn1.maxAllowedChars);

    await assert.rejects(
      () =>
        recordTool.execute(
          {
            owners: ['protagonist'],
            lines: [turn1Range],
            text: verboseText,
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(
        `当前字数：${verboseLen}，所引原文字数：${expectedTurn1Chars}，允许上限字数：${measuredTurn1.maxAllowedChars}[\\s\\S]*环境与氛围描写`,
      ),
    );

    // Exact 1/5 boundary succeeds, and ultra-brief summary succeeds
    const exactCapText = '甲'.repeat(measuredTurn1.maxAllowedChars);
    await recordTool.execute(
      {
        eventId: 'evt-1',
        owners: ['protagonist'],
        lines: [turn1Range],
        text: exactCapText,
      } as any,
      { agent: archiveLive } as any,
    );
    await assert.rejects(
      () =>
        recordTool.execute(
          {
            eventId: 'evt-1',
            owners: ['protagonist'],
            lines: [turn1Range],
            text: `${exactCapText}乙`,
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(`当前字数：${measuredTurn1.maxAllowedChars + 1}`),
    );
    await recordTool.execute(
      {
        eventId: 'evt-1',
        owners: ['protagonist'],
        lines: [turn1Range],
        text: '乔伊下楼到灶边取碗盛热汤，留意到里桌看纸的人。',
      } as any,
      { agent: archiveLive } as any,
    );

    // (b) Very short source passage (8 non-whitespace chars): minimum floor (30 chars) allows 18-char log, rejects 45-char log
    const measuredTurn2 = measureEventSourceAndCap(source.text, [
      { startLine: turn2Range.start, endLine: turn2Range.end },
    ]);
    assert.equal(measuredTurn2.sourceChars, 8);
    assert.equal(measuredTurn2.maxAllowedChars, MIN_EVENT_LOG_CHARS);

    const conciseShortText = '乔伊询问声响来源，发现阿瑟站在门后。'; // 18 chars (> 8/5, <= 30)
    assert.equal(countNonWhitespaceChars(conciseShortText), 18);
    const shortRes = JSON.parse(
      String(
        await recordTool.execute(
          {
            eventId: 'evt-2',
            owners: ['protagonist', 'subj-arthur'],
            lines: [turn2Range],
            text: conciseShortText,
          } as any,
          { agent: archiveLive } as any,
        ),
      ),
    );
    assert.equal(shortRes.ok, true);

    const overFloorShortText =
      '乔伊警觉地开口追问门外走廊的动静究竟是谁发出来的，随后看见修表学徒阿瑟静静站在木门后面望着这边。'; // > 30 chars
    const overFloorLen = countNonWhitespaceChars(overFloorShortText);
    assert.ok(overFloorLen > MIN_EVENT_LOG_CHARS);
    await assert.rejects(
      () =>
        recordTool.execute(
          {
            eventId: 'evt-2',
            owners: ['protagonist', 'subj-arthur'],
            lines: [turn2Range],
            text: overFloorShortText,
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(`当前字数：${overFloorLen}，所引原文字数：8，允许上限字数：${MIN_EVENT_LOG_CHARS}`),
    );

    // (c) Deduplicated overlapping & disjoint multi-segment `lines` calculation
    // Overlapping/duplicate segments must NOT inflate sourceChars or maxAllowedChars
    await assert.rejects(
      () =>
        recordTool.execute(
          {
            eventId: 'evt-overlap',
            owners: ['protagonist'],
            lines: [
              turn1Range,
              { start: turn1Range.start, end: turn1Range.end },
              { start: turn1Range.start + 1, end: turn1Range.end - 1 },
            ],
            text: verboseText,
          } as any,
          { agent: archiveLive } as any,
        ),
      new RegExp(`所引原文字数：${expectedTurn1Chars}，允许上限字数：${measuredTurn1.maxAllowedChars}`),
    );

    // Disjoint multi-segment ranges sum only the unique referenced lines (Turn 2 + Turn 3, excluding Turn 1)
    const expectedDisjointChars =
      8 + countNonWhitespaceChars(tailUser) + countNonWhitespaceChars(tailAsst);
    const measuredDisjoint = measureEventSourceAndCap(source.text, [
      { startLine: turn3Range.start, endLine: turn3Range.end },
      { startLine: turn2Range.start, endLine: turn2Range.end },
      { startLine: turn3Range.start + 1, endLine: turn3Range.end },
    ]);
    assert.equal(measuredDisjoint.sourceChars, expectedDisjointChars);
    assert.equal(
      measuredDisjoint.maxAllowedChars,
      Math.max(MIN_EVENT_LOG_CHARS, Math.floor(expectedDisjointChars / 5)),
    );

    await recordTool.execute(
      {
        eventId: 'evt-3',
        owners: ['subj-arthur'],
        participants: ['protagonist'],
        lines: [turn2Range, turn3Range],
        text: '阿瑟交还换好发条的怀表，提醒表盖内侧刻有旧字。',
      } as any,
      { agent: archiveLive } as any,
    );
    await archiveTools.get('update_archive_overview')!.execute(
      { continuation: '乔伊在堂屋接过修好的银壳怀表，阿瑟准备返回钟表铺。' } as any,
      { agent: archiveLive } as any,
    );
    assert.equal(h.archiveAgent.validateTurnStop(archiveLive as any), undefined);

    // Verify `validateTurnStop` catches manually/corrupted overly verbose draft on disk, then recovers when concise
    const draftPath = path.join(h.workspace.chapterDraftDir('g-concise', chapter.id), 'ARCHIVE_DRAFT.md');
    const validDraftContent = fs.readFileSync(draftPath, 'utf-8');
    writeFileAtomic(
      draftPath,
      validDraftContent.replace('乔伊下楼到灶边取碗盛热汤，留意到里桌看纸的人。', verboseText),
    );
    assert.match(h.archiveAgent.validateTurnStop(archiveLive as any) ?? '', /摘要过长/);
    assert.equal(h.archiveAgent.getDraftView('g-concise', chapter.id)?.ready, false);

    // Restore valid concise draft, confirm archive, and verify manual player `editArchivedChapter` is NOT blocked
    writeFileAtomic(draftPath, validDraftContent);
    assert.equal(h.archiveAgent.validateTurnStop(archiveLive as any), undefined);
    const readyView = h.archiveAgent.getDraftView('g-concise', chapter.id)!;
    assert.equal(readyView.ready, true);
    const archived = await h.archiveAgent.confirmArchive({
      gameId: 'g-concise',
      chapterId: chapter.id,
      version: readyView.version,
    });
    assert.equal(archived.status, 'archived');

    const playerEdited = h.workspace.editArchivedChapter('g-concise', chapter.id, {
      revision: archived.revision,
      continuation: archived.continuation,
      events: archived.events.map((evt, idx) =>
        idx === 0 ? { ...evt, text: `${verboseText}（玩家自行补充的详细批注）` } : evt,
      ),
    });
    assert.match(playerEdited.events[0].text, /玩家自行补充的详细批注/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StoryAgent & CoCreationAgent enforce setting-draft vs writing-style isolation across prompts and tool schemas', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-style-isolation-'));
  try {
    const h = createMockHarness(tmpDir);

    // 1. StoryAgent system prompt separates style-free setting drafts from narrative writing preferences
    const storySys = h.storyAgent.buildSystemPrompt();
    assert.match(storySys, /设定底稿与正文文风隔离/);
    assert.match(storySys, /严禁向设计工具传入任何关于文风、文笔、句式长短或修辞偏好的要求/);
    assert.match(storySys, /去文风的客观事实底稿/);
    assert.match(storySys, /严禁照搬词条体/);
    assert.match(storySys, /玩家文笔偏好/);
    assert.match(storySys, /反注水/);
    assert.match(storySys, /好奇心挂在人身上/);
    assert.doesNotMatch(storySys, /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体/i);

    // 2. StoryAgent delegation & entity-reading tools forbid passing writing-style directives to Designers
    const toolsByName = new Map(h.storyAgent.extraTools(h.ctx).map((t) => [t.name, t]));
    const designCharTool = toolsByName.get('design_character')!;
    const consultSceneTool = toolsByName.get('consult_scene')!;
    const enterSceneTool = toolsByName.get('enter_scene')!;
    const readEntityTool = toolsByName.get('read_entity')!;

    assert.match(designCharTool.description, /仅含性格、外貌、常穿的打扮、日常的身份/);
    assert.match(designCharTool.description, /只需传性别、大概年龄及必要的客观已知事实约束/);
    assert.match(designCharTool.description, /严禁传入剧情上下文、世界背景或文风要求/);
    const charParamKeys = Object.keys((designCharTool.parameters as any).properties ?? designCharTool.parameters ?? {}).sort();
    assert.deepEqual(charParamKeys, ['ageRange', 'constraints', 'gender', 'subjectId']);
    assert.equal(designCharTool.isConcurrencySafe?.({ gender: '女', ageRange: '十七八岁' }), true);
    assert.equal(consultSceneTool.isConcurrencySafe?.({ name: '刑场', spaceType: '荒野' }), false);

    assert.match(consultSceneTool.description, /去文风的结构化场所设定提案/);
    assert.match(consultSceneTool.description, /严禁夹带文风或文笔要求/);
    assert.match(
      String(
        (consultSceneTool.parameters as any).properties?.spatialConstraints?.description ??
          (consultSceneTool.parameters as any).spatialConstraints?.description ??
          '',
      ),
      /严禁传入文风/,
    );

    assert.match(enterSceneTool.description, /去文风事实记录/);
    assert.match(readEntityTool.description, /去文风结构化事实记录/);

    // 3. CoCreationAgent restricts writing-style directives exclusively to DIRECTION.md (out of WORLD.md & subjects/*.md)
    const coSys = h.coCreationAgent.buildSystemPrompt();
    assert.match(coSys, /严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 `WORLD\.md`/);
    assert.match(coSys, /文风与行文要求必须且只能记入 `DIRECTION\.md`/);
    assert.match(coSys, /不夹带文风修辞要求/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StoryAgent uses the current story direction with a legacy tone setting', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-direction-test-'));
  try {
    const h = createMockHarness(tmpDir);
    const gameId = 'g-direction';
    const legacyTone = '像雨夜老侦探般低沉叙述';
    const direction = '用第二人称叙述，少用比喻';
    const legacyConfig = { ...h.hostRuntime.config, tones: { get: () => ({ story: legacyTone }) } };
    const storyAgent = new StoryAgent(() => ({ ...h.hostRuntime, config: legacyConfig }));

    h.workspace.createGame({ gameId });
    h.workspace.writeDirectionMd(gameId, direction);
    const chapter = h.workspace.createChapter(gameId, { kind: 'mainline' });

    assert.equal(storyAgent.buildSystemPrompt(), h.storyAgent.buildSystemPrompt());
    const context = storyAgent.buildRuntimeContext({ gameId, chapterId: chapter.id });
    assert.ok(context.includes(direction));
    assert.ok(!context.includes(legacyTone));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Flow lifecycle: StoryAgent sees only single active node, advances via advance_flow_node, triggers FlowObserver on timeout (keep vs redesign_flow), and feeds FLOW_SUMMARY.md into PlotObserver on archive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-flow-test-'));
  try {
    const h = createMockHarness(tmpDir);
    const flowDesigner = new FlowDesignerAgent(() => h.hostRuntime);
    const flowObserver = new FlowObserverAgent(() => h.hostRuntime, () => flowDesigner);
    const timeoutTriggers: { gameId: string; chapterId: string; sessionId?: string }[] = [];
    h.hostRuntime.scheduleFlowObserverTimeout = (params: {
      gameId: string;
      chapterId: string;
      sessionId?: string;
    }) => {
      timeoutTriggers.push(params);
    };

    h.workspace.createGame({ gameId: 'g-flow', title: '海雾钟表铺' });
    writeFileAtomic(path.join(h.workspace.worldDir('g-flow'), 'WORLD.md'), '# 海雾钟表铺\n\n海边小镇。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-flow'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 林深\n---\n\n钟表匠。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g-flow'), 'OPENING.md'), '# 开篇情境\n\n雨夜修表。\n');
    const { chapter } = h.workspace.confirmCoCreation('g-flow');
    h.workspace.upsertSubject('g-flow', {
      id: 'char-arthur',
      name: '阿瑟',
      kind: 'individual',
      knownFacts: '隔壁老修表匠',
    });

    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g-flow',
      chapterId: chapter.id,
    });
    const session = h.agentsMap.get(sessionId)!.session;

    const appendCompletedTurn = (
      sess: any,
      turnNo: number,
      userText: string,
      assistantMsgId: string,
      assistantText: string,
    ) => {
      sess.append('turn/start', { turn: turnNo });
      sess.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } as any }),
        { surfaceOp: 'append' },
      );
      sess.append(
        'assistant/message',
        {
          turn: turnNo,
          message: {
            id: assistantMsgId,
            role: 'assistant',
            content: [{ type: 'text', text: assistantText }],
          },
        },
        { surfaceOp: 'append' },
      );
      sess.append('turn/end', { turn: turnNo, reason: { kind: 'completed' } });
    };

    // Seed initial flow with 2 nodes: node-1 (maxTurns: 2), node-2 (maxTurns: 3)
    h.workspace.writeFlowProposal('g-flow', 'rev-init', {
      emotionalComparison: 'HIDDEN_EMOTIONAL_ARC_991：从平静修表转向神秘访客带来的好奇感',
      logicalComparison: 'HIDDEN_LOGICAL_ARC_992：由巡夜老周引路敲门再到学姐苏瑾现身',
      nodes: [
        {
          id: 'node-1',
          maxTurns: 2,
          ownerNames: ['林深', '阿瑟'],
          summary: 'FIRST_NODE_MILESTONE：阿瑟指着窗外海雾提到码头刚靠岸了一艘外地客船',
        },
        {
          id: 'node-2',
          maxTurns: 3,
          ownerNames: ['林深', '苏瑾'],
          summary: 'FUTURE_SECRET_NODE_2：远道修钟师苏瑾携古董八音盒推门而入',
        },
      ],
    });
    h.workspace.promoteFlowProposal('g-flow', chapter.id, 'rev-init', {
      wish: 'RAW_PLAYER_WISH_993：希望远道修钟师苏瑾带着古董八音盒登场',
      wishStartSeq: 0,
      lastDesignSeq: 0,
    });

    // 1. Single-node blind visibility: StoryAgent sees ONLY node-1, NEVER node-2 or raw wish/comparisons
    const ctxNode1 = h.storyAgent.buildRuntimeContext({
      gameId: 'g-flow',
      chapterId: chapter.id,
      sessionId,
    });
    assert.match(ctxNode1, /FIRST_NODE_MILESTONE/);
    assert.doesNotMatch(ctxNode1, /FUTURE_SECRET_NODE_2/);
    assert.doesNotMatch(ctxNode1, /RAW_PLAYER_WISH_993/);
    assert.doesNotMatch(ctxNode1, /HIDDEN_EMOTIONAL_ARC_991/);
    assert.doesNotMatch(ctxNode1, /HIDDEN_LOGICAL_ARC_992/);
    assert.doesNotMatch(ctxNode1, /node-1|node-2|FLOW\.md/);

    // 2. Two player turns without calling `advance_flow_node` -> counter reaches maxTurns (2) -> triggers timeout!
    appendCompletedTurn(session, 1, '我低头继续给怀表上发条。', 'm-f1', '阿瑟在一旁安静看着你擦拭齿轮。');
    assert.equal(h.workspace.readChapterFlow('g-flow', chapter.id)?.turnCounter, 1);
    assert.equal(timeoutTriggers.length, 0);

    appendCompletedTurn(session, 2, '我顺手泡了一壶热红茶递给阿瑟。', 'm-f2', '阿瑟双手接过茶杯道了声谢。');
    assert.equal(h.workspace.readChapterFlow('g-flow', chapter.id)?.turnCounter, 2);
    assert.equal(timeoutTriggers.length, 1);
    assert.equal(timeoutTriggers[0]!.chapterId, chapter.id);

    // 3. Validate FlowObserver directory checks (rejects empty or metadata-leaking FLOW_SUMMARY.md)
    const flowDir = h.workspace.chapterFlowDir('g-flow', chapter.id);
    assert.match(validateFlowObserverDirectory(flowDir) ?? '', /不能为空/);
    h.workspace.writeChapterFlowSummary(
      'g-flow',
      chapter.id,
      '# 本章心愿流向观察总结\n\n参考 FLOW.md 与 node-1，置信度: 0.85。\n',
    );
    assert.match(validateFlowObserverDirectory(flowDir) ?? '', /不得暴露内部文件名/);

    // 4. FlowObserver Decision ① (`keep_current_node`): registers in Story's subagent/catalog via `startActivation(..., { delivery: 'caller' })`
    const origStartActivation = h.ctx.subagents.startActivation;
    const subagentStartsBeforeFlow = h.subagentStarts.length;
    h.ctx.subagents.startActivation = async (spec: any) => {
      const started = await origStartActivation(spec);
      if (spec.agentPreset === 'tarven-flow-observer') {
        writeFileAtomic(
          path.join(spec.cwd, 'FLOW_SUMMARY.md'),
          '# 本章心愿流向观察总结\n\n- 玩家正沉浸于与阿瑟的泡茶日常互动，并不排斥码头来客话题，只是偏好慢节奏铺垫。\n',
        );
      }
      return started;
    };

    const obsRes1 = await flowObserver.observeTimeout({
      gameId: 'g-flow',
      chapterId: chapter.id,
      parentSessionId: sessionId,
      turnsSinceWish: extractChapterTranscript(session.snapshotEvents()),
      latestSeq: 8,
    });
    assert.equal(h.subagentStarts.length, subagentStartsBeforeFlow + 1, 'FlowObserver must register via startActivation for DSH UI visibility');
    assert.equal(h.subagentStarts.at(-1).agentPreset, 'tarven-flow-observer');
    assert.equal(h.subagentStarts.at(-1).delivery, 'caller');
    assert.equal(h.subagentStarts.at(-1).parent, h.agentsMap.get(sessionId));
    assert.equal(obsRes1.decision, 'keep_current_node');
    assert.equal(obsRes1.flow?.currentNodeIndex, 0);
    assert.equal(obsRes1.flow?.turnCounter, 0);
    assert.equal(obsRes1.flow?.designVersion, 1);

    // 5. FlowObserver Decision ② (`redesign_flow`): calls `redesign_flow` tool -> invokes FlowDesigner, replaces nodes!
    const redesignTool = flowObserver.extraTools(h.ctx).find((t) => t.name === 'redesign_flow')!;
    assert.ok(redesignTool);

    const subagentStartsBeforeRedesign = h.subagentStarts.length;
    h.ctx.subagents.startActivation = async (spec: any) => {
      const started = await origStartActivation(spec);
      let pendingWork: Promise<void> = Promise.resolve();
      if (spec.agentPreset === 'tarven-flow-observer') {
        writeFileAtomic(
          path.join(spec.cwd, 'FLOW_SUMMARY.md'),
          '# 本章心愿流向观察总结\n\n- 玩家更关注店内的旧钟表图纸，偏离了码头客船切入点，适合改为借图纸线索引出修钟师苏瑾。\n',
        );
        const mockObserverAgent = {
          id: started.childId,
          session: { header: { cwd: spec.cwd, parentSession: spec.parent?.id } },
        };
        pendingWork = (redesignTool as any)
          .execute(
            { guidance: '顺应玩家泡茶看图纸的节奏，直接由阿瑟认出图纸出自苏瑾之手' },
            { agent: mockObserverAgent },
          )
          .then(() => undefined);
      } else if (spec.agentPreset === 'tarven-flow') {
        // Verify FlowDesigner receives the observer summary!
        const promptText = (spec.prompt ?? []).map((b: any) => b.text ?? '').join('\n');
        assert.match(promptText, /偏离了码头客船切入点/);
        writeFileAtomic(
          path.join(spec.cwd, 'PROPOSAL.md'),
          `# 剧情流向节点方案

## 剧情情绪比较

- 顺应室内品茶看图的温和节奏，自然引出对图纸作者的好奇

## 剧情逻辑比较

- 阿瑟认出桌上图纸字迹属于老友苏瑾，话音刚落门外传来叩门声

## 节点序列

### [node-1] maxTurns: 3 | owners: 林深, 阿瑟

REDESIGNED_NODE_1：阿瑟喝茶时瞥见柜台图纸，认出是修钟师苏瑾的手笔

### [node-2] maxTurns: 2 | owners: 林深, 苏瑾

REDESIGNED_NODE_2：苏瑾恰好循着旧址找来钟表铺，向林深出示八音盒机芯
`,
        );
      }
      return {
        ...started,
        result: pendingWork.then(() => started.result),
      };
    };

    const obsRes2 = await flowObserver.observeTimeout({
      gameId: 'g-flow',
      chapterId: chapter.id,
      parentSessionId: sessionId,
      turnsSinceWish: extractChapterTranscript(session.snapshotEvents()),
      latestSeq: 10,
    });
    const redesignStarts = h.subagentStarts.slice(subagentStartsBeforeRedesign);
    assert.equal(redesignStarts.length, 2, 'Both FlowObserver and FlowDesigner must register via startActivation for DSH UI visibility');
    assert.deepEqual(
      redesignStarts.map((s) => ({ preset: s.agentPreset, delivery: s.delivery })),
      [
        { preset: 'tarven-flow-observer', delivery: 'caller' },
        { preset: 'tarven-flow', delivery: 'caller' },
      ],
    );
    assert.equal(obsRes2.decision, 'redesign_flow');
    assert.equal(obsRes2.flow?.designVersion, 2);
    assert.equal(obsRes2.flow?.currentNodeIndex, 0);
    assert.equal(obsRes2.flow?.turnCounter, 0);

    // StoryAgent now sees REDESIGNED_NODE_1 (and NOT REDESIGNED_NODE_2)
    const ctxAfterRedesign = h.storyAgent.buildRuntimeContext({
      gameId: 'g-flow',
      chapterId: chapter.id,
      sessionId,
    });
    assert.match(ctxAfterRedesign, /REDESIGNED_NODE_1/);
    assert.doesNotMatch(ctxAfterRedesign, /REDESIGNED_NODE_2/);
    assert.doesNotMatch(ctxAfterRedesign, /FIRST_NODE_MILESTONE/);

    // 6. StoryAgent reaches REDESIGNED_NODE_1 and calls `advance_flow_node` during Turn 3
    const advanceTool = h.storyAgent.extraTools(h.ctx).find((t) => t.name === 'advance_flow_node')!;
    assert.ok(advanceTool);

    session.append('turn/start', { turn: 3 });
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '我把柜台上的图纸推给阿瑟看。' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    session.append('tool/call', { callId: 'call-adv-1', name: 'advance_flow_node' });
    const advJson1 = JSON.parse(
      await (advanceTool as any).execute(
        { reachedSummary: '阿瑟认出了苏瑾的图纸字迹' },
        { agent: h.agentsMap.get(sessionId) },
      ),
    );
    assert.equal(advJson1.status, 'advanced');
    assert.match(advJson1.nextNode.summary, /REDESIGNED_NODE_2/);
    session.append(
      'assistant/message',
      {
        turn: 3,
        message: {
          id: 'm-f3',
          role: 'assistant',
          content: [{ type: 'text', text: '阿瑟端详图纸，认出这是苏瑾的字迹，恰在此时门环轻响。' }],
        },
      },
      { surfaceOp: 'append' },
    );
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });

    // Because `advance_flow_node` was called in Turn 3, `turnCounter` for REDESIGNED_NODE_2 remains 0!
    const flowAfterAdv1 = h.workspace.readChapterFlow('g-flow', chapter.id)!;
    assert.equal(flowAfterAdv1.currentNodeIndex, 1);
    assert.equal(flowAfterAdv1.turnCounter, 0);

    // StoryAgent calls `advance_flow_node` again when REDESIGNED_NODE_2 is reached -> completes flow!
    const advJson2 = JSON.parse(
      await (advanceTool as any).execute({}, { agent: h.agentsMap.get(sessionId) }),
    );
    assert.equal(advJson2.status, 'completed');
    assert.equal(h.workspace.readChapterFlow('g-flow', chapter.id)?.status, 'completed');

    // 7. Archive chapter -> confirmArchive automatically feeds FLOW_SUMMARY.md into PlotObserver (`flow_archive`)!
    h.ctx.subagents.startActivation = origStartActivation;
    const openedArchive = await h.archiveAgent.openOrResumeArchiveSession({
      gameId: 'g-flow',
      chapterId: chapter.id,
      parentSessionId: sessionId,
    });
    const source = h.workspace.readChapterSource('g-flow', chapter.id);
    h.workspace.writeArchiveDraft('g-flow', chapter.id, {
      sourceId: source.id,
      continuation: '苏瑾带着八音盒在钟表铺落座。',
      events: [
        {
          id: 'evt-1',
          chapterId: chapter.id,
          text: '林深与阿瑟品茶查看苏瑾的图纸。',
          ownerIds: ['protagonist', 'char-arthur'],
          sourceRanges: [{ startLine: 1, endLine: source.lineCount }],
        },
      ],
      subjects: [],
      eventTransfers: [],
      changes: [],
    });

    const feedbackCountBefore = h.processedFeedbacks.length;
    const archivedChapter = await h.archiveAgent.confirmArchive({
      gameId: 'g-flow',
      chapterId: chapter.id,
    });
    assert.equal(archivedChapter.status, 'archived');
    assert.equal(h.processedFeedbacks.length, feedbackCountBefore + 1);
    const flowArchiveFb = h.processedFeedbacks.at(-1)!;
    assert.equal(flowArchiveFb.domain, 'plot');
    assert.equal(flowArchiveFb.payload.uiEntry, 'flow_archive');
    assert.match(String(flowArchiveFb.payload.freeText), /偏离了码头客船切入点/);
    assert.ok(openedArchive.summarySessionId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StoryAgent blocks subagent-settled/agent-message leaks in pre-step and pulls @D0 direction/cue/ephemeral micro-anchor without mutating session logs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-isolation-d0-test-'));
  try {
    const h = createMockHarness(tmpDir);
    let microAnchor: string | undefined;
    const playerInputs: any[] = [];
    const agentOutputs: any[] = [];
    h.hostRuntime.peekStoryMicroAnchor = () => microAnchor;
    h.hostRuntime.clearStoryMicroAnchor = () => {
      microAnchor = undefined;
    };
    h.hostRuntime.onPlayerInput = (params) => {
      playerInputs.push(params);
    };
    h.hostRuntime.onAgentOutput = (params) => {
      agentOutputs.push(params);
    };

    h.workspace.createGame({ gameId: 'g-iso-d0', title: '盐港车站' });
    writeFileAtomic(path.join(h.workspace.worldDir('g-iso-d0'), 'WORLD.md'), '# 盐港车站\n\n海边终点站。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-iso-d0'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 沈舟\n---\n\n站台售票员。\n',
    );
    writeFileAtomic(path.join(h.workspace.worldDir('g-iso-d0'), 'OPENING.md'), '# 开篇情境\n\n末班车进站。\n');
    const { chapter } = h.workspace.confirmCoCreation('g-iso-d0');

    const { sessionId } = await h.storyAgent.ensureChapterSession({
      gameId: 'g-iso-d0',
      chapterId: chapter.id,
    });
    const mockAgent = h.agentsMap.get(sessionId)!;

    // 1. Subagent message isolation: `isBlockedSubagentMessage` & `agent/pre-step` filter/reject
    const leakedSettlement = {
      role: 'user',
      content: [{ type: 'text', text: '[subagent settled]' }],
      source: { kind: 'subagent-settled', childId: 'sub-ghost' },
    };
    const leakedAgentMsg = {
      role: 'user',
      content: [{ type: 'text', text: '[agent msg]' }],
      source: { kind: 'agent-message', from: 'sub-ghost' },
    };
    const normalUserMsg = {
      role: 'user',
      content: [{ type: 'text', text: '我走到站台边看时刻表。' }],
      source: { kind: 'user' },
    };

    assert.equal(isBlockedSubagentMessage(leakedSettlement), true);
    assert.equal(isBlockedSubagentMessage(leakedAgentMsg), true);
    assert.equal(isBlockedSubagentMessage(normalUserMsg), false);

    assert.ok(mockAgent.preStepListeners.length > 0);
    const preStep = mockAgent.preStepListeners[0]!;

    const runtimeContextMsg = {
      role: 'user',
      content: [{ type: 'text', text: '<runtime-context>updated</runtime-context>' }],
      source: { kind: 'runtime-context' },
    };

    // 1a. Pure subagent-settled batch is rejected before reaching model (even when next() appends runtime-context!)
    const pureLeakRes = await preStep(
      {},
      async () => ({ kind: 'enter', messages: [leakedSettlement] }),
    );
    assert.equal(pureLeakRes.kind, 'reject');
    assert.equal(playerInputs.length, 0);

    let nextCalledOnFastReject = false;
    const step1FastRejectRes = await preStep(
      { step: 1, messages: [leakedSettlement] },
      async () => {
        nextCalledOnFastReject = true;
        return { kind: 'enter', messages: [leakedSettlement, runtimeContextMsg] };
      },
    );
    assert.equal(step1FastRejectRes.kind, 'reject');
    assert.equal(nextCalledOnFastReject, false, 'Step 1 pure subagent-settled must fast-reject before next()');

    const step1WithRuntimeCtxRes = await preStep(
      {},
      async () => ({ kind: 'enter', messages: [leakedSettlement, runtimeContextMsg] }),
    );
    assert.equal(
      step1WithRuntimeCtxRes.kind,
      'reject',
      'Subagent-settled + runtime-context alone must STILL reject and never trigger Story generation',
    );

    // 1b. Mid-turn step > 1 stray subagent-settled steer drops all messages cleanly so ending turn finishes as `completed`
    const step2StraySteerRes = await preStep(
      { step: 2, messages: [leakedSettlement] },
      async () => ({ kind: 'enter', messages: [leakedSettlement, runtimeContextMsg] }),
    );
    assert.equal(step2StraySteerRes.kind, 'enter');
    assert.deepEqual(step2StraySteerRes.messages, []);
    assert.equal(playerInputs.length, 0);

    // 1c. Mixed batch strips leaked messages, keeps normal player message, and triggers `onPlayerInput`
    const mixedRes = await preStep(
      { step: 1, messages: [leakedAgentMsg, normalUserMsg] },
      async () => ({ kind: 'enter', messages: [leakedAgentMsg, normalUserMsg, runtimeContextMsg] }),
    );
    assert.equal(mixedRes.kind, 'enter');
    assert.equal(mixedRes.messages.some((m: any) => isBlockedSubagentMessage(m)), false);
    assert.equal(mixedRes.messages.includes(normalUserMsg), true);
    assert.equal(mixedRes.messages.includes(runtimeContextMsg), true);
    assert.equal(playerInputs.length, 1);
    assert.match(playerInputs[0].playerInput, /时刻表/);

    // 2. `@D0` tail pull slot + stage cue TTL (NOT consumed by `buildRuntimeContext`, consumed once on `turn/end`) + ephemeral micro-anchor
    h.workspace.writeChapterDirection('g-iso-d0', chapter.id, {
      chapterLead: '沈舟',
      leadAction: 'set',
      relationshipArc: '围绕未领走的棕色皮箱展开试探',
      curiosityHook: '候车室即将落锁，失主仍未现身',
      selfActualization: '主角凭细心核对发现灯塔维修站线索',
      freshnessNote: '首章引入物件线索',
      directionBrief: '确认末班车未领走的棕色皮箱归属',
    });
    h.workspace.writeDirectionChannelState('g-iso-d0', chapter.id, {
      lastWakeSeq: 0,
      lastWakeTurn: 0,
      wakeCount: 1,
      activeCue: {
        cue: '让站台广播先提醒距关站还有十分钟',
        remainingTurns: 2,
        setAt: new Date().toISOString(),
      },
    });
    microAnchor = '本轮避免反复铺陈环境，直接推进皮箱线索。';

    const ctx1 = h.storyAgent.buildRuntimeContext({ gameId: 'g-iso-d0', chapterId: chapter.id, sessionId });
    const ctx2 = h.storyAgent.buildRuntimeContext({ gameId: 'g-iso-d0', chapterId: chapter.id, sessionId });
    assert.match(ctx1, /沈舟/);
    assert.match(ctx1, /让站台广播先提醒距关站还有十分钟/);
    assert.match(ctx1, /\[本轮纠偏\] 本轮避免反复铺陈环境，直接推进皮箱线索。/);
    // Calling `buildRuntimeContext` multiple times in one turn must NOT consume stageCue TTL or clear microAnchor
    assert.equal(ctx2, ctx1);
    assert.equal(h.workspace.readDirectionChannelState('g-iso-d0', chapter.id).activeCue?.remainingTurns, 2);
    assert.equal(microAnchor, '本轮避免反复铺陈环境，直接推进皮箱线索。');
    // Neither direction filenames nor internal ids leak into Story context
    assert.doesNotMatch(ctx1, /CHAPTER_DIRECTION|CHANNEL_STATE|ARC_LEDGER/);

    // Complete 1 turn -> consumes 1 turn of stageCue TTL (2 -> 1), clears ephemeral microAnchor, fires `onAgentOutput`
    const eventCountBeforeTurn = mockAgent.session.snapshotEvents().length;
    mockAgent.session.append('turn/start', { turn: 1 });
    mockAgent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '我走到站台边看时刻表。' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    mockAgent.session.append(
      'assistant/message',
      {
        turn: 1,
        message: {
          id: 'm-iso-1',
          role: 'assistant',
          content: [{ type: 'text', text: '广播响起关站提醒，检票口长椅旁孤零零放着一只棕色旧皮箱。' }],
        },
      },
      { surfaceOp: 'append' },
    );
    mockAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    assert.equal(h.workspace.readDirectionChannelState('g-iso-d0', chapter.id).activeCue?.remainingTurns, 1);
    assert.equal(microAnchor, undefined);
    assert.equal(agentOutputs.length, 1);
    assert.match(agentOutputs[0].assistantText, /棕色旧皮箱/);
    // Ephemeral micro-anchor was NEVER written to StoryAgent's persistent session event log
    const loggedJson = JSON.stringify(mockAgent.session.snapshotEvents().slice(eventCountBeforeTurn));
    assert.doesNotMatch(loggedJson, /本轮纠偏|避免反复铺陈环境/);

    // Complete 2nd turn -> stageCue TTL drops 1 -> 0 and clears from CHANNEL_STATE.json
    mockAgent.session.append('turn/start', { turn: 2 });
    mockAgent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: '我走近长椅查看皮箱挂牌。' }], source: { kind: 'user' } as any }),
      { surfaceOp: 'append' },
    );
    mockAgent.session.append(
      'assistant/message',
      {
        turn: 2,
        message: {
          id: 'm-iso-2',
          role: 'assistant',
          content: [{ type: 'text', text: '挂牌上写着寄往灯塔维修站的地址。' }],
        },
      },
      { surfaceOp: 'append' },
    );
    mockAgent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    assert.equal(h.workspace.readDirectionChannelState('g-iso-d0', chapter.id).activeCue, undefined);

    // 3. Compact XML Story prompt enforces anti-padding & unexpected-persona integration
    const sysPrompt = h.storyAgent.buildSystemPrompt();
    assert.match(sysPrompt, /<role>/);
    assert.match(sysPrompt, /<rules>/);
    assert.match(sysPrompt, /反注水|不灌水|推进事态/);
    assert.match(sysPrompt, /design_character/);
    assert.match(sysPrompt, /拿到意外的|反常融入/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
