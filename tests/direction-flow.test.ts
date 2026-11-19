import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { TarvenHostRuntime } from '../src/agents/base.ts';
import {
  DIRECTION_DESIGNER_PRESET_ID,
  DirectionDesignerAgent,
  FlowDesignerAgent,
  MAX_DIRECTION_WAKES_BEFORE_ROTATION,
  type DirectorWakePacket,
} from '../src/agents/designers/index.ts';
import { FlowObserverAgent } from '../src/agents/observers/flow.ts';
import { GameWorkspace, writeFileAtomic } from '../src/agents/workspace.ts';
import {
  MAX_ARC_LEDGER_CHAPTERS,
  MAX_ARC_LEDGER_ENTRY_CHARS,
  MAX_STAGE_CUE_CHARS,
  MAX_STORY_PULL_BLOCK_CHARS,
  appendArcLedger,
  arcLedgerFilePath,
  buildStoryDirectionPullBlock,
  chapterDirectionFilePath,
  consumeStageCue,
  directionChannelStatePath,
  readArcLedger,
  readChapterDirection,
  readDirectionChannelState,
  readStoryDirectionPullBlock,
  writeChapterDirection,
  writeChapterFlow,
  writeDirectionChannelState,
} from '../src/agents/workspace/flow.ts';

interface MockStandaloneAgent {
  id: string;
  status: 'idle' | 'running';
  session: {
    id: string;
    header: { cwd?: string; origin?: string; agentPreset?: string };
    events: any[];
    append: (type: string, data: any) => void;
    snapshotEvents: () => any[];
  };
  ctx: any;
  followups: string[];
  injects: string[];
  tools: Map<string, any>;
  systemPromptSections: Map<string, () => string>;
  restrictions: any[];
  guards: any[];
  disposed: boolean;
  followup: (msg: any) => void;
  inject: (msg: any) => void;
  whenIdle: () => Promise<void>;
  cancel: () => void;
}

