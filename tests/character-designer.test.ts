import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TarvenHostRuntime } from '../src/agents/base.ts';
import { ConsultationReviewGate, type CharacterReviewRequest } from '../src/agents/designers/base.ts';
import {
  CharacterDesignerAgent,
  MAX_AVOID_LIST_ITEMS,
  assertConciseCharacterProposal,
  buildCharacterAvoidList,
  buildMinimalWorldContext,
  type CharacterProposal,
  type CharacterProposalRequest,
} from '../src/agents/designers/character.ts';
import { SceneDesignerAgent } from '../src/agents/designers/scene.ts';
import { createStoryTools } from '../src/tools/story-tools.ts';
import { GameWorkspace } from '../src/agents/workspace/index.ts';
import { parseMarkdownDocument } from '../src/agents/workspace/markdown.ts';
import {
  parseCharacterProposal,
  promoteCharacterProposal,
  writeCharacterProposal,
} from '../src/agents/workspace/staging.ts';
import type { CharacterCard, ConsultationReviewRow } from '../src/ui/remote.ts';

function makeTempDir(prefix = 'tarven-char-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidProposal(overrides: Partial<CharacterProposal> = {}): CharacterProposal {
  const name = overrides.name ?? '许知微';
  const personality =
    overrides.personality ??
    '- 底色：算账极准 / 话少直给\n- 反差：私下极怕黑，走夜路总攥着小手电';
  const appearance =
    overrides.appearance ??
    '- 头发与脸型：齐肩黑直发 / 窄鹅蛋脸\n- 五官身材皮肤：细长丹凤眼 / 清瘦微含胸 / 冷白肤色';
  const usualAttire =
    overrides.usualAttire ??
    '- 平日衣着：洗旧藏青工装衬衫配深灰长裤\n- 惯常配饰：左腕老式机械表，袖口常别圆珠笔';
  const dailyIdentity =
    overrides.dailyIdentity ?? '- 谋生与日常：老城区旧书店兼二手唱片店合伙人';

  const content =
    overrides.content ??
    [
      `# ${name}`,
      '',
      '## 性格',
      '',
      personality,
      '',
      '## 外貌',
      '',
      appearance,
      '',
      '## 常穿的打扮',
      '',
      usualAttire,
      '',
      '## 日常的身份',
      '',
      dailyIdentity,
    ].join('\n');

  return {
    name,
    gender: overrides.gender ?? '女',
    ageRange: overrides.ageRange ?? '二十六岁上下',
    personality,
    appearance,
    usualAttire,
    dailyIdentity,
    explorationKeywords: overrides.explorationKeywords ?? ['旧唱片', '怕黑账房'],
    rationale: overrides.rationale ?? '跨界组合精明账房与怕黑反差',
    content,
  };
}

function createRuntimeStub(rootDir: string, capsDir: string): TarvenHostRuntime {
  const workspace = new GameWorkspace(rootDir);
  const runtime: TarvenHostRuntime = {
    ctx: {} as any,
    config: {
      observerTimeoutMs: 60_000,
      workspaceDirectory: rootDir,
      personaCapsDirectory: capsDir,
      storyPreset: { get: () => 'SFW·AI助手' },
      models: { get: () => ({}) },
    },
    workspace,
    observers: {
      processFeedback: async () => ({ updatedSummary: false }),
      enqueueFeedback: (fb) => ({ accepted: true, feedbackEventId: fb.eventId }),
      withStablePlayer: async (_gameId, fn) => await fn(),
      buildTrailingPreferenceContext: () => '',
      getFailures: () => [],
      dispose: () => {},
    },
    reviews: null as any,
    resolveSession: () => {
      throw new Error('not bound');
    },
    tryResolveSession: () => undefined,
    getAgentByRole: () => {
      throw new Error('not bound');
    },
  };
  return runtime;
}

// ── 1. System Prompt Contract ────────────────────────────────────────────────

