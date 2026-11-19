import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  createMessage,
  createToolResultMessage,
  ToolCallId,
  createUserMessage,
  type ContentBlock,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TavernHostRuntime } from '../src/agents/base.ts';
import {
  DirectionDesignerAgent,
  type DirectionWakeParams,
  type DirectorWakePacket,
} from '../src/agents/designers/direction.ts';
import { TavernService } from '../src/agents/registry.ts';
import { GameWorkspace } from '../src/agents/workspace.ts';

const direction = {
  chapterLead: '阿岚',
  leadAction: 'set',
  relationshipArc: '逐步建立信任',
  curiosityHook: '阿岚守着一封未寄出的信',
  selfActualization: '给玩家帮助阿岚的机会',
  freshnessNote: '通过行动建立信任',
  directionBrief: '让阿岚逐渐解释守信的缘由',
};

const node = { summary: '阿岚交代信的来历', ownerNames: ['阿岚'], maxTurns: 2 };

for (const gender of ['男', '女'] as const) {
  test(`DirectionDesigner retains each wake and selects the counterpart for a ${gender} player`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-flow-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = new GameWorkspace(root);
    const { gameId } = workspace.createGame();
    const { id: chapterId } = workspace.createChapter(gameId, { kind: 'mainline' });

    fs.writeFileSync(
      path.join(workspace.worldDir(gameId), 'PROTAGONIST.md'),
      `---\nname: 林\ngender: ${gender}\n---\n# 林\n`,
    );
    const longTurn = '开场行动'.repeat(2500);
    const storyEvents = [
      {
        seq: 1,
        type: 'user/message',
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: longTurn }] },
      },
      {
        seq: 2,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { turn: 1, message: { content: [{ type: 'text', text: '河边的信' }] } },
      },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      {
        seq: 4,
        type: 'user/message',
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '追问署名' }] },
      },
    ];
    let session: Session;
    let turn = 0;
    let endReason: 'completed' | 'max-tokens' = 'completed';
    let run: () => Promise<void> = async () => {};
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    function emit(name: string, ...args: unknown[]) {
      for (const fn of listeners.get(name) ?? []) fn(...args);
    }
    const agent = {
      get id() {
        return session.id;
      },
      get session() {
        return session;
      },
    } as Agent;
    const parentId = 'story-session';
    workspace.bindChapterSession(gameId, chapterId, parentId);
    let starts = 0;
    let restored = 0;
    let queryFailure = false;
    let unrelatedTurn = false;
    async function deliver(message: UserMessage) {
      const current = ++turn;
      session.append('turn/start', { turn: current });
      emit('agent/inbox/claimed', { agent, message, turn: current });
      session.append('user/message', message, { surfaceOp: 'append' });
      await run();
      const end = session.append('turn/end', { turn: current, reason: { kind: endReason } });
      emit('session/event', session, end);
    }
    const ctx = {
      on(name: string, fn: (...args: any[]) => void) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(fn);
        return () => listeners.get(name)!.delete(fn);
      },
      sessionController: {
        resolveAgent: async () => ({
          agent: { model: { current: () => ({}) }, session: { snapshotEvents: () => storyEvents } },
        }),
      },
      sessionProjections: {
        snapshot: () => {
          if (queryFailure) throw new Error('storage temporarily unavailable');
          return { values: { subagentCatalog: [{ id: session.id, mode: 'continuable' }] } };
        },
      },
      subagents: {
        startActivation: async ({ childId, prompt }: { childId: string; prompt: ContentBlock[] }) => {
          starts++;
          session = Session.create(SessionId(childId));
          await deliver(createUserMessage({ content: prompt, source: { kind: 'user' } }));
          return { result: Promise.resolve({ stopReason: endReason }) };
        },
        async prompt({
          childSessionId,
          requestId,
          content,
        }: {
          childSessionId: string;
          requestId: string;
          content: ContentBlock[];
        }) {
          assert.equal(childSessionId, session.id);
          restored++;
          session = Session.create(session.id, session.snapshotEvents());
          if (unrelatedTurn)
            emit('session/event', session, {
              type: 'turn/end',
              data: { turn: ++turn, reason: { kind: 'completed' } },
            });
          const message = createUserMessage({
            content,
            source: { kind: 'user', rpcId: requestId } as UserMessage['source'],
          });
          await deliver(message);
          return { messageId: message.id };
        },
      },
    } as unknown as Context;
    const host = { ctx, workspace, config: {} } as TavernHostRuntime;
    const designer = new DirectionDesignerAgent(() => host);
    const tools = designer.extraTools(ctx);
    const execute = (name: string, args: unknown) =>
      tools.find((tool) => tool.name === name)!.execute(args, { agent } as ToolRunContext);
    const wake = (packet: DirectorWakePacket) => designer.wake({ gameId, chapterId, packet });
    const plan = (nodes = [node]) => ({
      nodes,
      direction,
      emotionalComparison: '从试探走向信任',
      logicalComparison: '通过来信发现线索',
    });

    async function summarize(pacingObservation?: string) {
      const call = ToolCallId('summary-' + turn);
      session.append(
        'assistant/message',
        {
          turn,
          step: 1,
          stream: [],
          message: createMessage({
            role: 'assistant',
            source: { kind: 'model', provider: 'test', model: 'test' },
            content: [
              { type: 'text', text: '阿岚，本章刚开始，玩家想追问信件。' },
              { type: 'tool-call', id: call, name: 'summarize_recent_turns', arguments: '{}' },
            ],
          }),
        },
        { surfaceOp: 'append' },
      );
      await execute('summarize_recent_turns', {
        summary: '玩家问起信件',
        ...(pacingObservation ? { pacingObservation } : {}),
      });
      session.append(
        'tool/result',
        {
          turn,
          step: 1,
          message: createToolResultMessage({
            callId: call,
            isError: false,
            content: [{ type: 'text', text: '仅工具中出现' }],
          }),
        },
        { surfaceOp: 'append' },
      );
    }

    run = async () => {
      const before = JSON.stringify(session.deriveMessages());
      assert.doesNotMatch(before, /chapter_seed/);
      assert.equal((before.match(/chapter_init/g) ?? []).length, 1);
      assert.match(before, /2 正文.*1 玩家/);
      assert.match(before, gender === '男' ? /现在谁是女主角/ : /现在谁是男主角/);
      assert.doesNotMatch(before, gender === '男' ? /男主角/ : /女主角/);
      assert.doesNotMatch(before, /开场行动|河边的信|追问署名/);
      assert.match(String(await execute('read_chapter_turns', { startSeq: 2, endSeq: 2 })), /河边的信/);
      const page = JSON.parse(String(await execute('read_chapter_turns', { startSeq: 1, endSeq: 2 })));
      const tail = JSON.parse(String(await execute('read_chapter_turns', page.next)));
      assert.equal(page.items[0].text + tail.items[0].text, longTurn);
      assert.equal(tail.items[1].text, '河边的信');
      assert.equal(tail.next, null);
      await assert.rejects(execute('set_flow_nodes', plan()), /summarize_recent_turns/);
      await assert.rejects(execute('summarize_recent_turns', { summary: '有了一封信' }), /回答/);
      await summarize();
      await execute('set_flow_nodes', plan([node, { ...node, summary: '阿岚说明收信人是谁' }]));
    };
    const opening: DirectorWakePacket = {
      wakeReason: 'chapter_init',
      latestSeq: 3,
    };
    const [firstInit, duplicateInit] = await Promise.all([wake(opening), wake(opening)]);
    assert.equal(firstInit.action, 'set_flow_nodes');
    assert.equal(duplicateInit.action, 'already_initialized');
    assert.equal(restored, 0);
    assert.equal(duplicateInit.flow.designVersion, 1);
    assert.equal(workspace.readChapter(gameId, chapterId).activeWish, undefined);
    assert.equal(workspace.advanceChapterFlowNode(gameId, chapterId).currentNode?.summary, '阿岚说明收信人是谁');
    assert.equal(turn, 1);
    assert.equal(workspace.incrementChapterFlowTurn(gameId, chapterId).timedOut, false);
    assert.equal(workspace.incrementChapterFlowTurn(gameId, chapterId).timedOut, true);

    run = async () => {
      const history = JSON.stringify(session.deriveMessages());
      assert.match(history, /4 玩家/);
      assert.doesNotMatch(history, /tool-call|仅工具中出现|2 正文/);
      assert.match(history, /玩家想追问信件/);
      await summarize();
      await execute('keep_flow_nodes', { stageCue: '让阿岚主动开口' });
    };
    const kept = await wake({ wakeReason: 'flow_timeout', latestSeq: 4 });
    assert.equal(kept.flow.turnCounter, 0);
    assert.equal(kept.flow.currentNodeIndex, 1);
    assert.equal(kept.channelState.activeCue?.remainingTurns, 2);

    run = async () => {
      assert.match(JSON.stringify(session.deriveMessages().at(-1)), /从新到旧.*无/);
      await summarize('玩家会主动追问具体线索');
      await execute('set_flow_nodes', plan([{ ...node, summary: '阿岚说出寄信地点' }]));
    };
    const replaced = await wake({ wakeReason: 'flow_timeout', latestSeq: 4 });
    assert.equal(replaced.flow.currentNodeIndex, 1);
    assert.deepEqual(
      replaced.flow.nodes.map((item) => item.summary),
      [node.summary, '阿岚说出寄信地点'],
    );
    assert.match(workspace.readChapterFlowSummary(gameId, chapterId), /玩家会主动追问具体线索/);

    run = async () => {
      assert.match(JSON.stringify(session.deriveMessages()), /玩家心愿：找到寄信的人/);
      await summarize();
      await execute('set_flow_nodes', plan());
    };
    const wished = await wake({
      wakeReason: 'player_wish',
      wish: '找到寄信的人\n## 下一步\n听听他的解释',
      latestSeq: 4,
    });
    assert.equal(wished.flow.wishStatus, 'active');
    assert.equal(wished.flow.currentNodeIndex, 0);

    unrelatedTurn = true;
    endReason = 'max-tokens';
    run = async () => {
      await summarize();
      await execute('set_flow_nodes', plan());
    };
    await assert.rejects(wake({ wakeReason: 'player_wish', wish: '另一个心愿', latestSeq: 4 }), /未正常完成/);
    assert.equal(
      workspace.readChapter(gameId, chapterId).activeWish?.wish,
      '找到寄信的人\n## 下一步\n听听他的解释',
    );

    endReason = 'completed';
    assert.equal(workspace.advanceChapterFlowNode(gameId, chapterId).status, 'completed');
    const refilled = await wake({ wakeReason: 'flow_completed', latestSeq: 4 });
    assert.equal(refilled.flow.status, 'active');
    assert.equal(workspace.readChapter(gameId, chapterId).activeWish?.status, 'completed');
    for (let i = 0; i < 16; i++) await wake({ wakeReason: 'player_wish', wish: '继续调查', latestSeq: 4 });
    assert.equal(starts, 1);
    assert.ok(restored > 15);
    const version = workspace.readChapterFlow(gameId, chapterId)!.designVersion;
    const wishes = await Promise.all(
      ['找出寄信人', '听听阿岚的解释'].map((wish) => wake({ wakeReason: 'player_wish', wish, latestSeq: 4 })),
    );
    assert.deepEqual(
      wishes.map((result) => result.flow.designVersion),
      [version + 1, version + 2],
    );

    let archiveStarted = false;
    run = async () => {
      await summarize();
      await execute('set_flow_nodes', plan());
      archiveStarted = true;
    };
    await assert.rejects(
      designer.wake({
        gameId,
        chapterId,
        packet: { wakeReason: 'player_wish', latestSeq: 4 },
        beforeCommit: () => {
          if (archiveStarted) throw new Error('本章已开始整理');
        },
      }),
      /开始整理/,
    );
    assert.equal(workspace.readChapterFlow(gameId, chapterId)?.designVersion, version + 2);
    const previousId = agent.id;
    queryFailure = true;
    await assert.rejects(wake({ wakeReason: 'flow_timeout', latestSeq: 4 }), /temporarily unavailable/);
    assert.equal(workspace.readDirectionChannelState(gameId, chapterId).sessionId, previousId);
    assert.equal(starts, 1);
  });
}

