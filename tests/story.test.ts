import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  BUILTIN_WORKSPACE_TOOL_NAMES,
  resolveAgentTone,
  resolveCoCreationScene,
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
import {
  CHAT_SCENE_PRESETS,
  SUBJECT_KINDS,
  TONE_PRESETS,
  TONE_ROLES,
  findChatScenePreset,
  findTonePreset,
  resolveChatScenePrompt,
  resolveTonePrompt,
  type ConsultationReviewRow,
  type ToneRoutes,
} from '../src/ui/remote.ts';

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

    assert.equal(h.coCreationAgent.role, 'coCreation');
    assert.equal(h.coCreationAgent.useBuiltinWorkspaceTools, true);
    assert.equal(h.coCreationAgent.sandboxMode, 'workspace-write');

    const extraTools = h.coCreationAgent.extraTools(h.ctx);
    assert.deepEqual(extraTools.map((t) => t.name), ['complete_co_creation']);

    const prompt = h.coCreationAgent.buildSystemPrompt();
    assert.doesNotMatch(prompt, /save_co_creation_draft/);
    assert.match(prompt, /WORLD\.md/);
    assert.match(prompt, /PROTAGONIST\.md/);
    assert.match(prompt, /不做长线规划与伏笔/);

    const { sessionId } = await h.coCreationAgent.createCoCreationSession({ gameId: 'g-co' });
    const reused = await h.coCreationAgent.createCoCreationSession({ gameId: 'g-co' });
    assert.equal(reused.sessionId, sessionId);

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

    // Agent writes Markdown files directly in world/ cwd
    writeFileAtomic(path.join(h.workspace.worldDir('g-co'), 'WORLD.md'), '# 海角书屋\n\n临海小镇的慢节奏日常。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-co'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 苏砚\n---\n\n# 苏砚\n\n经营旧书屋的青年。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-co'), 'OPENING.md'),
      '# 开篇情境\n\n雨后初晴，苏砚正在擦拭橱窗。\n',
    );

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
      identity: '渡口茶摊摊主',
      appearance: '青布围裙，束发利落',
      personality: '爽朗健谈',
      affiliations: [],
      content: '',
      candidateKeywords: [],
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
      { worldContext: '渡口来客', roleInStory: '旅人' } as any,
      { agent, callId: 'c-1', signal: new AbortController().signal } as any,
    );
    assert.equal(h.characterReviewCalls.length, 1);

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
          { worldContext: '茶摊', roleInStory: '新客' } as any,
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
      identity: '熟悉后山兽道的本地猎手',
      appearance: '挂着野猪牙护身符',
      personality: '健谈精明',
      affiliations: [],
      content: '',
      candidateKeywords: [],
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
      identity: '草药铺学徒',
      appearance: '麻布围裙沾着晒干薄荷叶',
      personality: '慢热稳重',
      affiliations: [],
      content: '',
      candidateKeywords: [],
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
    assert.match(storySys, /去文风的直白结构化设定底稿（以词汇与短句呈现）/);
    assert.match(storySys, /严禁照搬设定底稿的词条体或简短措辞/);
    assert.match(storySys, /完全依据玩家的「文笔\/文风」偏好/);
    assert.doesNotMatch(storySys, /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体/i);

    // 2. StoryAgent delegation & entity-reading tools forbid passing writing-style directives to Designers
    const toolsByName = new Map(h.storyAgent.extraTools(h.ctx).map((t) => [t.name, t]));
    const designCharTool = toolsByName.get('design_character')!;
    const consultSceneTool = toolsByName.get('consult_scene')!;
    const enterSceneTool = toolsByName.get('enter_scene')!;
    const readEntityTool = toolsByName.get('read_entity')!;

    assert.match(designCharTool.description, /去文风的结构化人物设定提案/);
    assert.match(designCharTool.description, /严禁夹带文风或文笔要求/);
    for (const key of ['worldContext', 'roleInStory', 'constraints']) {
      const desc = String(
        (designCharTool.parameters as any).properties?.[key]?.description ??
          (designCharTool.parameters as any)[key]?.description ??
          '',
      );
      assert.match(desc, /严禁传入文风/, `design_character.${key} must forbid passing writing style`);
    }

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