function createDirectionTestHarness(options: {
  workspaceDir: string;
  usePresetRegistry?: boolean;
  onFollowup?: (agent: MockStandaloneAgent, text: string) => Promise<void> | void;
  onFlowCreate?: (spec: { cwd: string; prompt: string; agent: MockStandaloneAgent }) => Promise<void> | void;
}) {
  const workspace = new GameWorkspace(options.workspaceDir);
  const ctx = new Context();
  const emitter = new EventEmitter();
  const liveAgents = new Map<string, MockStandaloneAgent>();
  const persistedMeta = new Map<string, { cwd?: string; origin?: string; agentPreset?: string }>();

  const calls = {
    create: [] as any[],
    resume: [] as any[],
    close: [] as string[],
    subagentCalls: 0,
    presetMounts: [] as { presetId: string; phase: 'create' | 'resume' }[],
  };

  let activeLifecyclePhase: 'create' | 'resume' = 'create';

  const rawCtx = ctx as any;
  rawCtx.on = (event: string, listener: (...args: any[]) => any) => {
    emitter.on(event, listener);
    return () => emitter.off(event, listener);
  };
  rawCtx.emit = (event: string, ...args: any[]) => emitter.emit(event, ...args);

  rawCtx.agentDefaultModel = {
    currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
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

  // Deliberately poison `ctx.subagents` so any accidental call fails tests immediately
  rawCtx.subagents = {
    startActivation() {
      calls.subagentCalls += 1;
      throw new Error('DirectionDesigner MUST NEVER call ctx.subagents.startActivation');
    },
    sendMessage() {
      calls.subagentCalls += 1;
      throw new Error('DirectionDesigner MUST NEVER call ctx.subagents.sendMessage');
    },
  };

  let directionAgentRef: DirectionDesignerAgent | undefined;
  let flowAgentRef: FlowDesignerAgent | undefined;

  if (options.usePresetRegistry !== false) {
    rawCtx.agentPresets = {
      async mount(agentCtx: Context, presetId: string) {
        calls.presetMounts.push({ presetId, phase: activeLifecyclePhase });
        if (presetId === DIRECTION_DESIGNER_PRESET_ID && directionAgentRef) {
          await directionAgentRef.installPreset(agentCtx);
        } else if (presetId === 'tarven-flow' && flowAgentRef) {
          await flowAgentRef.installPreset(agentCtx);
        }
      },
    };
  }

  function makeScopedAgent(id: string, meta: { cwd?: string; origin?: string; agentPreset?: string }) {
    const tools = new Map<string, any>();
    const sections = new Map<string, () => string>();
    const restrictions: any[] = [];
    const guards: any[] = [];
    const localEmitter = new EventEmitter();
    let idlePromise: Promise<void> = Promise.resolve();

    const session = {
      id,
      header: { ...meta },
      events: [] as any[],
      append(type: string, data: any) {
        this.events.push({ seq: this.events.length, type, data });
      },
      snapshotEvents() {
        return this.events;
      },
    };

    const scopedCtx: any = {
      plugin: async () => {},
      on(event: string, listener: (...args: any[]) => any) {
        localEmitter.on(event, listener);
        return () => localEmitter.off(event, listener);
      },
      emit(event: string, ...args: any[]) {
        return localEmitter.emit(event, ...args);
      },
      tools: {
        register(def: any) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
        definitions() {
          return [
            { name: 'bash' },
            { name: 'read' },
            { name: 'write' },
            { name: 'web_search' },
            ...[...tools.values()],
          ];
        },
        restrict(filter: any) {
          restrictions.push(filter);
          return () => {};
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
      },
    };

    const agent: MockStandaloneAgent = {
      id,
      status: 'idle',
      session,
      ctx: scopedCtx,
      followups: [],
      injects: [],
      tools,
      systemPromptSections: sections,
      restrictions,
      guards,
      disposed: false,
      followup(msg: any) {
        const text = (msg?.content ?? []).map((b: any) => b?.text ?? '').join('\n');
        this.followups.push(text);
        this.status = 'running';
        idlePromise = (async () => {
          try {
            if (meta.agentPreset === 'tarven-flow' && options.onFlowCreate) {
              await options.onFlowCreate({ cwd: meta.cwd ?? '', prompt: text, agent });
            } else if (options.onFollowup) {
              await options.onFollowup(agent, text);
            }
          } finally {
            this.status = 'idle';
          }
        })();
      },
      inject(msg: any) {
        const text = (msg?.content ?? []).map((b: any) => b?.text ?? '').join('\n');
        this.injects.push(text);
      },
      async whenIdle() {
        await idlePromise;
      },
      cancel() {},
    };

    return { agent, scopedCtx };
  }

  rawCtx.agents = {
    get: (id: string) => liveAgents.get(id),
    async create(spec: any) {
      calls.create.push(spec);
      activeLifecyclePhase = 'create';
      const { agent, scopedCtx } = makeScopedAgent(spec.sessionId, spec.meta ?? {});
      if (spec.setup) {
        await spec.setup(scopedCtx);
      }
      scopedCtx.emit('agent/created', { agent });
      liveAgents.set(spec.sessionId, agent);
      persistedMeta.set(spec.sessionId, { ...(spec.meta ?? {}) });
      return {
        agent,
        dispose: async () => {
          agent.disposed = true;
          liveAgents.delete(spec.sessionId);
        },
      };
    },
    async resume(spec: any) {
      calls.resume.push(spec);
      activeLifecyclePhase = 'resume';
      const savedMeta = persistedMeta.get(spec.resumeSessionId);
      if (!savedMeta) {
        throw new Error(`persisted session not found: ${spec.resumeSessionId}`);
      }
      const { agent, scopedCtx } = makeScopedAgent(spec.resumeSessionId, savedMeta);
      if (spec.setup) {
        await spec.setup(scopedCtx);
      }
      scopedCtx.emit('agent/created', { agent });
      liveAgents.set(spec.resumeSessionId, agent);
      return {
        agent,
        dispose: async () => {
          agent.disposed = true;
          liveAgents.delete(spec.resumeSessionId);
        },
      };
    },
    async close(id: string) {
      calls.close.push(id);
      const existing = liveAgents.get(id);
      if (existing) existing.disposed = true;
      liveAgents.delete(id);
    },
  };

  const runtime: TarvenHostRuntime = {
    ctx,
    config: {
      observerTimeoutMs: 30_000,
      workspaceDirectory: options.workspaceDir,
      personaCapsDirectory: options.workspaceDir,
      storyPreset: { get: () => 'SFW·搭子' as any },
      models: { get: () => ({}) },
    },
    workspace,
    observers: {
      processFeedback: async () => ({ updatedSummary: false }),
      enqueueFeedback: () => ({ accepted: true, feedbackEventId: 'evt-noop' }),
      withStablePlayer: async (_g, fn) => fn(),
      buildTrailingPreferenceContext: () => '',
      getFailures: () => [],
      dispose: () => {},
    },
    reviews: {
      runCharacterReview: async () => ({}),
      runSceneReview: async () => ({}),
      state: () => [],
      decide: async () => ({}) as any,
      dispose: () => {},
    },
    resolveSession: () => {
      throw new Error('unused');
    },
    tryResolveSession: () => undefined,
    getAgentByRole: () => {
      throw new Error('unused');
    },
  };

  const directionAgent = new DirectionDesignerAgent(() => runtime);
  const flowDesigner = new FlowDesignerAgent(() => runtime);
  const flowObserver = new FlowObserverAgent(() => runtime, () => flowDesigner);
  directionAgentRef = directionAgent;
  flowAgentRef = flowDesigner;

  return {
    workspace,
    ctx,
    runtime,
    liveAgents,
    persistedMeta,
    calls,
    directionAgent,
    flowDesigner,
    flowObserver,
  };
}

function seedBasicGameAndChapter(workspace: GameWorkspace, gameId = 'g-dir') {
  workspace.createGame({ gameId });
  writeFileAtomic(path.join(workspace.worldDir(gameId), 'WORLD.md'), '# 雾港\n\n老旧海港小城。\n');
  writeFileAtomic(
    path.join(workspace.worldDir(gameId), 'PROTAGONIST.md'),
    '---\nrevision: 1\nname: 林渡\n---\n\n年轻男修表匠，冷静重诺。\n',
  );
  writeFileAtomic(path.join(workspace.worldDir(gameId), 'OPENING.md'), '# 开篇\n\n雨夜修表。\n');
  writeFileAtomic(
    path.join(workspace.worldDir(gameId), 'DIRECTION.md'),
    '# 本篇故事基调\n\n- 保持克制冷峻的市井悬疑基调\n',
  );
  const { chapter } = workspace.confirmCoCreation(gameId);
  workspace.upsertSubject(gameId, {
    id: 'subj-suwan',
    name: '苏晚',
    kind: 'individual',
    knownFacts: '多年未见的同门学姐，左手有旧烫伤疤。',
  });
  return { gameId, chapter };
}

test('workspace/flow.ts persists CHAPTER_DIRECTION.md, CHANNEL_STATE.json, ARC_LEDGER.md, TTL stage cue expiry, and <=160-char @D0 pull block without touching world/DIRECTION.md', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-dir-persist-'));
  try {
    const ws = new GameWorkspace(path.join(root, 'ws'));
    const { gameId, chapter } = seedBasicGameAndChapter(ws, 'g-persist');
    const worldDirectionBefore = ws.readDirectionMd(gameId);

    // 1. CHAPTER_DIRECTION.md write/read & version bump
    assert.equal(readChapterDirection(ws, gameId, chapter.id), null);
    const dir1 = writeChapterDirection(ws, gameId, chapter.id, {
      chapterLead: '苏晚',
      leadAction: 'set',
      relationshipArc: '从戒备试探到雨夜并肩',
      curiosityHook: '她隐瞒了旧怀表停摆那晚的真正去向',
      selfActualization: '借精准修表与沉稳判断赢得她的托付',
      freshnessNote: '首章聚焦同门旧怨，避开路人救场套路',
      directionBrief: '借雨夜修表契机拉近与苏晚的距离，由她手腕旧疤引出旧案线索',
    });
    assert.equal(dir1.version, 1);
    assert.equal(dir1.chapterLead, '苏晚');
    assert.equal(dir1.leadAction, 'set');
    assert.ok(fs.existsSync(chapterDirectionFilePath(ws, gameId, chapter.id)));
    assert.equal(ws.readDirectionMd(gameId), worldDirectionBefore); // NEVER touch world/DIRECTION.md!

    const dir2 = writeChapterDirection(ws, gameId, chapter.id, {
      ...dir1,
      leadAction: 'keep',
      relationshipArc: '互换秘密后的暗中结盟',
    });
    assert.equal(dir2.version, 2);
    const reread = readChapterDirection(ws, gameId, chapter.id);
    assert.ok(reread);
    assert.equal(reread.version, 2);
    assert.equal(reread.relationshipArc, '互换秘密后的暗中结盟');

    // 2. CHANNEL_STATE.json & consumeStageCue TTL expiry (2 -> 1 -> expired)
    const initialState = readDirectionChannelState(ws, gameId, chapter.id);
    assert.equal(initialState.wakeCount, 0);
    assert.equal(initialState.activeCue, undefined);

    writeDirectionChannelState(ws, gameId, chapter.id, {
      sessionId: 'sess-dir-1',
      lastWakeSeq: 12,
      lastWakeTurn: 3,
      wakeCount: 2,
      activeCue: {
        cue: '玩家刚追问旧疤，让苏晚回避目光时露出半句失言',
        remainingTurns: 2,
        setAt: '2026-11-19T00:00:00.000Z',
      },
    });
    assert.ok(fs.existsSync(directionChannelStatePath(ws, gameId, chapter.id)));

    const c1 = consumeStageCue(ws, gameId, chapter.id);
    assert.equal(c1.cue, '玩家刚追问旧疤，让苏晚回避目光时露出半句失言');
    assert.equal(c1.remainingTurns, 1);
    assert.equal(readDirectionChannelState(ws, gameId, chapter.id).activeCue?.remainingTurns, 1);

    const c2 = consumeStageCue(ws, gameId, chapter.id);
    assert.equal(c2.cue, '玩家刚追问旧疤，让苏晚回避目光时露出半句失言');
    assert.equal(c2.remainingTurns, 0);
    assert.equal(readDirectionChannelState(ws, gameId, chapter.id).activeCue, undefined);

    const c3 = consumeStageCue(ws, gameId, chapter.id);
    assert.equal(c3.cue, null);
    assert.equal(c3.remainingTurns, 0);

    // 3. buildStoryDirectionPullBlock compact <=160-char formatting
    const flow = writeChapterFlow(ws, gameId, chapter.id, {
      wishId: 'wish-dir-1',
      wish: '苏晚｜雨夜修表引出旧案线索',
      status: 'active',
      createdAt: '2026-11-19T00:00:00.000Z',
      wishStartSeq: 0,
      lastDesignSeq: 0,
      currentNodeIndex: 0,
      turnCounter: 0,
      designVersion: 1,
      emotionalComparison: '从静谧独处渐进至微带防备的旧识重逢',
      logicalComparison: '借修表灯火与敲门声自然切入',
      nodes: [
        {
          id: 'node-1',
          maxTurns: 3,
          ownerNames: ['苏晚', '林渡'],
          summary: '苏晚借避雨踏入表铺，在柜台试探林渡是否仍留着当年那块停摆的黄铜怀表，并刻意掩住左手旧疤以免引起过多盘问和怀疑',
        },
      ],
    });

    const pullBlock = buildStoryDirectionPullBlock({
      direction: dir2,
      flow,
      stageCue: '下轮让苏晚借擦拭雨水回避正面回答，再顺势抛出一枚与旧账册相关的铜钥匙线索引发玩家追问',
    });
    assert.ok(pullBlock.length > 0);
    assert.ok(
      pullBlock.length <= MAX_STORY_PULL_BLOCK_CHARS,
      `expected pullBlock <= ${MAX_STORY_PULL_BLOCK_CHARS} chars, got ${pullBlock.length}:\n${pullBlock}`,
    );
    assert.match(pullBlock, /\[当前焦点\]/);
    assert.match(pullBlock, /苏晚/);
    assert.match(pullBlock, /\[阶段节点\]/);
    assert.match(pullBlock, /advance_flow_node/);
    assert.match(pullBlock, /\[本轮微调\]/);

    // 4. ARC_LEDGER.md persistence: <=150 chars per entry & capped at last 10 chapters
    assert.deepEqual(readArcLedger(ws, gameId), []);
    for (let i = 1; i <= 12; i++) {
      appendArcLedger(ws, gameId, {
        chapterTitle: `第${i}章`,
        chapterLead: `主角${i}`,
        relationshipChange: `从陌生试探推进至深度托付并在风暴夜立下共同约定（长文本验证截断逻辑_${'甲乙丙丁'.repeat(20)}）`,
        selfActualization: '以专业技艺破局',
        usedTropes: `桥段_${i}`,
      });
    }
    assert.ok(fs.existsSync(arcLedgerFilePath(ws, gameId)));
    const ledger = readArcLedger(ws, gameId);
    assert.equal(ledger.length, MAX_ARC_LEDGER_CHAPTERS);
    assert.match(ledger[0]!, /^第3章/);
    assert.match(ledger.at(-1)!, /^第12章/);
    for (const entry of ledger) {
      assert.ok(entry.length <= MAX_ARC_LEDGER_ENTRY_CHARS, `entry exceeded 150 chars: ${entry.length}`);
    }
    assert.equal(ws.readDirectionMd(gameId), worldDirectionBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DirectionDesignerAgent standalone lifecycle (create/reuse/resume with preset mount/dispose), zero ctx.subagents calls, and all 3 channel tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-dir-agent-'));
  try {
    let wakeStep = 0;
    const replanCalls: { lead: string; brief: string }[] = [];

    const h = createDirectionTestHarness({
      workspaceDir: path.join(root, 'ws'),
      onFollowup: async (agent) => {
        wakeStep += 1;
        if (wakeStep === 1) {
          // Wake 1: set_chapter_direction with replanFlow=true
          const tool = agent.tools.get('set_chapter_direction');
          assert.ok(tool, 'set_chapter_direction tool must be mounted');
          await tool.execute(
            {
              chapterLead: '苏晚',
              leadAction: 'set',
              relationshipArc: '从戒备试探转向雨夜同盟',
              curiosityHook: '她随身藏着半张焦边账页，却谎称只是来修表',
              selfActualization: '林渡凭修表眼力识破破绽，掌握对话主动权',
              freshnessNote: '首章聚焦同门旧怨与试探博弈',
              directionBrief: '以雨夜修表为由切入，借苏晚掩饰焦边账页的破绽推动双人试探与结盟',
              replanFlow: true,
            },
            { agent },
          );
        } else if (wakeStep === 2) {
          // Wake 2: set_stage_cue (passive pull-only, does not trigger replanFlow)
          const tool = agent.tools.get('set_stage_cue');
          assert.ok(tool, 'set_stage_cue tool must be mounted');
          await tool.execute(
            {
              cue: '玩家刚盯住她左手旧疤，下轮让苏晚顺势收袖并把话题引向柜台里的停摆铜表以制造悬念余韵',
              ttlTurns: 2,
            },
            { agent },
          );
        } else if (wakeStep === 3) {
          // Wake 3 (after resume): keep_direction fast path
          const tool = agent.tools.get('keep_direction');
          assert.ok(tool, 'keep_direction tool must be mounted after resume!');
          await tool.execute({ note: '当前双人试探张力充足，保持不变' }, { agent });
        } else if (wakeStep === 4) {
          // Wake 4: set_chapter_direction with replanFlow=false -> MUST NOT call onReplanFlow
          const tool = agent.tools.get('set_chapter_direction');
          await tool.execute(
            {
              chapterLead: '苏晚',
              leadAction: 'keep',
              relationshipArc: '从试探升级为坦诚交换条件',
              curiosityHook: '焦边账页指向雾港老船坞的失踪账房',
              selfActualization: '林渡主导谈判条件，立下等价交换原则',
              freshnessNote: '承接首章线索，转向筹码博弈',
              directionBrief: '由苏晚摊开部分实情，两人围绕雾港旧船坞线索立下合作条件',
              replanFlow: false,
            },
            { agent },
          );
        }
      },
    });

    const { gameId, chapter } = seedBasicGameAndChapter(h.workspace, 'g-life');

    // Static KV-cache-friendly system prompt checks
    const sys1 = h.directionAgent.buildSystemPrompt();
    const sys2 = h.directionAgent.buildSystemPrompt();
    assert.equal(sys1, sys2);
    assert.ok(sys1.length >= 450 && sys1.length <= 650, `unexpected prompt length: ${sys1.length}`);
    assert.match(sys1, /<role>/);
    assert.match(sys1, /<principles>/);
    assert.match(sys1, /<channel_tools>/);

    const basePacket: DirectorWakePacket = {
      wakeReason: 'chapter_init',
      latestSeq: 4,
      currentTurn: 1,
      deltaTurns: [
        { role: 'user', text: '我放下放大镜，抬头打量门口湿透的来客。' },
        { role: 'assistant', text: '雨珠顺着油纸伞滴在门槛上，来人压低帽檐轻叩门板。' },
      ],
    };

    // Wake 1 -> creates standalone persistent agent, mounts preset, sends chapter seed + packet, triggers onReplanFlow
    const r1 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: basePacket,
      onReplanFlow: async (dir) => {
        replanCalls.push({ lead: dir.chapterLead, brief: dir.directionBrief });
      },
    });
    assert.equal(h.calls.subagentCalls, 0);
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.resume.length, 0);
    assert.equal(h.calls.create[0].meta.origin, 'subagent');
    assert.equal(h.calls.create[0].meta.agentPreset, DIRECTION_DESIGNER_PRESET_ID);
    assert.equal(h.calls.create[0].meta.parentSession, undefined);
    assert.deepEqual(h.calls.presetMounts, [{ presetId: DIRECTION_DESIGNER_PRESET_ID, phase: 'create' }]);
    assert.equal(r1.action, 'set_chapter_direction');
    assert.equal(r1.replanTriggered, true);
    assert.equal(r1.wakeCount, 1);
    assert.equal(replanCalls.length, 1);
    assert.equal(replanCalls[0]!.lead, '苏晚');

    const live1 = h.liveAgents.get(r1.sessionId)!;
    assert.ok(live1);
    assert.match(live1.followups[0]!, /<chapter_seed>/);
    assert.match(live1.followups[0]!, /<wake_packet reason="chapter_init">/);
    // Verify lean tool mask denied non-channel tools (e.g. bash, web_search)
    assert.ok(live1.restrictions.some((r) => Array.isArray(r.deny) && r.deny.includes('bash') && r.deny.includes('web_search')));

    // Optional silent delta inject (does NOT wake followup)
    const injected = h.directionAgent.injectDelta({
      gameId,
      chapterId: chapter.id,
      deltaTurns: [{ role: 'user', text: '我递给她一块干毛巾。' }],
      note: '中间轮次静默记录',
    });
    assert.equal(injected, true);
    assert.equal(live1.injects.length, 1);
    assert.equal(live1.followups.length, 1);

    // Wake 2 -> reuses live session (no create/resume), sends delta-only packet (no chapter_seed), sets passive stage cue
    const r2 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'periodic_checkin',
        latestSeq: 8,
        currentTurn: 3,
        deltaTurns: [{ role: 'user', text: '我注意到她左手袖口露出的旧疤。' }],
      },
      onReplanFlow: async (dir) => {
        replanCalls.push({ lead: dir.chapterLead, brief: dir.directionBrief });
      },
    });
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.resume.length, 0);
    assert.equal(r2.action, 'set_stage_cue');
    assert.equal(r2.replanTriggered, false);
    assert.equal(r2.wakeCount, 2);
    assert.equal(replanCalls.length, 1);
    assert.ok(r2.channelState.activeCue);
    assert.ok(r2.channelState.activeCue!.cue.length <= MAX_STAGE_CUE_CHARS);
    assert.equal(r2.channelState.activeCue!.remainingTurns, 2);
    assert.doesNotMatch(live1.followups[1]!, /<chapter_seed>/);

    // Simulate process restart / handle eviction via disposeChapter (keeps CHANNEL_STATE.json sessionId!)
    await h.directionAgent.disposeChapter(gameId, chapter.id);
    assert.equal(live1.disposed, true);
    assert.equal(h.liveAgents.has(r1.sessionId), false);

    // Wake 3 -> resumes persisted sessionId via `ctx.agents.resume` AND remounts preset!
    const r3 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'periodic_checkin',
        latestSeq: 12,
        currentTurn: 5,
        deltaTurns: [{ role: 'user', text: '我顺势问起那块停摆的怀表。' }],
      },
    });
    assert.equal(r3.sessionId, r1.sessionId);
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.resume.length, 1);
    assert.equal(h.calls.resume[0].resumeSessionId, r1.sessionId);
    assert.deepEqual(h.calls.presetMounts, [
      { presetId: DIRECTION_DESIGNER_PRESET_ID, phase: 'create' },
      { presetId: DIRECTION_DESIGNER_PRESET_ID, phase: 'resume' },
    ]);
    assert.equal(r3.action, 'keep_direction');
    assert.equal(r3.note, '当前双人试探张力充足，保持不变');
    assert.equal(r3.replanTriggered, false);
    assert.equal(r3.wakeCount, 3);

    // Wake 4 -> set_chapter_direction with replanFlow=false updates CHAPTER_DIRECTION.md without triggering onReplanFlow
    const r4 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'arc_stale_or_pivoted',
        latestSeq: 16,
        currentTurn: 7,
        deltaTurns: [{ role: 'user', text: '我直接把条件摊在桌上。' }],
        decisionSignals: { arcStaleProb: 0.82 },
      },
      onReplanFlow: async (dir) => {
        replanCalls.push({ lead: dir.chapterLead, brief: dir.directionBrief });
      },
    });
    assert.equal(r4.action, 'set_chapter_direction');
    assert.equal(r4.replanTriggered, false);
    assert.equal(replanCalls.length, 1); // unchanged!
    assert.equal(readChapterDirection(h.workspace, gameId, chapter.id)?.version, 2);

    // Archive chapter -> appends compact entry to ARC_LEDGER.md & disposes live handle
    const archived = await h.directionAgent.recordChapterArchive(
      gameId,
      chapter.id,
      '雨夜修表识破焦边账页并立约合作',
    );
    assert.ok(archived.entry);
    assert.ok(archived.entry!.length <= MAX_ARC_LEDGER_ENTRY_CHARS);
    assert.equal(readArcLedger(h.workspace, gameId).length, 1);
    assert.equal(h.liveAgents.has(r1.sessionId), false);
    assert.equal(readDirectionChannelState(h.workspace, gameId, chapter.id).sessionId, undefined);
    assert.equal(readDirectionChannelState(h.workspace, gameId, chapter.id).activeCue, undefined);

    assert.equal(h.calls.subagentCalls, 0);
    await h.directionAgent.disposeAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('DirectionDesignerAgent enforces emergency rotation at wakeCount >= 15, serializes concurrent wakes via mutex, and rejects metadata leaks in tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-dir-guard-'));
  try {
    const timeline: string[] = [];
    const h = createDirectionTestHarness({
      workspaceDir: path.join(root, 'ws'),
      onFollowup: async (agent, text) => {
        const tag = text.includes('wake-A') ? 'A' : text.includes('wake-B') ? 'B' : 'ROT';
        timeline.push(`start:${tag}`);
        await new Promise((resolve) => setTimeout(resolve, tag === 'A' ? 35 : 5));
        await agent.tools.get('keep_direction').execute({ note: tag }, { agent });
        timeline.push(`end:${tag}`);
      },
    });

    const { gameId, chapter } = seedBasicGameAndChapter(h.workspace, 'g-guard');

    // 1. Concurrent wakes serialize strictly via per-chapter mutex
    const pA = h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'chapter_init',
        deltaTurns: [{ role: 'user', text: 'wake-A' }],
      },
    });
    const pB = h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'periodic_checkin',
        deltaTurns: [{ role: 'user', text: 'wake-B' }],
      },
    });
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.deepEqual(timeline, ['start:A', 'end:A', 'start:B', 'end:B']);
    assert.equal(resA.sessionId, resB.sessionId);
    assert.equal(resB.wakeCount, 2);

    // 2. Reject metadata leaks in set_chapter_direction and set_stage_cue
    const live = h.liveAgents.get(resA.sessionId)!;
    await assert.rejects(
      () =>
        live.tools.get('set_chapter_direction').execute(
          {
            chapterLead: '苏晚',
            leadAction: 'set',
            relationshipArc: '拉近关系',
            curiosityHook: '追查 PROFILE.md 中的秘密',
            selfActualization: '展现决断',
            freshnessNote: '新鲜',
            directionBrief: '简报',
            replanFlow: false,
          },
          { agent: live },
        ),
      /内部文件名/,
    );
    await assert.rejects(
      () =>
        live.tools.get('set_stage_cue').execute(
          { cue: '让 char-1234 露出破绽' },
          { agent: live },
        ),
      /内部机器编号/,
    );

    // 3. Emergency session rotation when wakeCount >= 15
    writeChapterDirection(h.workspace, gameId, chapter.id, {
      chapterLead: '苏晚',
      leadAction: 'set',
      relationshipArc: '雨夜结盟',
      curiosityHook: '旧怀表秘密',
      selfActualization: '展现修表眼力',
      freshnessNote: '首章',
      directionBrief: '借修表推进结盟',
    });
    writeDirectionChannelState(h.workspace, gameId, chapter.id, {
      sessionId: resA.sessionId,
      lastWakeSeq: 50,
      lastWakeTurn: 15,
      wakeCount: MAX_DIRECTION_WAKES_BEFORE_ROTATION,
    });

    const rotRes = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'periodic_checkin',
        latestSeq: 55,
        currentTurn: 16,
        deltaTurns: [{ role: 'user', text: '继续追查钟楼。' }],
      },
    });
    assert.equal(rotRes.rotated, true);
    assert.notEqual(rotRes.sessionId, resA.sessionId);
    assert.equal(rotRes.wakeCount, 1);
    assert.equal(live.disposed, true);
    const rotatedAgent = h.liveAgents.get(rotRes.sessionId)!;
    assert.match(rotatedAgent.followups[0]!, /<chapter_seed>/);
    assert.match(rotatedAgent.followups[0]!, /当前已生效章节走向（续接参考）/);

    await h.directionAgent.disposeAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('Tier-1 DirectionDesigner -> Tier-2 FlowDesigner (accepting ChapterDirection) -> Story @D0 pull block & slim FlowObserver prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-tier-pipeline-'));
  try {
    const capturedFlowPrompts: string[] = [];

    const h = createDirectionTestHarness({
      workspaceDir: path.join(root, 'ws'),
      onFollowup: async (agent) => {
        await agent.tools.get('set_chapter_direction').execute(
          {
            chapterLead: '苏晚',
            leadAction: 'set',
            relationshipArc: '由试探转为雨夜合作',
            curiosityHook: '她随身携带的停摆铜表藏着钟楼秘钥',
            selfActualization: '林渡凭手艺与沉着拿下合作主导权',
            freshnessNote: '避开直白倾诉，采用物证试探切入',
            directionBrief: '让苏晚拿出停摆铜表试探林渡，借拆机验表触发两人合作契机',
            replanFlow: true,
          },
          { agent },
        );
      },
      onFlowCreate: async ({ cwd, prompt }) => {
        capturedFlowPrompts.push(prompt);
        writeFileAtomic(
          path.join(cwd, 'PROPOSAL.md'),
          `# 剧情流向节点方案

## 剧情情绪比较

- 当前雨夜氛围平静略带疏离，借停摆铜表的暗纹逐步拉升试探感与信任张力

## 剧情逻辑比较

- 两人身处钟表铺柜台，苏晚递出旧怀表请林渡拆检，自然引出表壳内藏的暗记与合作请求

## 节点序列

### [node-1] maxTurns: 3 | owners: 苏晚, 林渡

苏晚将一块停摆的旧铜怀表推上柜台，暗中观察林渡是否认出表盖内的旧印记

### [node-2] maxTurns: 4 | owners: 苏晚, 林渡

林渡拆开表背指出人为卡死的痕迹，苏晚顺势亮明来意并提出共赴钟楼的交易
`,
        );
      },
    });

    const { gameId, chapter } = seedBasicGameAndChapter(h.workspace, 'g-pipe');

    // Compact XML prompt budget checks for Tier-2 FlowDesigner & FlowObserver
    const flowSys = h.flowDesigner.buildSystemPrompt();
    const obsSys = h.flowObserver.buildSystemPrompt();
    assert.ok(flowSys.length >= 420 && flowSys.length <= 650, `flowSys length: ${flowSys.length}`);
    assert.match(flowSys, /<role>/);
    assert.match(flowSys, /<rules>/);
    assert.match(flowSys, /<output>/);
    assert.ok(obsSys.length >= 280 && obsSys.length <= 520, `obsSys length: ${obsSys.length}`);
    assert.match(obsSys, /<role>/);
    assert.match(obsSys, /<decisions>/);

    // Reject generateFlow when neither chapterDirection nor wish is provided
    await assert.rejects(
      () =>
        h.flowDesigner.generateFlow({
          gameId,
          chapterId: chapter.id,
          recentTurns: [],
        }),
      /chapterDirection|wish/,
    );

    // Full Tier 1 -> Tier 2 handoff via `onReplanFlow`
    const wakeRes = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: {
        wakeReason: 'chapter_init',
        latestSeq: 2,
        currentTurn: 1,
        deltaTurns: [
          { role: 'user', text: '我拧亮台灯，请进屋避雨的来客坐到柜台前。' },
        ],
      },
      onReplanFlow: (chapterDirection) =>
        h.flowDesigner.generateFlow({
          gameId,
          chapterId: chapter.id,
          chapterDirection,
          recentTurns: [{ role: 'user', text: '我拧亮台灯，请进屋避雨的来客坐到柜台前。' }],
        }),
    });

    assert.equal(wakeRes.action, 'set_chapter_direction');
    assert.equal(wakeRes.replanTriggered, true);
    assert.ok(wakeRes.replanResult);
    assert.equal(wakeRes.replanResult!.nodes.length, 2);
    assert.deepEqual(wakeRes.replanResult!.nodes[0]!.ownerNames, ['苏晚', '林渡']);
    assert.equal(wakeRes.replanResult!.nodes[0]!.maxTurns, 3);
    assert.equal(capturedFlowPrompts.length, 1);
    assert.match(capturedFlowPrompts[0]!, /上层章节走向方案/);
    assert.match(capturedFlowPrompts[0]!, /本章核心主角：苏晚/);
    assert.match(capturedFlowPrompts[0]!, /剧情情绪/);
    assert.match(capturedFlowPrompts[0]!, /剧情逻辑/);

    // Story @D0 pull block merges ChapterDirection + active Flow node cleanly within 160 chars
    const pull = readStoryDirectionPullBlock(h.workspace, gameId, chapter.id, { consumeCue: true });
    assert.ok(pull.length > 0 && pull.length <= MAX_STORY_PULL_BLOCK_CHARS);
    assert.match(pull, /苏晚/);
    assert.match(pull, /\[阶段节点\]/);
    assert.match(pull, /advance_flow_node/);

    await h.directionAgent.disposeAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('DirectionDesignerAgent falls back to installPreset on both create and resume when agentPresets is absent, and enforces validateTurnStop when no channel tool is called', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-dir-fallback-'));
  try {
    let validationProblemDuringTurn: string | undefined;
    const h = createDirectionTestHarness({
      workspaceDir: path.join(root, 'ws'),
      usePresetRegistry: false,
      onFollowup: async (agent) => {
        // Before calling any channel tool, validateTurnStop must flag missing tool call
        validationProblemDuringTurn = h.directionAgent.validateTurnStop(agent as any);
        assert.ok(agent.tools.has('keep_direction'), 'installPreset fallback must register channel tools');
        assert.ok(agent.systemPromptSections.size > 0, 'installPreset fallback must register system prompt');
        await agent.tools.get('keep_direction').execute({}, { agent });
        // After calling keep_direction, validateTurnStop clears
        assert.equal(h.directionAgent.validateTurnStop(agent as any), undefined);
      },
    });

    const { gameId, chapter } = seedBasicGameAndChapter(h.workspace, 'g-fallback');

    const r1 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: { wakeReason: 'chapter_init', deltaTurns: [] },
    });
    assert.match(validationProblemDuringTurn ?? '', /通道工具/);
    assert.equal(r1.action, 'keep_direction');

    // Evict live handle and resume without agentPresets -> installPreset fallback must run again!
    await h.directionAgent.disposeChapter(gameId, chapter.id);
    const r2 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      packet: { wakeReason: 'periodic_checkin', deltaTurns: [] },
    });
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(h.calls.resume.length, 1);
    assert.equal(r2.action, 'keep_direction');

    await h.directionAgent.disposeAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DirectionDesignerAgent registers via startActivation(delivery: "caller") on Wake 1 when Story parent is live (DSH UI visible), and resumes via ctx.agents.resume / get on Wake 2+ (NEVER sendMessage)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-dir-live-parent-'));
  try {
    const startActivationCalls: any[] = [];
    const catalogEntries: any[] = [];
    let parentFollowupCount = 0;
    let parentSteerCount = 0;
    let wakeStep = 0;

    const h = createDirectionTestHarness({
      workspaceDir: path.join(root, 'ws'),
      onFollowup: async (agent) => {
        wakeStep += 1;
        if (wakeStep === 2) {
          await agent.tools.get('set_stage_cue').execute(
            { cue: '让苏晚借递茶顺势追问怀表来历', ttlTurns: 2 },
            { agent },
          );
        } else {
          await agent.tools.get('keep_direction').execute({ note: `wake-${wakeStep}` }, { agent });
        }
      },
    });

    const { gameId, chapter } = seedBasicGameAndChapter(h.workspace, 'g-live-ui');

    // Create a live Story parent agent bound to this chapter
    const storyParent: any = {
      id: 'story-live-parent-1',
      status: 'idle',
      session: {
        id: 'story-live-parent-1',
        header: { cwd: root },
        append(type: string, data: any) {
          if (type === 'subagent/catalog') catalogEntries.push(data);
        },
      },
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-story' }),
      },
      followup: () => {
        parentFollowupCount += 1;
      },
      steer: () => {
        parentSteerCount += 1;
      },
    };
    h.liveAgents.set(storyParent.id, storyParent);
    h.workspace.bindChapterSession(gameId, chapter.id, storyParent.id);

    // Realistic DSH SubagentManager.startActivation (records catalog entry, mounts preset, runs Wake 1, disposes live handle on settlement)
    // while keeping `sendMessage` poisoned so any accidental call fails immediately!
    const rawCtx = h.ctx as any;
    rawCtx.subagents = {
      async startActivation(spec: any) {
        startActivationCalls.push(spec);
        const childId = spec.childId ?? `sub-dir-${startActivationCalls.length}`;
        // Establish parent catalog entry (what makes it visible in DSH WebUI!)
        spec.parent.session.append('subagent/catalog', {
          version: 3,
          childId,
          mode: 'continuable',
          label: spec.label,
          name: spec.name,
        });
        // Persist metadata so Wake 2 `ctx.agents.resume` can restore the exact same session
        h.persistedMeta.set(childId, {
          cwd: spec.cwd,
          origin: 'subagent',
          agentPreset: spec.agentPreset,
        });
        // Create temporary Wake-1 agent, mount preset, and execute Wake-1 tool call
        const tools = new Map<string, any>();
        const tempCtx: any = {
          plugin: async () => {},
          on: () => () => {},
          tools: {
            register(def: any) {
              tools.set(def.name, def);
              return () => tools.delete(def.name);
            },
            definitions: () => [...tools.values()],
            restrict: () => () => {},
            guard: () => () => {},
          },
          systemPrompt: {
            suppressRuntimeContext: () => {},
            section: () => () => {},
          },
        };
        await rawCtx.agentPresets.mount(tempCtx, spec.agentPreset);
        const tempAgent: any = {
          id: childId,
          session: { id: childId, header: { cwd: spec.cwd, origin: 'subagent', agentPreset: spec.agentPreset } },
          tools,
        };
        const resultPromise = (async () => {
          wakeStep += 1;
          const setDir = tools.get('set_chapter_direction');
          assert.ok(setDir, 'Wake 1 via startActivation must mount set_chapter_direction preset tool');
          await setDir.execute(
            {
              chapterLead: '苏晚',
              leadAction: 'set',
              relationshipArc: '雨夜重逢试探',
              curiosityHook: '停摆黄铜怀表的真正主人',
              selfActualization: '凭修表眼力赢得信任',
              freshnessNote: '首章聚焦物证试探',
              directionBrief: '以修表试探拉近与苏晚的关系',
              replanFlow: false,
            },
            { agent: tempAgent },
          );
          return { stopReason: 'completed', output: [] };
        })();
        let activationDisposed = false;
        return {
          childId,
          name: spec.name,
          result: resultPromise,
          dispose: async () => {
            activationDisposed = true;
            h.liveAgents.delete(childId);
          },
          get disposed() {
            return activationDisposed;
          },
        };
      },
      sendMessage() {
        throw new Error('DirectionDesigner MUST NEVER call ctx.subagents.sendMessage');
      },
    };

    // Wake 1: registers in Story's subagent/catalog via startActivation(..., { delivery: 'caller' })
    const r1 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      parentSessionId: storyParent.id,
      packet: {
        wakeReason: 'chapter_init',
        latestSeq: 2,
        currentTurn: 1,
        deltaTurns: [{ role: 'user', text: '我推开柜台台灯，看向门外的来客。' }],
      },
    });
    assert.equal(startActivationCalls.length, 1);
    assert.equal(startActivationCalls[0].provider, 'spawn');
    assert.equal(startActivationCalls[0].parent, storyParent);
    assert.equal(startActivationCalls[0].delivery, 'caller');
    assert.equal(startActivationCalls[0].agentPreset, DIRECTION_DESIGNER_PRESET_ID);
    assert.deepEqual(startActivationCalls[0].agentOptions, {
      provider: 'deepseek-official',
      model: 'deepseek-story',
    });
    assert.equal(catalogEntries.length, 1);
    assert.equal(catalogEntries[0].childId, r1.sessionId);
    assert.equal(r1.action, 'set_chapter_direction');
    assert.equal(r1.wakeCount, 1);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.resume.length, 0);
    assert.equal(h.liveAgents.has(r1.sessionId), false, 'Wake 1 activation disposes live handle cleanly on settlement');
    assert.equal(readDirectionChannelState(h.workspace, gameId, chapter.id).sessionId, r1.sessionId);

    // Wake 2: resumes the EXACT same UI-visible sessionId via `ctx.agents.resume` (NEVER sendMessage, NEVER a second startActivation)
    const r2 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      parentSessionId: storyParent.id,
      packet: {
        wakeReason: 'periodic_checkin',
        latestSeq: 6,
        currentTurn: 3,
        deltaTurns: [{ role: 'user', text: '我请她坐下喝杯热茶。' }],
      },
    });
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(r2.action, 'set_stage_cue');
    assert.equal(r2.wakeCount, 2);
    assert.equal(startActivationCalls.length, 1, 'Wake 2 must NOT create a duplicate subagent catalog entry');
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.resume.length, 1);
    assert.equal(h.calls.resume[0].resumeSessionId, r1.sessionId);

    // Wake 3: reuses the now-live session via `ctx.agents.get` (ZERO create, ZERO resume, ZERO startActivation, ZERO sendMessage)
    const r3 = await h.directionAgent.wake({
      gameId,
      chapterId: chapter.id,
      parentSessionId: storyParent.id,
      packet: {
        wakeReason: 'periodic_checkin',
        latestSeq: 10,
        currentTurn: 5,
        deltaTurns: [{ role: 'user', text: '我继续检查表芯齿轮。' }],
      },
    });
    assert.equal(r3.sessionId, r1.sessionId);
    assert.equal(r3.action, 'keep_direction');
    assert.equal(r3.wakeCount, 3);
    assert.equal(startActivationCalls.length, 1);
    assert.equal(h.calls.resume.length, 1);
    assert.equal(h.calls.create.length, 0);
    assert.equal(parentFollowupCount, 0);
    assert.equal(parentSteerCount, 0);

    await h.directionAgent.disposeAll();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