test('Story routes only eligible completed turns to DirectionDesigner', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-flow-service-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new TavernService(new Context(), {
    workspaceDirectory: root,
    personaCapsDirectory: root,
    storyPreset: { get: () => 'SFW·AI助手' },
    models: { get: () => ({}) },
  });
  const { workspace } = service;
  const { gameId } = workspace.createGame();
  const { id: chapterId } = workspace.createChapter(gameId, { kind: 'mainline' });
  const sessionId = 'story-session';
  workspace.updateChapter(gameId, chapterId, (chapter) => {
    chapter.sessionId = sessionId;
  });

  const wakePackets: DirectorWakePacket[] = [];
  t.mock.method(service.directionDesigner, 'wake', async ({ packet }: DirectionWakeParams) => {
    wakePackets.push(packet);
    if (packet.wish) {
      return { flow: { wishId: 'wish-test', wish: packet.wish, wishStatus: 'active', createdAt: 'today' } };
    }
  });
  const turn = {
    gameId,
    chapterId,
    sessionId,
    playerInput: '我问起写信的人',
    assistantText: '阿岚望向窗外。',
    latestSeq: 2,
    flowTimedOut: false,
  };

  await service.onPlayerInput(turn);
  await service.onAgentOutput(turn);
  assert.equal(wakePackets[0]?.wakeReason, 'chapter_init');
  assert.equal('recentTurns' in wakePackets[0]!, false);

  const flowDir = workspace.chapterFlowDir(gameId, chapterId);
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(
    path.join(flowDir, 'FLOW.md'),
    [
      '---',
      'status: active',
      '---',
      '# 本章剧情流向节点',
      '## 玩家心愿',
      '知道信的来历',
      '## 节点序列',
      '### [old-1] maxTurns: 2 | owners: 阿岚',
      '阿岚打开信封',
      '',
      '### [old-2] maxTurns: 2 | owners: 阿岚',
      '阿岚解释信的来历',
      '',
    ].join('\n'),
  );
  assert.equal(workspace.readChapter(gameId, chapterId).activeWish?.status, 'active');

  workspace.advanceChapterFlowNode(gameId, chapterId);
  await service.onAgentOutput(turn);
  assert.equal(wakePackets.length, 1);

  await service.onAgentOutput({ ...turn, flowTimedOut: true });
  assert.equal(wakePackets.at(-1)?.wakeReason, 'flow_timeout');
  workspace.advanceChapterFlowNode(gameId, chapterId);
  await service.onAgentOutput(turn);
  assert.equal(wakePackets.at(-1)?.wakeReason, 'flow_completed');

  const wish = await service.flowWishSubmit({ dshSessionId: sessionId, wish: '和阿岚一起找寄信人' });
  assert.equal(wakePackets.at(-1)?.wakeReason, 'player_wish');
  assert.equal(wakePackets.at(-1)?.wish, wish.wish);
});