test('Tone presets, resolveAgentTone, and CoCreationAgent/StoryAgent tone property & boundary guardrails work cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-story-tone-test-'));
  try {
    // 1. Validate `src/tones.ts` preset catalog & helpers
    assert.deepEqual(Object.keys(TONE_ROLES), ['coCreation', 'story']);
    assert.equal(TONE_PRESETS.length >= 20, true);

    const seenIds = new Set<string>();
    const seenLabels = new Set<string>();
    const categories = new Set<string>();
    for (const preset of TONE_PRESETS) {
      assert.equal(seenIds.has(preset.id), false, `duplicate preset id: ${preset.id}`);
      assert.equal(seenLabels.has(preset.label), false, `duplicate preset label: ${preset.label}`);
      seenIds.add(preset.id);
      seenLabels.add(preset.label);
      categories.add(preset.category);

      // Every preset prompt MUST be a concise single-line directive without newlines or internal leaks
      assert.equal(/[\r\n]/.test(preset.prompt), false, `${preset.id} prompt must be single-line`);
      const len = [...preset.prompt].length;
      assert.equal(len >= 18 && len <= 55, true, `${preset.id} prompt length (${len}) must stay concise`);
      assert.doesNotMatch(
        preset.prompt,
        /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体|PROFILE\.md|DIRECTION\.md/i,
      );
    }
    assert.equal(categories.size >= 5, true);

    // Helper resolution: blank -> '', preset id -> preset.prompt, custom string -> single-line normalized
    assert.equal(findTonePreset(''), undefined);
    assert.equal(findTonePreset('  gentle-older-sister  ')?.label, '温柔年上姐姐');
    assert.equal(resolveTonePrompt(undefined), '');
    assert.equal(resolveTonePrompt('   \n  '), '');
    assert.equal(
      resolveTonePrompt('gentle-older-sister'),
      findTonePreset('gentle-older-sister')!.prompt,
    );
    assert.equal(
      resolveTonePrompt('  语气松弛风趣，\n  像多年酒友般自然接话。  '),
      '语气松弛风趣， 像多年酒友般自然接话。',
    );

    // 2. `resolveAgentTone` supports both `.get()` volatile config accessor, plain object, and explicit instance override
    let liveTones: ToneRoutes = {
      coCreation: 'gentle-older-sister',
      story: '语气冷硬简练，像雨夜老侦探般低沉叙述。',
    };
    const configWithGetter = {
      tones: { get: () => liveTones },
    };
    assert.equal(
      resolveAgentTone(configWithGetter, 'coCreation'),
      findTonePreset('gentle-older-sister')!.prompt,
    );
    assert.equal(resolveAgentTone(configWithGetter, 'story'), '语气冷硬简练，像雨夜老侦探般低沉叙述。');
    assert.equal(
      resolveAgentTone({ tones: { story: 'teahouse-storyteller' } }, 'story'),
      findTonePreset('teahouse-storyteller')!.prompt,
    );
    // Explicit instance `tone` override (`!== undefined`, including empty string '') takes precedence over config
    assert.equal(
      resolveAgentTone(configWithGetter, 'story', 'sly-fox-partner'),
      findTonePreset('sly-fox-partner')!.prompt,
    );
    assert.equal(resolveAgentTone(configWithGetter, 'story', ''), '');

    // 3. `CoCreationAgent` & `StoryAgent` dynamic config wiring, instance `tone` property, and strict boundary guardrails
    const h = createMockHarness(tmpDir);
    const runtimeRef = (): TarvenHostRuntime => ({
      ...h.coCreationAgent['runtime'](),
      config: {
        observerTimeoutMs: 600_000,
        workspaceDirectory: tmpDir,
        personaCapsDirectory: path.join(tmpDir, 'caps'),
        models: { get: () => ({}) },
        tones: { get: () => liveTones },
      },
    });

    const coAgent = new CoCreationAgent(runtimeRef);
    const stAgent = new StoryAgent(runtimeRef);

    // Configured tones inject concise Tone block + strict isolation guardrails
    const coPromptWithPreset = coAgent.buildSystemPrompt();
    assert.match(coPromptWithPreset, /引导语气（Tone）/);
    assert.ok(coPromptWithPreset.includes(findTonePreset('gentle-older-sister')!.prompt));
    assert.match(
      coPromptWithPreset,
      /严禁将引导者自身人设或口吻写入 `WORLD\.md`、`PROTAGONIST\.md`、`OPENING\.md`、`DIRECTION\.md` 或 `subjects\/\*\.md`/,
    );
    assert.match(coPromptWithPreset, /不得替玩家做任何设定决定/);

    const storyPromptWithCustom = stAgent.buildSystemPrompt();
    assert.match(storyPromptWithCustom, /叙述者口吻（Tone）/);
    assert.match(storyPromptWithCustom, /语气冷硬简练，像雨夜老侦探般低沉叙述。/);
    assert.match(storyPromptWithCustom, /若与玩家明确提出的本篇文风要求冲突，以玩家要求为准/);
    assert.match(storyPromptWithCustom, /调用 `design_character` 与 `consult_scene` 时严禁将该语气或任何文风要求传入参数/);

    // Instance `tone` property & constructor option override config, and `''` cleanly suppresses Tone block
    coAgent.tone = 'deadpan-roaster';
    assert.ok(coAgent.buildSystemPrompt().includes(findTonePreset('deadpan-roaster')!.prompt));
    coAgent.tone = '';
    assert.doesNotMatch(coAgent.buildSystemPrompt(), /引导语气（Tone）/);

    const ctorOverrideStory = new StoryAgent(runtimeRef, { tone: 'lovecraftian-keeper' });
    assert.ok(ctorOverrideStory.buildSystemPrompt().includes(findTonePreset('lovecraftian-keeper')!.prompt));

    // Clearing config when `instance.tone === undefined` removes Tone block cleanly
    liveTones = {};
    assert.doesNotMatch(stAgent.buildSystemPrompt(), /叙述者口吻（Tone）/);

    // Every built-in preset injected into `StoryAgent` and `CoCreationAgent` preserves zero forbidden meta-ontology / observer leaks
    for (const preset of TONE_PRESETS) {
      stAgent.tone = preset.id;
      const rendered = stAgent.buildSystemPrompt();
      assert.ok(rendered.includes(preset.prompt));
      assert.doesNotMatch(
        rendered,
        /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体|PROFILE\.md|HYPOTHESES\.md/i,
      );

      coAgent.tone = preset.id;
      const coRendered = coAgent.buildSystemPrompt();
      assert.ok(coRendered.includes(preset.prompt));
      assert.ok(coRendered.includes(preset.personaHint));
      assert.ok(coRendered.includes(preset.roleIdentity));
      assert.ok(coRendered.includes(preset.playerAddress));
      // StoryAgent must NOT receive co-creation roleIdentity or playerAddress appellations
      assert.equal(
        rendered.includes(preset.playerAddress),
        false,
        `StoryAgent must not inject playerAddress for ${preset.id}`,
      );
      assert.doesNotMatch(
        coRendered,
        /Root|Owner|ownerId|ownerIds|群体意志|神秘意志|主导意志|归属主体|PROFILE\.md|HYPOTHESES\.md/i,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CoCreationAgent uses concise XML dual-register sandboxing, Role+Appellation merge, orthogonal ChatScene, and @D0 runtime voice lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-cocreator-d0-test-'));
  try {
    const h = createMockHarness(tmpDir);
    h.workspace.createGame({ gameId: 'g-d0', title: '未命名篇章' });

    // 1. Default neutral prompt stays concise (< 1150 chars), compartmentalizes <silent_files> vs <live_voice>,
    //    guards unnamed H1 (`# 待确认主角`), forbids `world/` double prefix & `bash`, and blocks reverse style bleed
    const neutralSys = h.coCreationAgent.buildSystemPrompt();
    assert.ok([...neutralSys].length <= 1150, `neutral prompt too long: ${[...neutralSys].length}`);
    assert.match(neutralSys, /<role>[\s\S]*<\/role>/);
    assert.match(neutralSys, /<silent_files>[\s\S]*<\/silent_files>/);
    assert.match(neutralSys, /<live_voice>[\s\S]*<\/live_voice>/);
    assert.match(neutralSys, /禁加 `world\/` 前缀/);
    assert.match(neutralSys, /禁调 bash/);
    assert.match(neutralSys, /# 待确认主角/);
    assert.match(neutralSys, /勿写成景物白描/);
    assert.match(neutralSys, /正文文风仅归 `DIRECTION\.md`，绝不改变你此刻聊天口吻/);
    assert.match(neutralSys, /绝不提文件名\/目录/);
    for (const kind of SUBJECT_KINDS) {
      assert.ok(neutralSys.includes(kind), `expected SUBJECT_KINDS entry "${kind}" in CoCreationAgent prompt`);
    }
    assert.doesNotMatch(neutralSys, /\bmythic\b/i);

    // 2. Preset tone merges `roleIdentity` + `playerAddress` + `prompt` directly into `<role>` within concise budget
    h.coCreationAgent.tone = 'gentle-older-sister';
    const sisterSys = h.coCreationAgent.buildSystemPrompt();
    assert.ok([...sisterSys].length <= 1300, `toned prompt too long: ${[...sisterSys].length}`);
    assert.ok(sisterSys.includes(findTonePreset('gentle-older-sister')!.roleIdentity));
    assert.ok(sisterSys.includes(findTonePreset('gentle-older-sister')!.playerAddress));
    assert.match(sisterSys, /弟弟/);
    assert.ok(sisterSys.includes(findTonePreset('gentle-older-sister')!.prompt));
    assert.match(sisterSys, /切忌句句生硬连喊/);

    // Custom free-text tone works without preset lookup and preserves pure demeanor guardrail in @D0
    h.coCreationAgent.tone = '干脆爽利，像老街坊蹲门口唠嗑。';
    const customSys = h.coCreationAgent.buildSystemPrompt();
    assert.match(customSys, /引导语气（Tone）：干脆爽利，像老街坊蹲门口唠嗑。/);
    const customCtx = h.coCreationAgent.buildRuntimeContext({ gameId: 'g-d0' });
    assert.match(customCtx, /仅借说话神态禁自称虚拟身份或编造道具/);

    // 3. `buildRuntimeContext` replaces `.md` form-filling headers with `<co_creation_state>` + `@D0` `[台前发声锁]`
    h.coCreationAgent.tone = 'aloof-master';
    const emptyCtx = h.coCreationAgent.buildRuntimeContext({ gameId: 'g-d0' });
    assert.match(emptyCtx, /<co_creation_state>[\s\S]*<\/co_creation_state>/);
    assert.doesNotMatch(emptyCtx, /当前 WORLD\.md|当前 PROTAGONIST\.md|尚未填写/);
    assert.match(emptyCtx, /世界环境：（待聊）/);
    assert.match(emptyCtx, /主角（姓名：待玩家亲定）：（待聊）/);
    assert.match(emptyCtx, /\[台前发声锁：全程以「清冷高岭师尊/);
    assert.match(emptyCtx, /徒儿/);
    assert.match(emptyCtx, /严禁把自身身份称谓或聊天场景写入设定文档/);
    assert.ok(emptyCtx.includes(findTonePreset('aloof-master')!.prompt));

    // 4. Orthogonal `CHAT_SCENE_PRESETS` & `resolveCoCreationScene` combine cleanly with any Role/Tone
    const requiredSceneIds = ['qq-chat', 'reddit-thread', 'offline-room'];
    for (const id of requiredSceneIds) {
      assert.ok(findChatScenePreset(id), `missing required chat scene preset: ${id}`);
    }
    assert.equal(CHAT_SCENE_PRESETS.length >= 5, true);
    assert.equal(resolveChatScenePrompt(''), '');
    assert.ok(resolveChatScenePrompt('qq-chat').includes(findChatScenePreset('qq-chat')!.traits));
    assert.equal(
      resolveCoCreationScene({ coCreationScene: { get: () => 'reddit-thread' } }),
      resolveChatScenePrompt('reddit-thread'),
    );
    assert.equal(
      resolveCoCreationScene({ coCreationScene: 'reddit-thread' }, 'offline-room'),
      resolveChatScenePrompt('offline-room'),
    );
    assert.equal(resolveCoCreationScene({ coCreationScene: 'reddit-thread' }, ''), '');

    h.coCreationAgent.tone = 'gentle-older-sister';
    h.coCreationAgent.chatScene = 'qq-chat';
    const qqSisterSys = h.coCreationAgent.buildSystemPrompt();
    const qqSisterCtx = h.coCreationAgent.buildRuntimeContext({ gameId: 'g-d0' });
    assert.ok([...qqSisterSys].length <= 1360, `orthogonal Tone+Scene prompt stays concise: ${[...qqSisterSys].length}`);
    assert.match(qqSisterSys, /温柔从容的年上姐姐/);
    assert.match(qqSisterSys, /弟弟/);
    assert.match(qqSisterSys, /QQ\/微信私聊窗口/);
    assert.match(qqSisterSys, /严禁夹带括号或星号神态动作描写/);
    assert.match(qqSisterCtx, /场景为「QQ \/ 微信即时私聊」/);
    assert.match(qqSisterSys, /无论台前聊天多短促随性，有新设定或修改必先完整平实落盘/);
    h.coCreationAgent.chatScene = undefined;

    // Populate workspace files + subject + PROFILE.md and verify live context refresh & readyToStart state
    writeFileAtomic(path.join(h.workspace.worldDir('g-d0'), 'WORLD.md'), '# 停云钟表铺\n\n南方老县城修表铺。\n');
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-d0'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: "沈砚"\n---\n\n# 沈砚\n\n二十出头，手稳。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-d0'), 'OPENING.md'),
      '# 开篇情境\n\n梅雨天午后拆老怀表。\n',
    );
    writeFileAtomic(
      path.join(h.workspace.worldDir('g-d0'), 'DIRECTION.md'),
      '# 本篇故事基调\n\n- 简练白描，不排比煽情。\n',
    );
    h.workspace.upsertSubject('g-d0', {
      id: 'chen-shen',
      name: '陈婶',
      kind: 'individual',
      knownFacts: '隔壁糖水铺老板。',
    });
    writeFileAtomic(
      path.join(h.workspace.playerDir('g-d0'), 'PROFILE.md'),
      '# 阅读偏好画像\n\n偏爱市井慢节奏日常。\n',
    );

    const readyCtx = h.coCreationAgent.buildRuntimeContext({ gameId: 'g-d0' });
    assert.match(readyCtx, /核心设定已写齐，先向玩家确认无误/);
    assert.match(readyCtx, /主角（姓名：沈砚）/);
    assert.match(readyCtx, /已记主体：陈婶\(chen-shen\)/);
    assert.match(readyCtx, /正文文风备忘（仅用于后续章节，勿改变当前引导口吻）：- 简练白描，不排比煽情。/);
    assert.match(readyCtx, /既往阅读偏好参考[\s\S]*偏爱市井慢节奏日常/);
    assert.doesNotMatch(readyCtx, /PROFILE\.md/);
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

    // 4. FlowObserver Decision ① (`keep_current_node`): player is interested, just pacing slowly -> writes summary & resets timer
    const origStartActivation = h.ctx.subagents.startActivation;
    h.ctx.subagents.startActivation = async (spec: any) => {
      if (spec.agentPreset === 'tarven-flow-observer') {
        writeFileAtomic(
          path.join(spec.cwd, 'FLOW_SUMMARY.md'),
          '# 本章心愿流向观察总结\n\n- 玩家正沉浸于与阿瑟的泡茶日常互动，并不排斥码头来客话题，只是偏好慢节奏铺垫。\n',
        );
      }
      return origStartActivation(spec);
    };

    const obsRes1 = await flowObserver.observeTimeout({
      gameId: 'g-flow',
      chapterId: chapter.id,
      parentSessionId: sessionId,
      turnsSinceWish: extractChapterTranscript(session.snapshotEvents()),
      latestSeq: 8,
    });
    assert.equal(obsRes1.decision, 'keep_current_node');
    assert.equal(obsRes1.flow?.currentNodeIndex, 0);
    assert.equal(obsRes1.flow?.turnCounter, 0);
    assert.equal(obsRes1.flow?.designVersion, 1);

    // 5. FlowObserver Decision ② (`redesign_flow`): calls `redesign_flow` tool -> invokes FlowDesigner, replaces nodes!
    const redesignTool = flowObserver.extraTools(h.ctx).find((t) => t.name === 'redesign_flow')!;
    assert.ok(redesignTool);

    h.ctx.subagents.startActivation = async (spec: any) => {
      if (spec.agentPreset === 'tarven-flow-observer') {
        writeFileAtomic(
          path.join(spec.cwd, 'FLOW_SUMMARY.md'),
          '# 本章心愿流向观察总结\n\n- 玩家更关注店内的旧钟表图纸，偏离了码头客船切入点，适合改为借图纸线索引出修钟师苏瑾。\n',
        );
        const obsSub = h.agentsMap.get(spec.childId ?? `sub-obs`) ?? {
          session: { id: 'sub-obs', header: { cwd: spec.cwd, parentSession: sessionId } },
        };
        await (redesignTool as any).execute(
          { guidance: '顺应玩家泡茶看图纸的节奏，直接由阿瑟认出图纸出自苏瑾之手' },
          { agent: obsSub },
        );
      } else if (spec.agentPreset === 'tarven-flow') {
        // Verify FlowDesigner receives the observer summary!
        const promptText = spec.prompt.map((b: any) => b.text).join('\n');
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
      return origStartActivation(spec);
    };

    const obsRes2 = await flowObserver.observeTimeout({
      gameId: 'g-flow',
      chapterId: chapter.id,
      parentSessionId: sessionId,
      turnsSinceWish: extractChapterTranscript(session.snapshotEvents()),
      latestSeq: 10,
    });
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