test('CharacterDesignerAgent system prompt is compact, uses XML blocks, enforces strict Caps-faithful single-prototype adaptation (翻译/截取/世界观适应, 严禁原创), and strict 4-field schema', () => {
  const root = makeTempDir();
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  try {
    const runtime = createRuntimeStub(root, capsDir);
    const designer = new CharacterDesignerAgent(() => runtime);
    const prompt = designer.buildSystemPrompt();

    const cjkCount = (prompt.match(/[\u4e00-\u9fff]/g) ?? []).length;
    assert.ok(
      cjkCount >= 300 && cjkCount <= 700,
      `Expected compact Chinese prompt [300, 700], got ${cjkCount}`,
    );

    // XML semantic isolation blocks
    for (const tag of ['<role>', '</role>', '<process>', '</process>', '<rules>', '</rules>', '<output>', '</output>']) {
      assert.ok(prompt.includes(tag), `System prompt must contain XML block ${tag}`);
    }

    // Strict Caps-faithful single-prototype rules (翻译 / 截取 / 世界观适应 / 严禁原创)
    assert.match(prompt, /翻译/);
    assert.match(prompt, /截取/);
    assert.match(prompt, /世界观适应/);
    assert.match(prompt, /严禁自己编写原创人设|严禁原创与拼凑/);
    assert.match(prompt, /单个原型|选定\s*1\s*个/);
    assert.match(prompt, /search\/personality\/human\//);
    assert.match(prompt, /shuf/);
    assert.match(prompt, /不沿用原作角色名/);

    // Removed AI-slop cross-pollination / multi-candidate invention instructions
    for (const removed of ['跨界组合', '内部构思 3 个候选', '随机抽取 2–3 条无关条目', '原创人物设定设计师']) {
      assert.equal(prompt.includes(removed), false, `System prompt must not include old invention wording: ${removed}`);
    }

    // Strict 4 sections present
    for (const heading of ['## 性格', '## 外貌', '## 常穿的打扮', '## 日常的身份']) {
      assert.ok(prompt.includes(heading), `System prompt must specify ${heading}`);
    }
    assert.ok(prompt.includes('ageRange:'));

    // Dropped legacy sections & frontmatter removed
    for (const removed of [
      '## 身份与背景',
      '## 外貌与穿搭',
      '## 性格与处事',
      '## 相关线索与物品',
      'affiliations:',
      'candidateKeywords:',
    ]) {
      assert.equal(prompt.includes(removed), false, `System prompt must not include dropped field ${removed}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 2. avoidList Repulsion Building ──────────────────────────────────────────

test('buildCharacterAvoidList extracts concise (日常身份 / 核心性格) repulsion tags without names/IDs and caps at 6', () => {
  const makeCard = (id: string, name: string, dailyIdentity: string, personality: string): CharacterCard => ({
    id,
    type: 'character',
    name,
    gender: '女',
    affiliations: [],
    content: [
      `# ${name}`,
      '',
      '## 性格',
      '',
      `- 底色：${personality}`,
      '',
      '## 外貌',
      '',
      '- 头发：黑短发',
      '',
      '## 常穿的打扮',
      '',
      '- 衣着：深蓝外套',
      '',
      '## 日常的身份',
      '',
      `- 谋生：${dailyIdentity}`,
    ].join('\n'),
  });

  const cards: CharacterCard[] = [
    makeCard('protagonist', '主角本人', '自由摄影师', '随性散漫'),
    makeCard('char-1', '林见月', '旧书店合伙人', '嘴硬心细'),
    makeCard('char-2', '周砚', '夜市修表匠', '寡言慢热'),
    makeCard('char-3', '沈梨', '社区兽医助理', '外热内冷'),
    makeCard('char-4', '唐昭', '植物园标本整理员', '执拗克制'),
    makeCard('char-5', '顾青', '渡口早点摊主', '爽快记仇'),
    makeCard('char-6', '宋听雨', '电台深夜导播', '惫懒敏锐'),
    makeCard('char-7', '陈白露', '古籍修复学徒', '洁癖毒舌'),
    makeCard('char-8', '梁穗', '长途货车调度员', '风风火火'),
  ];

  const avoid = buildCharacterAvoidList(cards, { excludeId: 'char-2' });
  assert.equal(avoid.length, MAX_AVOID_LIST_ITEMS);
  assert.equal(avoid[0], '旧书店合伙人 / 嘴硬心细');
  assert.equal(avoid.some((t) => t.includes('夜市修表匠')), false, 'excluded character must be omitted');
  assert.equal(avoid.some((t) => t.includes('自由摄影师')), false, 'protagonist must be omitted');

  // Verify zero character names or internal IDs leak into repulsion tags
  for (const tag of avoid) {
    assert.equal(/char-|subj-|林见月|周砚|沈梨|唐昭|顾青|宋听雨|陈白露/.test(tag), false, `Tag leaked name/ID: ${tag}`);
  }

  // Legacy card format still extracts repulsion tags gracefully
  const legacyAvoid = buildCharacterAvoidList([
    {
      id: 'char-legacy',
      name: '旧档案角色',
      content: '# 旧档案角色\n\n## 身份与背景\n- 码头抄录员\n\n## 性格与处事\n- 精明谨慎',
    },
  ]);
  assert.deepEqual(legacyAvoid, ['码头抄录员 / 精明谨慎']);
});

// ── 3. Input Contract: constraints + minimal WORLD.md summary + avoidList (no plot/direction/subject dump) ──

test('CharacterDesignerAgent.generateProposal injects constraints, minimal WORLD.md summary for world adaptation, and avoidList without leaking direction/plot/subjects', async () => {
  const root = makeTempDir();
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    const runtime = createRuntimeStub(root, capsDir);
    const ws = runtime.workspace;
    ws.createGame({ gameId: 'g-min', title: '雾港迷案' });
    ws.writeWorldMd(
      'g-min',
      '# 雾港迷案\n\n- 世界基调：蒸汽朋克海港与盐铁垄断。（由玩家提供）\n- 社会格局：港口商会割据。（由玩家确认，归属 collective）',
    );
    ws.writeDirectionMd('g-min', 'SECRET_DIRECTION_DO_NOT_LEAK 悬疑冷硬基调');
    fs.writeFileSync(
      path.join(ws.worldDir('g-min'), 'OPENING.md'),
      '# 开篇情境\n\nSECRET_OPENING_PLOT_DO_NOT_LEAK 码头枪战',
      'utf-8',
    );
    ws.upsertSubject('g-min', {
      id: 'subj-guild',
      name: '海盐商盟',
      kind: 'collective',
      knownFacts: 'SECRET_GUILD_FACT_DO_NOT_LEAK 控制北码头仓税',
    });
    ws.upsertSubject('g-min', {
      id: 'subj-npc',
      name: '戴斗笠的过客',
      kind: 'individual',
      knownFacts: '在雨夜借过一次伞',
    });

    // buildMinimalWorldContext strips provenance tags and stays compact
    const minimalWorld = buildMinimalWorldContext(ws.readWorldMd('g-min'));
    assert.ok(minimalWorld.includes('蒸汽朋克海港与盐铁垄断'));
    assert.equal(minimalWorld.includes('由玩家提供'), false);
    assert.equal(minimalWorld.includes('collective'), false);

    // Promote 2 existing characters so avoidList has repulsion tags
    writeCharacterProposal(
      ws,
      'g-min',
      'rev-seed-1',
      makeValidProposal({
        name: '苏晚',
        dailyIdentity: '- 谋生：老厂区配钥匙匠',
        personality: '- 底色：嘴毒手巧',
        content: undefined,
      }),
    );
    promoteCharacterProposal(ws, 'g-min', 'rev-seed-1', { charId: 'char-suwan' });

    writeCharacterProposal(
      ws,
      'g-min',
      'rev-seed-2',
      makeValidProposal({
        name: '韩澈',
        gender: '男',
        ageRange: '三十出头',
        dailyIdentity: '- 谋生：夜班货运调度',
        personality: '- 底色：表面散漫实则较真',
        content: undefined,
      }),
    );
    promoteCharacterProposal(ws, 'g-min', 'rev-seed-2', { charId: 'char-hanche' });

    const designer = new CharacterDesignerAgent(() => runtime);
    let capturedPrompt = '';
    let capturedLabel = '';
    (designer as any).runOneShotSubagent = async (params: { prompt: string; label: string; cwd: string }) => {
      capturedPrompt = params.prompt;
      capturedLabel = params.label;
      writeCharacterProposal(ws, 'g-min', 'rev-new-1', makeValidProposal());
      return { childSessionId: 'child-1' };
    };

    const req: CharacterProposalRequest = {
      reviewId: 'rev-new-1',
      gameId: 'g-min',
      chapterId: 'ch-001',
      parentSessionId: 'sess-story-1',
      gender: '女',
      ageRange: '二十五岁左右',
      constraints: '落魄的旧贵族继承人',
    };

    const proposal = await designer.generateProposal(req);
    assert.equal(proposal.name, '许知微');
    assert.equal(proposal.ageRange, '二十六岁上下');
    assert.equal(capturedLabel, '角色设计：女·二十五岁左右');

    // Minimal input + constraints + compact world summary + avoidList + Caps-faithful directive present
    assert.ok(capturedPrompt.includes('性别：女'));
    assert.ok(capturedPrompt.includes('大致年龄：二十五岁左右'));
    assert.ok(capturedPrompt.includes('已知事实约束（仅限客观事实）：落魄的旧贵族继承人'));
    assert.ok(capturedPrompt.includes('世界观摘要'));
    assert.ok(capturedPrompt.includes('蒸汽朋克海港与盐铁垄断'));
    assert.ok(capturedPrompt.includes(capsDir));
    assert.ok(capturedPrompt.includes('避撞原型清单'));
    assert.ok(capturedPrompt.includes('老厂区配钥匙匠 / 嘴毒手巧'));
    assert.ok(capturedPrompt.includes('夜班货运调度 / 表面散漫实则较真'));
    assert.ok(capturedPrompt.includes('翻译、截取、世界观适应'));
    assert.equal(capturedPrompt.includes('跨界组合'), false);
    assert.equal(capturedPrompt.includes('内部构思 3 个候选'), false);

    // ZERO direction/opening/existingSubjects/existing-character-name dump
    for (const forbidden of [
      'SECRET_DIRECTION_DO_NOT_LEAK',
      'SECRET_OPENING_PLOT_DO_NOT_LEAK',
      'SECRET_GUILD_FACT_DO_NOT_LEAK',
      'subj-guild',
      '海盐商盟',
      'collective',
      'char-suwan',
      '苏晚',
      '韩澈',
      '当前故事情境',
      '人物定位与出场缘由',
      'affiliations',
    ]) {
      assert.equal(
        capturedPrompt.includes(forbidden),
        false,
        `Prompt must NOT leak direction/plot/subject dump: ${forbidden}`,
      );
    }

    // Blank gender or ageRange rejected loudly
    await assert.rejects(
      () => designer.generateProposal({ ...req, reviewId: 'rev-bad-1', gender: '  ' }),
      /缺少性别/,
    );
    await assert.rejects(
      () => designer.generateProposal({ ...req, reviewId: 'rev-bad-2', ageRange: '' }),
      /缺少大致年龄/,
    );

    // Upgrading an existing subject passes only minimal name/impression (no internal ID)
    let subjectPrompt = '';
    (designer as any).runOneShotSubagent = async (params: { prompt: string }) => {
      subjectPrompt = params.prompt;
      writeCharacterProposal(ws, 'g-min', 'rev-subj-1', makeValidProposal({ name: '程渡' }));
      return { childSessionId: 'child-2' };
    };
    await designer.generateProposal({
      ...req,
      reviewId: 'rev-subj-1',
      subjectId: 'subj-npc',
    });
    assert.ok(subjectPrompt.includes('戴斗笠的过客'));
    assert.equal(subjectPrompt.includes('subj-npc'), false, 'must not inject internal subject ID');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 4. validateAgentExecution (bash exploration gate) ────────────────────────

test('CharacterDesignerAgent requires at least one bash tool call before completing proposal', () => {
  const root = makeTempDir();
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });
  try {
    const runtime = createRuntimeStub(root, capsDir);
    const designer = new CharacterDesignerAgent(() => runtime);

    const noBashAgent = {
      session: {
        snapshotEvents: () => [{ type: 'tool/call', data: { name: 'write' } }],
      },
    } as any;
    const problem = (designer as any).validateAgentExecution(noBashAgent);
    assert.ok(problem && problem.includes('bash'), 'must reject when bash was never called');

    const withBashAgent = {
      session: {
        snapshotEvents: () => [
          { type: 'tool/call', data: { name: 'bash' } },
          { type: 'tool/call', data: { name: 'write' } },
        ],
      },
    } as any;
    assert.equal((designer as any).validateAgentExecution(withBashAgent), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 5. 4-Field parseCharacterProposal & promoteCharacterProposal ─────────────

test('writeCharacterProposal, parseCharacterProposal, and promoteCharacterProposal enforce strict 4-field schema', () => {
  const root = makeTempDir();
  try {
    const ws = new GameWorkspace(root);
    ws.createGame({ gameId: 'g-schema', title: '测试' });

    const valid = makeValidProposal();
    writeCharacterProposal(ws, 'g-schema', 'rev-ok', valid);

    const parsed = parseCharacterProposal(ws, 'g-schema', 'rev-ok');
    assert.equal(parsed.name, valid.name);
    assert.equal(parsed.gender, valid.gender);
    assert.equal(parsed.ageRange, valid.ageRange);
    assert.equal(parsed.personality, valid.personality);
    assert.equal(parsed.appearance, valid.appearance);
    assert.equal(parsed.usualAttire, valid.usualAttire);
    assert.equal(parsed.dailyIdentity, valid.dailyIdentity);
    assert.deepEqual(parsed.explorationKeywords, valid.explorationKeywords);
    assert.equal(parsed.rationale, valid.rationale);

    // Reject missing ageRange
    const missingAgeDir = ws.stagingDir('g-schema', 'rev-no-age');
    fs.mkdirSync(missingAgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(missingAgeDir, 'PROPOSAL.md'),
      [
        '---',
        'name: 无龄',
        'gender: 女',
        '---',
        '# 无龄',
        '## 性格',
        '- 冷静',
        '## 外貌',
        '- 短发',
        '## 常穿的打扮',
        '- 灰衬衫',
        '## 日常的身份',
        '- 图书管理员',
      ].join('\n'),
    );
    assert.throws(() => parseCharacterProposal(ws, 'g-schema', 'rev-no-age'), /ageRange/);

    // Reject legacy sections (`## 身份与背景`, `## 外貌与穿搭`, `## 性格与处事`, `## 相关线索与物品`)
    const legacyDir = ws.stagingDir('g-schema', 'rev-legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'PROPOSAL.md'),
      [
        '---',
        'name: 旧格式',
        'gender: 男',
        'ageRange: 三十岁',
        '---',
        '# 旧格式',
        '## 身份与背景',
        '- 船工',
        '## 外貌与穿搭',
        '- 高瘦',
        '## 性格与处事',
        '- 寡言',
      ].join('\n'),
    );
    assert.throws(() => parseCharacterProposal(ws, 'g-schema', 'rev-legacy'), /未允许的章节/);

    // Reject missing one of the 4 sections (`## 常穿的打扮`)
    const missingAttireDir = ws.stagingDir('g-schema', 'rev-no-attire');
    fs.mkdirSync(missingAttireDir, { recursive: true });
    fs.writeFileSync(
      path.join(missingAttireDir, 'PROPOSAL.md'),
      [
        '---',
        'name: 缺穿搭',
        'gender: 女',
        'ageRange: 二十出头',
        '---',
        '# 缺穿搭',
        '## 性格',
        '- 爽快',
        '## 外貌',
        '- 卷发',
        '## 日常的身份',
        '- 花店店员',
      ].join('\n'),
    );
    assert.throws(() => parseCharacterProposal(ws, 'g-schema', 'rev-no-attire'), /常穿的打扮/);

    // Promote to character card + subject record + cleanup staging
    const card = promoteCharacterProposal(ws, 'g-schema', 'rev-ok', { charId: 'char-xzw' });
    assert.equal(card.id, 'char-xzw');
    assert.equal(card.name, '许知微');
    assert.equal(card.gender, '女');

    const rawCardFile = fs.readFileSync(path.join(ws.charactersDir('g-schema'), 'char-xzw.md'), 'utf-8');
    const cardDoc = parseMarkdownDocument(rawCardFile);
    assert.equal(cardDoc.frontmatter.ageRange, '二十六岁上下');
    assert.equal('affiliations' in cardDoc.frontmatter, false, 'promoted card frontmatter must drop affiliations');
    assert.deepEqual([...cardDoc.sections.keys()], ['性格', '外貌', '常穿的打扮', '日常的身份']);

    // Subject auto-created as explicit Root/Owner
    const subj = ws.getSubject('g-schema', 'char-xzw');
    assert.equal(subj.name, '许知微');
    assert.equal(subj.kind, 'individual');
    assert.ok(subj.knownFacts.includes('旧书店'));

    // Staging dir cleaned up
    assert.equal(fs.existsSync(ws.stagingDir('g-schema', 'rev-ok')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 6. assertConciseCharacterProposal Validation ─────────────────────────────

test('assertConciseCharacterProposal accepts valid 4-field cards and rejects missing, bloated, extra-plot-backstory, and metadata-leaking cards', () => {
  // Valid concise 4-field card passes
  assert.doesNotThrow(() => assertConciseCharacterProposal(makeValidProposal()));

  // Missing ageRange or required 4-field content fails
  assert.throws(() => assertConciseCharacterProposal(makeValidProposal({ ageRange: '' })), /ageRange/);
  assert.throws(
    () =>
      assertConciseCharacterProposal(
        makeValidProposal({ usualAttire: '', content: '' }),
      ),
    /常穿的打扮/,
  );
  assert.throws(
    () =>
      assertConciseCharacterProposal(
        makeValidProposal({ dailyIdentity: '', content: '' }),
      ),
    /日常的身份/,
  );

  // Bloated long prose fails
  assert.throws(
    () =>
      assertConciseCharacterProposal(
        makeValidProposal({
          personality:
            '她是一个在霓虹雨夜里独自守着秘密的复杂女子，总是习惯在微笑背后隐藏自己沉重的过去，每当旁人试图靠近时就会立刻筑起冰冷的防线，令人既着迷又望而却步。',
          content: '',
        }),
      ),
    /过长|逗号/,
  );

  // Bloated multi-bullet section exceeding per-section cap fails
  const bloatedIdentity = Array.from(
    { length: 10 },
    (_, i) => `- 履历${i + 1}：曾在南港旧书局与北街印刷厂辗转打工数年`,
  ).join('\n');
  assert.throws(
    () =>
      assertConciseCharacterProposal(
        makeValidProposal({
          dailyIdentity: bloatedIdentity,
          content: '',
        }),
      ),
    /篇幅过长/,
  );

  // Extra plot-backstory section fails
  const withBackstorySection = [
    '# 许知微',
    '',
    '## 性格',
    '- 底色：算账极准',
    '',
    '## 外貌',
    '- 头发：黑直发',
    '',
    '## 常穿的打扮',
    '- 衣着：藏青衬衫',
    '',
    '## 日常的身份',
    '- 谋生：旧书店合伙人',
    '',
    '## 背景故事',
    '- 三年前被陷害入狱，今夜潜入仓库寻找真凶',
  ].join('\n');
  assert.throws(
    () => assertConciseCharacterProposal(makeValidProposal({ content: withBackstorySection })),
    /未定义的章节「## 背景故事」/,
  );

  // Preamble backstory paragraph under `# Name` fails
  const withPreamble = [
    '# 许知微',
    '',
    '她刚被关进地牢，正等着主角前来搭救。',
    '',
    '## 性格',
    '- 底色：冷静',
    '',
    '## 外貌',
    '- 头发：黑直发',
    '',
    '## 常穿的打扮',
    '- 衣着：藏青衬衫',
    '',
    '## 日常的身份',
    '- 谋生：旧书店合伙人',
  ].join('\n');
  assert.throws(
    () => assertConciseCharacterProposal(makeValidProposal({ content: withPreamble })),
    /导语或剧情背景段落/,
  );

  // Metadata leak fails
  assert.throws(
    () =>
      assertConciseCharacterProposal(
        makeValidProposal({
          dailyIdentity: '- 谋生：根据 PROFILE.md 设定的旧书店老板',
          content: '',
        }),
      ),
    /PROFILE\.md|泄露|内部/,
  );
});

// ── 7. ConsultationReviewGate.runCharacterReview Flow ────────────────────────

test('ConsultationReviewGate.runCharacterReview runs minimal CharacterReviewRequest and promotes 4-field card on accept', async () => {
  const root = makeTempDir();
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    const runtime = createRuntimeStub(root, capsDir);
    const ws = runtime.workspace;
    ws.createGame({ gameId: 'g-gate', title: '审核测试' });

    const charDesigner = new CharacterDesignerAgent(() => runtime);
    const sceneDesigner = new SceneDesignerAgent(() => runtime);
    const gate = new ConsultationReviewGate(
      () => runtime,
      () => charDesigner,
      () => sceneDesigner,
    );

    let capturedReq: CharacterProposalRequest | undefined;
    (charDesigner as any).runOneShotSubagent = async () => {
      const review = gate.state('sess-1')[0]!;
      writeCharacterProposal(ws, 'g-gate', review.id, makeValidProposal());
      return { childSessionId: 'child-gate-1' };
    };
    const origGenerate = charDesigner.generateProposal.bind(charDesigner);
    charDesigner.generateProposal = async (req: CharacterProposalRequest) => {
      capturedReq = req;
      return origGenerate(req);
    };

    const reviewReq: CharacterReviewRequest = {
      gameId: 'g-gate',
      chapterId: 'ch-001',
      parentSessionId: 'sess-1',
      callId: 'call-char-1',
      gender: '女',
      ageRange: '二十六岁上下',
      signal: new AbortController().signal,
    };

    const pendingPromise = gate.runCharacterReview(reviewReq);

    // Wait briefly for generating -> pending transition
    await new Promise((r) => setTimeout(r, 20));
    const rows = gate.state('sess-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'pending');
    assert.equal(capturedReq?.gender, '女');
    assert.equal(capturedReq?.ageRange, '二十六岁上下');

    // Public output has 4 clean sections and hides internal fields
    const pub = rows[0]!.output as any;
    assert.equal(pub.name, '许知微');
    assert.equal(pub.gender, '女');
    assert.equal(pub.ageRange, '二十六岁上下');
    assert.ok(pub.personality.includes('算账极准'));
    assert.ok(pub.appearance.includes('齐肩黑直发'));
    assert.ok(pub.usualAttire.includes('藏青工装衬衫'));
    assert.ok(pub.dailyIdentity.includes('旧书店'));
    assert.equal('explorationKeywords' in pub, false);
    assert.equal('rationale' in pub, false);
    assert.equal('affiliations' in pub, false);

    // Accept review
    await gate.decide({
      dshSessionId: 'sess-1',
      id: rows[0]!.id,
      version: 1,
      action: 'accept',
    });

    const resolved = (await pendingPromise) as { reviewStatus: string; character: CharacterCard };
    assert.equal(resolved.reviewStatus, 'accepted');
    assert.equal(resolved.character.name, '许知微');

    const exposures = ws.listObservationEvents('g-gate').filter((e) => e.kind === 'Exposure');
    assert.equal(exposures.length, 1);
    assert.deepEqual(exposures[0]!.payload.explorationKeywords, ['旧唱片', '怕黑账房']);
    assert.equal('candidateKeywords' in exposures[0]!.payload, false);

    gate.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 8. ConsultationCard UI Rendering ─────────────────────────────────────────

test('ConsultationCard renders 4 clean sections + name/gender/ageRange with --dsw-* tokens and hides internal metadata', async () => {
  const bundled = await build({
    entryPoints: [path.resolve('src/ui/ConsultationUi.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
  });

  const requireFromHere = createRequire(import.meta.url);
  const reactJsxRuntime = requireFromHere('react/jsx-runtime');
  const mod = { exports: {} as Record<string, any> };
  const customRequire = (specifier: string) => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return reactJsxRuntime;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Button: ({ children, ...props }: any) => React.createElement('button', props, children),
      };
    }
    return requireFromHere(specifier);
  };

  vm.runInNewContext(bundled.outputFiles[0]!.text, {
    module: mod,
    exports: mod.exports,
    require: customRequire,
  });

  const { ConsultationCard } = mod.exports;

  const row: ConsultationReviewRow = {
    id: 'rev-ui-1',
    gameId: 'g-1',
    sessionId: 'sess-ui',
    callId: 'call-ui-1',
    tool: 'design_character',
    version: 1,
    status: 'pending',
    output: {
      name: '许知微',
      gender: '女',
      ageRange: '二十六岁上下',
      personality: '- 底色：算账极准 / 话少直给',
      appearance: '- 头发：齐肩黑直发',
      usualAttire: '- 衣着：洗旧藏青工装衬衫',
      dailyIdentity: '- 谋生：旧书店合伙人',
      content: '',
      // Simulated leaked internal fields that must never render
      explorationKeywords: ['SECRET_EXPLORE_KW'],
      rationale: 'SECRET_INTERNAL_RATIONALE',
      affiliations: ['subj-hidden-99'],
    } as any,
    history: [],
  };

  const controller = {
    getSnapshot: () => ({ consultations: new Map([['sess-ui', [row]]]) }),
    subscribe: () => () => {},
    refreshConsultations: async () => {},
  };

  const html = renderToStaticMarkup(
    React.createElement(ConsultationCard, {
      sessionId: 'sess-ui',
      callId: 'call-ui-1',
      toolName: 'design_character',
      block: { callId: 'call-ui-1', name: 'design_character' },
      controller,
    }),
  );

  // Header & 4 clean sections rendered
  assert.ok(html.includes('许知微'));
  assert.ok(html.includes('女'));
  assert.ok(html.includes('二十六岁上下'));
  for (const label of ['性格', '外貌', '常穿的打扮', '日常的身份']) {
    assert.ok(html.includes(`data-section="${label}"`), `UI must render section ${label}`);
  }
  assert.ok(html.includes('算账极准'));
  assert.ok(html.includes('齐肩黑直发'));
  assert.ok(html.includes('洗旧藏青工装衬衫'));
  assert.ok(html.includes('旧书店合伙人'));

  // Uses --dsw-* native design tokens
  assert.ok(html.includes('--dsw-alias-'));

  // Hides internal metadata and filenames
  for (const hidden of ['SECRET_EXPLORE_KW', 'SECRET_INTERNAL_RATIONALE', 'subj-hidden-99', 'PROPOSAL.md', '身份与背景']) {
    assert.equal(html.includes(hidden), false, `UI must hide internal/dropped text: ${hidden}`);
  }

  // Settled accepted block with `{ reviewStatus: 'accepted', character }` also renders 4 sections
  const emptyController = {
    getSnapshot: () => ({ consultations: new Map() }),
    subscribe: () => () => {},
    refreshConsultations: async () => {},
  };
  const settledHtml = renderToStaticMarkup(
    React.createElement(ConsultationCard, {
      sessionId: 'sess-ui',
      callId: 'call-ui-2',
      toolName: 'design_character',
      block: {
        kind: 'tool-result',
        callId: 'call-ui-2',
        name: 'design_character',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              reviewStatus: 'accepted',
              character: {
                id: 'char-xzw',
                name: '许知微',
                gender: '女',
                ageRange: '二十六岁上下',
                content: makeValidProposal().content,
              },
            }),
          },
        ],
      },
      controller: emptyController,
    }),
  );
  assert.ok(settledHtml.includes('已接受并收录至设定集'));
  assert.ok(settledHtml.includes('data-section="常穿的打扮"'));
  assert.ok(settledHtml.includes('data-section="日常的身份"'));
  assert.equal(settledHtml.includes('char-xzw'), false, 'settled UI must hide internal char ID');
});

// ── 9. End-to-End constraints Forwarding & Concurrent Multi-Call design_character ──

test('design_character is concurrency-safe, forwards constraints end-to-end (initial + retry), and 2 concurrent calls spawn 2 distinct SubAgents simultaneously', async () => {
  const root = makeTempDir();
  const capsDir = path.join(root, 'caps');
  fs.mkdirSync(capsDir, { recursive: true });

  try {
    const runtime = createRuntimeStub(root, capsDir);
    const ws = runtime.workspace;
    ws.createGame({ gameId: 'g-concurrent', title: '路过的魔王' });
    ws.writeWorldMd('g-concurrent', '# 路过的魔王\n\n- 世界基调：剑与魔法的旧世界。（由玩家提供）');
    const chapter = ws.createChapter('g-concurrent', { kind: 'mainline' });

    const charDesigner = new CharacterDesignerAgent(() => runtime);
    const sceneDesigner = new SceneDesignerAgent(() => runtime);
    const gate = new ConsultationReviewGate(
      () => runtime,
      () => charDesigner,
      () => sceneDesigner,
    );
    (runtime as any).reviews = gate;
    (runtime as any).resolveSession = (sessionId: string) => ({
      gameId: 'g-concurrent',
      chapterId: chapter.id,
      phase: 'playing',
      sessionId,
    });

    const spawned: Array<{ label: string; prompt: string; cwd: string; childId: string }> = [];
    const gateRelease = Promise.withResolvers<void>();
    const twoSpawned = Promise.withResolvers<void>();

    (charDesigner as any).runOneShotSubagent = async (params: { label: string; prompt: string; cwd: string }) => {
      const childId = `child-${spawned.length + 1}`;
      spawned.push({ ...params, childId });
      if (spawned.length === 2) {
        twoSpawned.resolve();
      }
      // Pause first two concurrent spawns together to prove both run in parallel
      if (spawned.length <= 2) {
        await gateRelease.promise;
      }
      const reviewId = path.basename(params.cwd);
      const name = params.prompt.includes('被当作奴隶的公主') ? '莉雅' : '赫拉';
      writeCharacterProposal(
        ws,
        'g-concurrent',
        reviewId,
        makeValidProposal({
          name,
          ageRange: params.prompt.includes('十七八岁') ? '十七八岁' : '二十五六岁',
          content: undefined,
        }),
      );
      return { childSessionId: childId };
    };

    const tools = createStoryTools(() => runtime);
    const designCharacter = tools.find((t) => t.name === 'design_character')!;
    const consultScene = tools.find((t) => t.name === 'consult_scene')!;

    // Verify DSH batch concurrency contract
    assert.equal(designCharacter.isConcurrencySafe?.({ gender: '女', ageRange: '十七八岁' }), true);
    assert.equal(consultScene.isConcurrencySafe?.({ name: '刑场', spaceType: '坡地' }), false);

    const mockAgent = {
      id: 'sess-story-concurrent',
      session: { id: 'sess-story-concurrent', snapshotEvents: () => [] },
    };

    // Launch TWO consecutive design_character calls concurrently (just like DSH parallel batch)
    const call1 = designCharacter.execute(
      { gender: '女', ageRange: '十七八岁', constraints: '被当作奴隶的公主，此刻正被吊在刑架上' },
      { callId: 'call_01', agent: mockAgent, signal: new AbortController().signal } as any,
    );
    const call2 = designCharacter.execute(
      { gender: '女', ageRange: '二十五六岁' },
      { callId: 'call_02', agent: mockAgent, signal: new AbortController().signal } as any,
    );

    // BOTH subagents must spawn concurrently BEFORE either review is accepted!
    await twoSpawned.promise;
    assert.equal(spawned.length, 2);
    assert.notEqual(spawned[0]!.cwd, spawned[1]!.cwd);
    assert.equal(gate.state('sess-story-concurrent').length, 2);

    // Verify constraints reached subagent #1 and world summary reached both
    const sub1 = spawned.find((s) => s.prompt.includes('十七八岁'))!;
    const sub2 = spawned.find((s) => s.prompt.includes('二十五六岁'))!;
    assert.ok(sub1.prompt.includes('被当作奴隶的公主，此刻正被吊在刑架上'), 'constraints must reach subagent prompt');
    assert.ok(sub1.prompt.includes('剑与魔法的旧世界'), 'minimal world summary must reach subagent #1');
    assert.ok(sub2.prompt.includes('剑与魔法的旧世界'), 'minimal world summary must reach subagent #2');
    assert.equal(sub2.prompt.includes('已知事实约束'), false);

    // Let both subagents finish writing PROPOSAL.md
    gateRelease.resolve();
    for (
      let i = 0;
      i < 30 && gate.state('sess-story-concurrent').some((r) => r.status !== 'pending');
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const pendingRows = gate.state('sess-story-concurrent');
    assert.equal(pendingRows.length, 2);
    const row1 = pendingRows.find((r) => r.callId === 'call_01')!;
    const row2 = pendingRows.find((r) => r.callId === 'call_02')!;
    assert.equal(row1.status, 'pending');
    assert.equal(row2.status, 'pending');

    // Retry row1 -> constraints MUST STILL be forwarded on retry!
    await gate.decide({
      dshSessionId: 'sess-story-concurrent',
      id: row1.id,
      version: 1,
      action: 'retry',
      preference: '更冷静一点',
    });
    assert.equal(spawned.length, 3);
    assert.ok(
      spawned[2]!.prompt.includes('被当作奴隶的公主，此刻正被吊在刑架上'),
      'constraints must persist across retries',
    );
    assert.ok(spawned[2]!.prompt.includes('更冷静一点'));

    // Accept both reviews independently
    await gate.decide({ dshSessionId: 'sess-story-concurrent', id: row2.id, version: 1, action: 'accept' });
    await gate.decide({ dshSessionId: 'sess-story-concurrent', id: row1.id, version: 2, action: 'accept' });

    const [res1Raw, res2Raw] = (await Promise.all([call1, call2])) as [string, string];
    const res1 = JSON.parse(res1Raw);
    const res2 = JSON.parse(res2Raw);
    assert.equal(res1.reviewStatus, 'accepted');
    assert.equal(res1.character.name, '莉雅');
    assert.equal(res2.reviewStatus, 'accepted');
    assert.equal(res2.character.name, '赫拉');
    assert.equal(ws.listCharacters('g-concurrent').length, 2);

    gate.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