test('concurrent archive opens share the child and retain its source and draft', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-archive-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = new GameWorkspace(root);
  const { gameId } = workspace.createGame();
  const { id: chapterId } = workspace.createChapter(gameId, { kind: 'mainline' });
  const target = { gameId, chapterId };
  const source = workspace.snapshotChapterTranscript(gameId, chapterId, [{ role: 'user', text: '走到河边' }]);
  const parent = {
    id: 'story',
    session: {
      snapshotEvents: () => [
        {
          seq: 1,
          type: 'user/message',
          surfaceOp: 'append',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '走到河边' }] },
        },
      ],
    },
    model: { current: () => ({}) },
  };
  workspace.updateChapter(gameId, chapterId, (chapter) => {
    chapter.sourceId = source.id;
    chapter.sessionId = parent.id;
  });
  workspace.writeArchiveDraft(gameId, chapterId, {
    sourceId: source.id,
    continuation: '主角抵达河边',
    events: [],
    eventTransfers: [],
    subjects: [],
    changes: [],
  });

  let fail = true;
  const children: string[] = [];
  const ctx = {
    agents: { get: () => undefined },
    sessionController: { resolveAgent: async () => ({ agent: parent }) },
    sessionProjections: {
      snapshot: () => ({ values: { subagentCatalog: children.map((id) => ({ id, mode: 'continuable' })) } }),
    },
    subagents: {
      startActivation: async ({ childId }: { childId: string }) => {
        if (fail) throw new Error('provider unavailable');
        children.push(childId);
        return { result: Promise.resolve() };
      },
    },
  } as unknown as Context;
  const { ArchiveAgent } = await import('../src/agents/story/archive.ts');
  const archive = new ArchiveAgent(() => ({ ctx, workspace, config: {} }) as TavernHostRuntime);
  await assert.rejects(archive.openOrResumeArchiveSession(target), /provider unavailable/);
  assert.equal(workspace.readChapter(gameId, chapterId).summarySessionId, undefined);
  fail = false;
  const [first, second] = await Promise.all([
    archive.openOrResumeArchiveSession(target),
    archive.openOrResumeArchiveSession(target),
  ]);
  assert.deepEqual(children, [first.summarySessionId]);
  assert.equal(first.summarySessionId, second.summarySessionId);
  assert.equal(workspace.readChapterSource(gameId, chapterId).id, source.id);
  assert.equal(workspace.readArchiveDraftState(gameId, chapterId)?.continuation, '主角抵达河边');
});

