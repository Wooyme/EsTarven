import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveModelRoute } from '../src/agents/base.ts';
import { resolveDshProfile, setupDshProfile } from '../src/agents/profile.ts';
import { MAX_SUMMARY_BULLETS, validateObserverDirectory } from '../src/agents/observers/base.ts';
import {
  DEFAULT_PROFILE_MD,
  DEFAULT_WRITING_SUMMARY_MD,
  GameWorkspace,
  isDefaultOnlyProfileMd,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  writeFileAtomic,
} from '../src/agents/workspace.ts';
import { STRICT_NARRATIVE_LEAK_CATEGORIES, validateNoMetadataLeak } from '../src/validators/metadata-leak.ts';
import { OBSERVER_DOMAINS, TARVEN_RPC_METHODS } from '../src/ui/remote.ts';

function withTempWorkspace(fn: (ws: GameWorkspace, root: string) => void | Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-ws-test-'));
    try {
      const ws = new GameWorkspace(dir);
      await fn(ws, dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('Markdown frontmatter and section parser handles both JSON-inline and hand-written YAML blocks', () => {
  const handWritten = `---
name: 河畔磨坊
spaceType: 建筑
parentSceneId: null
newSubject:
  name: 磨坊老匠人
  kind: individual
  knownFacts: 守着旧水车磨面粉的老人
---

# 河畔磨坊

## 空间结构

木梁石砌的双层水磨坊。

## 氛围与细节

空气里浮着麦粉香气与水车吱呀声。
`;
  const parsed = parseMarkdownDocument(handWritten);
  assert.equal(parsed.title, '河畔磨坊');
  assert.equal(parsed.frontmatter.spaceType, '建筑');
  assert.equal(parsed.frontmatter.parentSceneId, null);
  assert.deepEqual(parsed.frontmatter.newSubject, {
    name: '磨坊老匠人',
    kind: 'individual',
    knownFacts: '守着旧水车磨面粉的老人',
  });
  assert.equal(parsed.sections.get('空间结构'), '木梁石砌的双层水磨坊。');

  const roundTrip = parseMarkdownDocument(
    serializeMarkdownDocument({
      frontmatter: { id: 's1', tags: ['清晨', '河岸'] },
      title: '测试标题',
      preamble: '导言段落',
      sections: [['第一节', '内容 A']],
    }),
  );
  assert.equal(roundTrip.title, '测试标题');
  assert.equal(roundTrip.preamble, '导言段落');
  assert.deepEqual(roundTrip.frontmatter.tags, ['清晨', '河岸']);
  assert.equal(roundTrip.sections.get('第一节'), '内容 A');
});

test(
  'Co-creation direct Markdown persistence validates required files and initializes protagonist & Chapter 1',
  withTempWorkspace((ws) => {
    const game = ws.createGame({ gameId: 'g1', title: '未命名篇章' });
    assert.equal(game.phase, 'co_creation');
    assert.equal(game.readyToStart, false);

    assert.throws(() => ws.confirmCoCreation('g1'), /确认世界背景、玩家姓名/);

    // Simulate CoCreationAgent editing files in `games/g1/world/` directly
    writeFileAtomic(path.join(ws.worldDir('g1'), 'WORLD.md'), '# 雾港日常\n\n一座终年多雾的海边小城。\n');
    writeFileAtomic(
      path.join(ws.worldDir('g1'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 林深\n---\n\n# 林深\n\n刚搬来海边开旧书店的外乡人。\n',
    );
    writeFileAtomic(path.join(ws.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n梅雨初歇的清晨，书店门铃第一次响起。\n');
    ws.upsertSubject('g1', {
      id: 'harbor-assoc',
      name: '码头商行',
      kind: 'collective',
      knownFacts: '管理旧港区仓库租赁的本地商行',
    });

    const ready = ws.getGame('g1');
    assert.equal(ready.title, '雾港日常');
    assert.equal(ready.readyToStart, true);

    const confirmed = ws.confirmCoCreation('g1');
    assert.equal(confirmed.game.phase, 'playing');
    assert.equal(confirmed.game.coCreationConfirmed, true);
    assert.equal(confirmed.chapter.kind, 'mainline');
    assert.equal(confirmed.chapter.number, 1);
    assert.match(confirmed.chapter.opening ?? '', /书店门铃/);

    const protagonistSubj = ws.getSubject('g1', 'protagonist');
    assert.equal(protagonistSubj.name, '林深');
    assert.equal(ws.listSubjects('g1').length, 2);
  }),
);

test(
  'Scene staging proposal enforces Subject ownership, rejects invalid newSubject fields, and supports scene trail rewind',
  withTempWorkspace((ws) => {
    ws.createGame({ gameId: 'g1' });
    writeFileAtomic(path.join(ws.worldDir('g1'), 'WORLD.md'), '# 雾港\n\n海港小镇。\n');
    writeFileAtomic(path.join(ws.worldDir('g1'), 'PROTAGONIST.md'), '---\nrevision: 1\nname: 林深\n---\n\n书店店主。\n');
    writeFileAtomic(path.join(ws.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n清晨。\n');
    const { chapter } = ws.confirmCoCreation('g1');

    // Reject missing owner
    writeFileAtomic(
      path.join(ws.stagingDir('g1', 'rev-bad-1'), 'PROPOSAL.md'),
      '---\nname: 旧栈桥\nspaceType: 户外\n---\n\n# 旧栈桥\n\n## 空间结构\n\n木栈道\n\n## 氛围与细节\n\n潮湿海风\n',
    );
    assert.throws(() => ws.parseSceneProposal('g1', 'rev-bad-1'), /ownerId.*newSubject/);

    // Reject character sheet fields smuggled into newSubject
    writeFileAtomic(
      path.join(ws.stagingDir('g1', 'rev-bad-2'), 'PROPOSAL.md'),
      `---
name: 灯塔值班室
spaceType: 室内
newSubject:
  name: 守塔人
  kind: individual
  knownFacts: 夜间值守灯塔
  appearance: 高瘦白发
---

# 灯塔值班室

## 空间结构

圆形石屋

## 氛围与细节

煤油灯微光
`,
    );
    assert.throws(() => ws.parseSceneProposal('g1', 'rev-bad-2'), /不允许的字段 appearance/);

    // Valid proposal with newSubject
    ws.writeSceneProposal('g1', 'rev-ok-1', {
      name: '街角面包房',
      spaceType: '店铺',
      parentSceneId: null,
      structure: '前店后炉的临街小铺。',
      atmosphere: '刚出炉的麦香混着雨气。',
      newSubject: {
        name: '面包房老板娘',
        kind: 'individual',
        knownFacts: '每天五点起床烤面包的本地妇人',
      },
    });
    const bakery = ws.promoteSceneProposal('g1', 'rev-ok-1', {
      chapterId: chapter.id,
      sceneId: 'scene-bakery',
      operationSeq: 5,
    });
    assert.equal(bakery.ownerName, '面包房老板娘');
    assert.equal(fs.existsSync(ws.stagingDir('g1', 'rev-ok-1')), false);

    // Second child scene owned by protagonist
    ws.writeSceneProposal('g1', 'rev-ok-2', {
      name: '旧书店阁楼',
      spaceType: '室内',
      parentSceneId: null,
      structure: '堆满木箱与旧刊物的斜顶阁楼。',
      atmosphere: '安静微尘。',
      ownerId: 'protagonist',
    });
    ws.promoteSceneProposal('g1', 'rev-ok-2', {
      chapterId: chapter.id,
      sceneId: 'scene-attic',
      operationSeq: 12,
    });
    assert.equal(ws.getScenePosition('g1', chapter.id).currentSceneId, 'scene-attic');

    // Rewind turn at seq 10 -> reverts chapter position back to bakery!
    const rewound = ws.rewindScenePosition('g1', chapter.id, 10);
    assert.equal(rewound.currentSceneId, 'scene-bakery');
  }),
);

test(
  'Character staging promotion upgrades simple Subject, transfers EventLog/Scene/Setting ownership, and archives chapters cleanly',
  withTempWorkspace((ws) => {
    ws.createGame({ gameId: 'g1' });
    writeFileAtomic(path.join(ws.worldDir('g1'), 'WORLD.md'), '# 雾港\n\n海港小镇。\n');
    writeFileAtomic(path.join(ws.worldDir('g1'), 'PROTAGONIST.md'), '---\nrevision: 1\nname: 林深\n---\n\n书店店主。\n');
    writeFileAtomic(path.join(ws.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n清晨。\n');
    const { chapter } = ws.confirmCoCreation('g1');

    // Simple subject created via scene
    ws.writeSceneProposal('g1', 'rev-scene', {
      name: '钟表铺',
      spaceType: '店铺',
      parentSceneId: null,
      structure: '挂满摆钟的狭长铺面。',
      atmosphere: '滴答声此起彼伏。',
      newSubject: {
        name: '修表学徒',
        kind: 'individual',
        knownFacts: '戴单片眼镜的年轻修表匠',
      },
    });
    const clockShop = ws.promoteSceneProposal('g1', 'rev-scene', {
      chapterId: chapter.id,
      sceneId: 'scene-clock',
      operationSeq: 2,
    });
    const simpleSubjId = clockShop.ownerId;
    ws.upsertWorldSetting('g1', {
      id: 'set-bell',
      title: '正午报时惯例',
      ownerIds: [simpleSubjId],
      content: '钟表铺每天正午校准街区挂钟。',
    });

    // Snapshot & archive Chapter 1 with an event owned by simpleSubjId
    const snap = ws.snapshotChapterTranscript('g1', chapter.id, [
      { role: 'user', text: '我推门走进钟表铺询问旧怀表。', seq: 1 },
      { role: 'assistant', text: '年轻学徒抬起头，接过怀表仔细端详齿轮。', messageId: 'm-1', seq: 2 },
    ]);
    ws.updateChapter('g1', chapter.id, (c) => {
      c.sourceId = snap.id;
    });
    ws.writeArchiveDraft('g1', chapter.id, {
      sourceId: snap.id,
      continuation: '林深把怀表留在钟表铺检修。',
      events: [
        {
          id: 'evt-1',
          chapterId: chapter.id,
          text: '林深将旧怀表交给修表学徒检查。',
          ownerIds: ['protagonist', simpleSubjId],
          sourceRanges: [{ startLine: 1, endLine: snap.lineCount }],
        },
      ],
      subjects: [],
      eventTransfers: [],
      changes: [],
    });
    const archivedCh1 = ws.publishChapterArchive('g1', chapter.id, 1);
    assert.equal(archivedCh1.status, 'archived');

    // Start Chapter 2 and upgrade simpleSubjId -> full Character `char-arthur`
    const ch2 = ws.createChapter('g1', { kind: 'mainline', opening: '次日午后取表。' });
    const snapshotBefore = ws.getSubject('g1', simpleSubjId);
    ws.writeCharacterProposal('g1', 'rev-char', {
      name: '阿瑟',
      gender: '男',
      ageRange: '二十出头',
      personality: '专注寡言，聊起齿轮机械会滔滔不绝',
      appearance: '棕发微卷，鼻梁有雀斑，指节修长沾油污',
      usualAttire: '深褐亚麻衬衫，棕色皮围裙，右眼挂黄铜放大镜',
      dailyIdentity: '旧街区钟表铺学徒',
      content: '',
      explorationKeywords: ['细节控'],
      rationale: '契合安静日常氛围',
    });

    const card = ws.promoteCharacterProposal('g1', 'rev-char', {
      charId: 'char-arthur',
      fromSubjectId: simpleSubjId,
      expectedSubjectSnapshot: snapshotBefore,
    });
    assert.equal(card.id, 'char-arthur');
    assert.equal(ws.hasSubject('g1', simpleSubjId), false);
    assert.equal(ws.hasSubject('g1', 'char-arthur'), true);
    assert.equal(ws.getScene('g1', 'scene-clock').ownerId, 'char-arthur');
    assert.deepEqual(ws.listWorldSettings('g1')[0].ownerIds, ['char-arthur']);
    assert.deepEqual(ws.readChapter('g1', chapter.id).events[0].ownerIds, ['protagonist', 'char-arthur']);

    // Verify parallel episode (`单元剧`) works alongside mainline ch2 and forbids subject/setting changes
    const ep1 = ws.createChapter('g1', {
      kind: 'episode',
      characterIds: ['char-arthur'],
      locationId: 'scene-clock',
      opening: '雨夜修表闲谈。',
    });
    assert.equal(ep1.kind, 'episode');
    const epSnap = ws.snapshotChapterTranscript('g1', ep1.id, [
      { role: 'user', text: '递上一杯热茶。' },
      { role: 'assistant', text: '阿瑟道谢后放下镊子。' },
    ]);
    ws.updateChapter('g1', ep1.id, (c) => {
      c.sourceId = epSnap.id;
    });
    ws.writeArchiveDraft('g1', ep1.id, {
      sourceId: epSnap.id,
      continuation: '茶尽夜深。',
      events: [
        {
          id: 'ep-evt-1',
          chapterId: ep1.id,
          text: '雨夜递茶闲谈。',
          ownerIds: ['protagonist', 'char-arthur'],
          sourceRanges: [{ startLine: 1, endLine: epSnap.lineCount }],
        },
      ],
      subjects: [{ id: 'illegal-subj', name: '路人', kind: 'individual', knownFacts: '不应允许' }],
      eventTransfers: [],
      changes: [],
    });
    assert.throws(() => ws.parseArchiveDraft('g1', ep1.id), /单元剧不能新增或修改主体/);
    assert.ok(ch2.id);
  }),
);

test(
  'New-story preference inheritance copies strictly the 16 Markdown files and isolates event logs',
  withTempWorkspace((ws, root) => {
    ws.createGame({ gameId: 'source-game', title: '旧篇章' });
    for (const domain of OBSERVER_DOMAINS) {
      const dir = ws.observerDir('source-game', domain);
      writeFileAtomic(path.join(dir, 'MEMORY.md'), `# 长期偏好记忆\n\n${domain}-memory\n`);
      writeFileAtomic(path.join(dir, 'HYPOTHESES.md'), `# 待验证偏好假设\n\n${domain}-hyp\n`);
      writeFileAtomic(path.join(dir, 'SUMMARY.md'), `# 当前偏好摘要\n\n- 偏爱细腻的${domain}描写\n`);
    }
    const profileMd = ws.rebuildProfileMd('source-game');
    assert.match(profileMd, /人物偏好/);
    ws.recordFeedback({
      gameId: 'source-game',
      uiEntry: 'message_plot',
      target: { type: 'story_message', id: 'msg-1' },
      domain: 'plot',
      polarity: 'like',
      freeText: '节奏自然',
    });
    ws.saveTextSnapshot('source-game', { messageId: 'msg-1', text: '正文快照' });

    ws.createGame({ gameId: 'new-game', title: '新篇章', inheritFromGameId: 'source-game' });
    assert.equal(ws.readProfileMd('new-game'), profileMd);
    for (const domain of OBSERVER_DOMAINS) {
      const docs = ws.readObserverDocs('new-game', domain);
      assert.match(docs.memoryMd, new RegExp(`${domain}-memory`));
      assert.match(docs.hypothesesMd, new RegExp(`${domain}-hyp`));
      assert.match(docs.summaryMd, new RegExp(`偏爱细腻的${domain}描写`));
    }
    assert.equal(ws.listObservationEvents('new-game').length, 0);
    assert.equal(ws.readTextSnapshot('new-game', 'msg-1'), undefined);

    // Also verify DshProfile & ModelRoute & RPC descriptor count
    const profilePaths = resolveDshProfile(root, { DSH_HOME: path.join(root, '.dsh-test'), TARVEN_PROFILE: 'EsTarven' });
    setupDshProfile(profilePaths);
    assert.equal(fs.existsSync(path.join(profilePaths.profileDir, 'package.json')), true);
    assert.equal(
      fs.realpathSync(path.join(profilePaths.profileDir, 'node_modules', 'dsh-tarven-plugin')),
      fs.realpathSync(root),
    );
    assert.deepEqual(
      resolveModelRoute(
        { models: { get: () => ({ story: { provider: 'deepseek-official', model: 'deepseek-chat' } }) } },
        'story',
        { provider: 'fallback', model: 'fallback-m' },
      ),
      { provider: 'deepseek-official', model: 'deepseek-chat' },
    );
    assert.equal(TARVEN_RPC_METHODS.includes('entitiesUpsert' as any), false);
    assert.equal(TARVEN_RPC_METHODS.includes('gamesCoCreateDraft' as any), false);
    assert.equal(TARVEN_RPC_METHODS.includes('flowWishSubmit'), true);
    assert.equal(TARVEN_RPC_METHODS.includes('wishAssistantOpen' as any), false);
    assert.equal(TARVEN_RPC_METHODS.includes('wishAssistantConfirm' as any), false);
    assert.ok(TARVEN_RPC_METHODS.includes('gamesDelete'));
    assert.equal(TARVEN_RPC_METHODS.length, 21);
  }),
);

test(
  'Opening setup inheritance uses fresh defaults for missing legacy files and validates the source first',
  withTempWorkspace((ws) => {
    assert.throws(
      () => ws.createGame({ gameId: 'new-game', inheritSetupFromGameId: 'missing-game' }),
      /继承来源篇章不存在/,
    );
    assert.equal(fs.existsSync(ws.gameDir('new-game')), false);

    ws.createGame({ gameId: 'old-game', title: '旧篇章' });
    const inheritedWorld = '# 港口旧事\n\n行会负责管理港口。\n';
    ws.writeWorldMd('old-game', inheritedWorld);
    fs.unlinkSync(path.join(ws.worldDir('old-game'), 'DIRECTION.md'));
    const game = ws.createGame({ gameId: 'new-game', inheritSetupFromGameId: 'old-game' });
    assert.equal(ws.readDirectionMd(game.gameId), '# 本篇故事基调\n');
    assert.equal(ws.readWorldMd(game.gameId), inheritedWorld);
    assert.equal(game.readyToStart, false);
  }),
);

test(
  'Chapter-isolated FLOW.md and FLOW_SUMMARY.md support dynamic maxTurns, single-node advancement, timer timeout, and wish replacement',
  withTempWorkspace((ws) => {
    ws.createGame({ gameId: 'g-flow', title: '雾港钟楼' });
    writeFileAtomic(path.join(ws.worldDir('g-flow'), 'WORLD.md'), '# 雾港钟楼\n\n海边小镇。\n');
    writeFileAtomic(
      path.join(ws.worldDir('g-flow'), 'PROTAGONIST.md'),
      '---\nrevision: 1\nname: 林深\n---\n\n钟表匠学徒。\n',
    );
    writeFileAtomic(path.join(ws.worldDir('g-flow'), 'OPENING.md'), '# 开篇情境\n\n雨夜值守钟楼。\n');
    const { chapter: ch1 } = ws.confirmCoCreation('g-flow');
    ws.writeCharacterProposal('g-flow', 'rev-c1', {
      name: '阿瑟',
      gender: '男',
      ageRange: '二十多岁',
      personality: '温和细心',
      appearance: '短褐发，戴银框眼镜',
      usualAttire: '灰马甲配白衬衫',
      dailyIdentity: '修表匠',
      content: '',
      explorationKeywords: [],
      rationale: '',
    });
    const charArthur = ws.promoteCharacterProposal('g-flow', 'rev-c1', { charId: 'char-arthur' });
    ws.writeSceneProposal('g-flow', 'rev-s1', {
      name: '钟楼一层',
      spaceType: '室内',
      parentSceneId: null,
      ownerId: 'protagonist',
      structure: '- 木梯与修表台',
      atmosphere: '- 钟摆声',
    });
    const sceneTower = ws.promoteSceneProposal('g-flow', 'rev-s1', {
      chapterId: ch1.id,
      sceneId: 'scene-tower',
    });
    const ch2 = ws.createChapter('g-flow', {
      kind: 'episode',
      title: '单元剧 晨雾集市',
      characterIds: [charArthur.id],
      locationId: sceneTower.id,
    });

    // Write and parse a staging flow proposal
    ws.writeFlowProposal('g-flow', 'rev-flow-1', {
      emotionalComparison: '- 当前雨夜独处偏冷清，心愿希望转为热闹重逢，需先由声响引发好奇再自然相认',
      logicalComparison: '- 钟楼偏僻，需借海雾浓重、巡夜人避雨敲门契机引入新访客',
      nodes: [
        {
          id: 'node-1',
          maxTurns: 2,
          ownerNames: ['林深', '巡夜人老周'],
          summary: '钟楼下传来避雨敲门声，巡夜人老周带来码头新客问路的消息',
        },
        {
          id: 'node-2',
          maxTurns: 4,
          ownerNames: ['林深', '远道修钟师苏瑾'],
          summary: '远道修钟师苏瑾登楼借宿并出示旧怀表信物',
        },
      ],
    });

    const promoted = ws.promoteFlowProposal('g-flow', ch1.id, 'rev-flow-1', {
      wish: '希望有一位远道而来的修钟师登门拜访',
      wishStartSeq: 6,
      lastDesignSeq: 6,
    });
    assert.equal(promoted.status, 'active');
    assert.equal(promoted.currentNodeIndex, 0);
    assert.equal(promoted.turnCounter, 0);
    assert.equal(promoted.designVersion, 1);
    assert.equal(promoted.nodes.length, 2);
    assert.equal(promoted.nodes[0]!.maxTurns, 2);
    assert.equal(promoted.nodes[1]!.maxTurns, 4);

    // Chapter isolation: ch2 has no flow or flow summary
    assert.equal(ws.readChapterFlow('g-flow', ch2.id), null);
    assert.equal(ws.readChapterFlowSummary('g-flow', ch2.id), '');
    assert.equal(ws.readChapter('g-flow', ch1.id).activeWish?.wish, '希望有一位远道而来的修钟师登门拜访');
    assert.equal(ws.readChapter('g-flow', ch2.id).activeWish, undefined);

    // Turn 1 without advancing: counter becomes 1 (< maxTurns 2 -> not timed out)
    const tick1 = ws.incrementChapterFlowTurn('g-flow', ch1.id, 8);
    assert.equal(tick1.timedOut, false);
    assert.equal(tick1.flow?.turnCounter, 1);

    // Undo decrements counter back to 0
    assert.equal(ws.decrementChapterFlowTurn('g-flow', ch1.id)?.turnCounter, 0);

    // Two turns without advancing -> counter reaches maxTurns (2) -> timedOut = true
    assert.equal(ws.incrementChapterFlowTurn('g-flow', ch1.id, 10).timedOut, false);
    const tick2 = ws.incrementChapterFlowTurn('g-flow', ch1.id, 12);
    assert.equal(tick2.timedOut, true);
    assert.equal(tick2.flow?.turnCounter, 2);

    // Reset timer keeps current node index 0 and sets turnCounter = 0
    const reset = ws.resetChapterFlowTimer('g-flow', ch1.id);
    assert.equal(reset?.currentNodeIndex, 0);
    assert.equal(reset?.turnCounter, 0);

    // Advance node 1 -> moves to node 2 (index 1), resets turnCounter = 0, records lastAdvanceSeq = 14
    const adv1 = ws.advanceChapterFlowNode('g-flow', ch1.id, 14);
    assert.equal(adv1.status, 'advanced');
    assert.equal(adv1.currentNode?.id, 'node-2');
    assert.equal(adv1.flow.currentNodeIndex, 1);
    assert.equal(adv1.flow.turnCounter, 0);

    // Increment with same userSeq (14) as lastAdvanceSeq is a no-op
    const sameTurnTick = ws.incrementChapterFlowTurn('g-flow', ch1.id, 14);
    assert.equal(sameTurnTick.timedOut, false);
    assert.equal(sameTurnTick.flow?.turnCounter, 0);

    // Advance final node -> status becomes 'completed'
    const adv2 = ws.advanceChapterFlowNode('g-flow', ch1.id, 16);
    assert.equal(adv2.status, 'completed');
    assert.equal(adv2.currentNode, null);
    assert.equal(ws.readChapterFlow('g-flow', ch1.id)?.status, 'completed');
  }),
);

test(
  'Mainline chapter characterIds & Archive nextCharacterIds enforce full-character boundary (excluding simple subjects and protagonist)',
  withTempWorkspace((ws) => {
    ws.createGame({ gameId: 'g-next-char', title: '旅伴测试' });
    ws.writeWorldMd('g-next-char', '# 旅伴测试\n\n雾港纪事。');
    ws.updatePlayerCharacter('g-next-char', {
      revision: 1,
      name: '林深',
      description: '旅人。',
    });
    fs.writeFileSync(path.join(ws.worldDir('g-next-char'), 'OPENING.md'), '# 开篇情境\n\n抵达码头。\n');
    const { chapter: ch1 } = ws.confirmCoCreation('g-next-char');

    // Register a simple subject (`subj-baker`) and a full character (`char-arthur`)
    ws.upsertSubject('g-next-char', {
      id: 'subj-baker',
      name: '面包房婶婶',
      kind: 'individual',
      knownFacts: '街角卖热面包的婶婶。',
    });
    ws.writeCharacterProposal('g-next-char', 'rev-arthur', {
      name: '阿瑟',
      gender: '男',
      ageRange: '二十出头',
      personality: '温和细心',
      appearance: '戴铜框眼镜，肤色偏白',
      usualAttire: '深蓝工装外套',
      dailyIdentity: '年轻修表匠',
      content: '',
      explorationKeywords: [],
      rationale: '',
    });
    const charArthur = ws.promoteCharacterProposal('g-next-char', 'rev-arthur', {
      charId: 'char-arthur',
    });

    const snap = ws.snapshotChapterTranscript('g-next-char', ch1.id, [
      { role: 'user', text: '和阿瑟在码头道别，约好明日同行。' },
      { role: 'assistant', text: '阿瑟点头收拾工具箱，面包房婶婶远远挥手。' },
    ]);
    ws.updateChapter('g-next-char', ch1.id, (c) => {
      c.sourceId = snap.id;
      c.summarySessionId = 'sess-sum-1';
    });

    // Archive draft rejects simple subject (`subj-baker`) or `protagonist` in `nextCharacterIds`
    ws.writeArchiveDraft('g-next-char', ch1.id, {
      sourceId: snap.id,
      continuation: '林深与阿瑟在码头约定次日清晨同行。',
      events: [
        {
          id: 'evt-1',
          chapterId: ch1.id,
          text: '林深与阿瑟约定明日同行。',
          ownerIds: ['protagonist', charArthur.id],
          sourceRanges: [{ startLine: 1, endLine: 4 }],
        },
      ],
      subjects: [],
      eventTransfers: [],
      changes: [],
      nextCharacterIds: ['subj-baker'],
    });
    assert.throws(
      () => ws.parseArchiveDraft('g-next-char', ch1.id),
      /必须是已建档的完整人物（主体不算人物/,
    );

    ws.writeArchiveDraft('g-next-char', ch1.id, {
      sourceId: snap.id,
      continuation: '林深与阿瑟在码头约定次日清晨同行。',
      events: [
        {
          id: 'evt-1',
          chapterId: ch1.id,
          text: '林深与阿瑟约定明日同行。',
          ownerIds: ['protagonist', charArthur.id],
          sourceRanges: [{ startLine: 1, endLine: 4 }],
        },
      ],
      subjects: [],
      eventTransfers: [],
      changes: [],
      nextCharacterIds: ['protagonist'],
    });
    assert.throws(
      () => ws.parseArchiveDraft('g-next-char', ch1.id),
      /不含主角 protagonist/,
    );

    // Valid full character ID (`char-arthur`) parses and publishes to CHAPTER.md
    ws.writeArchiveDraft('g-next-char', ch1.id, {
      sourceId: snap.id,
      continuation: '林深与阿瑟在码头约定次日清晨同行。',
      events: [
        {
          id: 'evt-1',
          chapterId: ch1.id,
          text: '林深与阿瑟约定明日同行。',
          ownerIds: ['protagonist', charArthur.id],
          sourceRanges: [{ startLine: 1, endLine: 4 }],
        },
      ],
      subjects: [],
      eventTransfers: [],
      changes: [],
      nextCharacterIds: [charArthur.id],
    });
    const archivedCh1 = ws.publishChapterArchive('g-next-char', ch1.id);
    assert.deepEqual(archivedCh1.nextCharacterIds, ['char-arthur']);
    assert.deepEqual(ws.readChapter('g-next-char', ch1.id).nextCharacterIds, ['char-arthur']);

    // `createChapter` for mainline rejects simple subject and protagonist, but accepts valid full characters or `[]`
    assert.throws(
      () =>
        ws.createChapter('g-next-char', {
          kind: 'mainline',
          characterIds: ['subj-baker'],
        }),
      /主体不算人物/,
    );
    assert.throws(
      () =>
        ws.createChapter('g-next-char', {
          kind: 'mainline',
          characterIds: ['protagonist'],
        }),
      /主体不算人物/,
    );

    const ch2 = ws.createChapter('g-next-char', {
      kind: 'mainline',
      characterIds: [charArthur.id],
      opening: '次日清晨码头出发',
    });
    assert.deepEqual(ch2.characterIds, ['char-arthur']);
    assert.deepEqual(ws.readChapter('g-next-char', ch2.id).characterIds, ['char-arthur']);
  }),
);

test(
  'New game without inheritance seeds default anti-AI-slop writing preference, while inheritance preserves custom or cleared writing SUMMARY.md',
  withTempWorkspace((ws) => {
    ws.createGame({ gameId: 'fresh-game', title: '新开篇章' });

    const writingDocs = ws.readObserverDocs('fresh-game', 'writing');
    assert.equal(writingDocs.summaryMd, DEFAULT_WRITING_SUMMARY_MD);
    assert.equal(writingDocs.memoryMd, '# 长期偏好记忆\n');
    assert.equal(writingDocs.hypothesesMd, '# 待验证偏好假设\n');
    assert.equal(ws.readProfileMd('fresh-game'), DEFAULT_PROFILE_MD);
    assert.equal(isDefaultOnlyProfileMd(ws.readProfileMd('fresh-game')), true);
    assert.match(ws.readProfileMd('fresh-game'), /## 文笔偏好/);
    assert.match(writingDocs.summaryMd, /不是……而是……/);
    assert.match(writingDocs.summaryMd, /段尾总结升华/);

    // Other 4 domains remain cleanly unseeded
    for (const domain of OBSERVER_DOMAINS) {
      if (domain === 'writing') continue;
      const docs = ws.readObserverDocs('fresh-game', domain);
      assert.equal(docs.summaryMd, '# 当前偏好摘要\n');
      assert.equal(docs.memoryMd, '# 长期偏好记忆\n');
      assert.equal(docs.hypothesesMd, '# 待验证偏好假设\n');
    }

    // Default preset satisfies bullet cap, directory validation, and zero metadata leaks
    const bulletLines = DEFAULT_WRITING_SUMMARY_MD.split('\n').filter((line) => /^- \S/.test(line));
    assert.ok(bulletLines.length >= 5 && bulletLines.length <= 7);
    assert.ok(bulletLines.length <= MAX_SUMMARY_BULLETS);
    assert.equal(validateObserverDirectory(ws.observerDir('fresh-game', 'writing')), undefined);
    assert.deepEqual(
      validateNoMetadataLeak(DEFAULT_WRITING_SUMMARY_MD, {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      }),
      [],
    );

    // Custom writing preference in source game is preserved untouched on inheritance
    const customWritingSummary = '# 当前偏好摘要\n\n- 偏爱冷硬短句与高密度对白。\n';
    writeFileAtomic(path.join(ws.observerDir('fresh-game', 'writing'), 'SUMMARY.md'), customWritingSummary);
    const customProfile = ws.rebuildProfileMd('fresh-game');
    assert.equal(isDefaultOnlyProfileMd(customProfile), false);

    ws.createGame({ gameId: 'inherited-custom', title: '继承自定义', inheritFromGameId: 'fresh-game' });
    assert.equal(ws.readObserverDocs('inherited-custom', 'writing').summaryMd, customWritingSummary);
    assert.equal(ws.readProfileMd('inherited-custom'), customProfile);

    // Explicitly cleared writing preference in source game is also preserved (not overwritten with default)
    writeFileAtomic(path.join(ws.observerDir('fresh-game', 'writing'), 'SUMMARY.md'), '# 当前偏好摘要\n');
    ws.rebuildProfileMd('fresh-game');
    ws.createGame({ gameId: 'inherited-empty', title: '继承清空', inheritFromGameId: 'fresh-game' });
    assert.equal(ws.readObserverDocs('inherited-empty', 'writing').summaryMd, '# 当前偏好摘要\n');
    assert.equal(ws.readProfileMd('inherited-empty'), '# 阅读偏好画像\n');
  }),
);