test('each new story requires its own confirmed player gender and preserves it when editing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-gender-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = new GameWorkspace(root);
  const { gameId } = ws.createGame();
  const world = ws.worldDir(gameId);
  fs.writeFileSync(path.join(world, 'WORLD.md'), '# 渡口\n\n河岸的一座小镇');
  fs.writeFileSync(path.join(world, 'OPENING.md'), '# 开场\n\n船夫在岸边等候');
  const player = path.join(world, 'PROTAGONIST.md');
  fs.writeFileSync(player, '---\nname: 林\n---\n# 林\n\n渡船人');
  assert.throws(() => ws.confirmCoCreation(gameId), /性别/);
  fs.writeFileSync(player, '---\nname: 林\ngender: 女\n---\n# 林\n\n渡船人');
  ws.confirmCoCreation(gameId);
  const edited = ws.updatePlayerCharacter(gameId, { revision: 1, name: '小林', description: '收起船桨' });
  assert.equal(edited.gender, '女');
  const next = ws.createGame({ inheritSetupFromGameId: gameId });
  assert.equal(ws.readPlayerCharacter(next.gameId)?.name, '小林');
  assert.equal(next.readyToStart, false);
  assert.throws(() => ws.confirmCoCreation(next.gameId), /性别/);
});

test('the chapter transcript excludes rewound turns and tool chatter', async () => {
  const { extractChapterTranscript } = await import('../src/agents/story/story.ts');
  const text = (value: string) => [{ type: 'text', text: value }];
  const user = (seq: number, value: string) => ({
    seq,
    type: 'user/message',
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: text(value) },
  });
  const assistant = (seq: number, turn: number, value: string) => ({
    seq,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn, message: { content: text(value) } },
  });
  const end = (seq: number, turn: number) => ({
    seq,
    type: 'turn/end',
    data: { turn, reason: { kind: 'completed' } },
  });
  const turns = extractChapterTranscript([
    user(1, '走到河边'),
    assistant(2, 1, '旧正文'),
    end(3, 1),
    { seq: 4, type: 'user/message', data: { source: { kind: 'tavern-rewind', fromSeq: 1 } } },
    user(5, '走进书店'),
    assistant(6, 2, '查阅书店设定'),
    assistant(7, 2, '店主放下书'),
    end(8, 2),
  ]);
  assert.deepEqual(
    turns.map((turn) => [turn.seq, turn.text]),
    [
      [5, '走进书店'],
      [7, '店主放下书'],
    ],
  );
});
