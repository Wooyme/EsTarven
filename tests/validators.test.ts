import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { assertConciseCharacterProposal } from '../src/agents/designers/character.ts';
import { assertConciseSceneProposal } from '../src/agents/designers/scene.ts';
import {
  ALL_METADATA_LEAK_CATEGORIES,
  DEFAULT_LEAK_CATEGORIES,
  MAX_CHARACTER_CLAUSE_UNITS,
  MAX_SCENE_CLAUSE_UNITS,
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertConciseProse,
  assertConciseTags,
  assertNoIssues,
  assertNoMetadataLeak,
  assertProportionalLength,
  assertSafeIdentifier,
  assertSingleLineLength,
  characterSectionConcisenessPolicy,
  computeProportionalCap,
  countEffectiveUnits,
  countNonWhitespaceChars,
  firstIssueMessage,
  firstMetadataLeakMessage,
  hasCalledAnyTool,
  measureSourceUnits,
  normalizeSingleLine,
  sceneFieldConcisenessPolicy,
  stripMetadataLeaks,
  stripSourceSpeakerPrefix,
  validateConciseProse,
  validateConciseTags,
  validateNoMetadataLeak,
  validateProportionalLength,
  validateRequiredToolCalls,
  validateSafeIdentifier,
  validateSingleLineLength,
  type ValidationIssue,
} from '../src/validators/index.ts';

test('src/validators stays strictly environment-agnostic (zero node:* imports and strict 5-file boundary)', () => {
  const validatorsDir = path.resolve(import.meta.dirname, '../src/validators');
  const files = fs
    .readdirSync(validatorsDir)
    .filter((f) => f.endsWith('.ts'))
    .sort();

  assert.deepEqual(files, [
    'conciseness.ts',
    'identifier-safety.ts',
    'index.ts',
    'metadata-leak.ts',
    'types.ts',
  ]);

  for (const file of files) {
    const content = fs.readFileSync(path.join(validatorsDir, file), 'utf-8');
    assert.doesNotMatch(
      content,
      /from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/,
      `${file} must not import any node:* module`,
    );
  }
});

test('types.ts & index.ts align ValidationIssue across all three validator purposes', () => {
  assert.equal(firstIssueMessage([]), undefined);
  assert.doesNotThrow(() => assertNoIssues([]));

  const issues: ValidationIssue[] = [
    ...validateSingleLineLength('', { label: '标题', allowEmpty: false }),
    ...validateNoMetadataLeak('见 PROFILE.md'),
    ...[validateSafeIdentifier('../bad', { label: 'ID' })].filter(
      (x): x is NonNullable<typeof x> => Boolean(x),
    ),
  ];

  assert.equal(issues.length, 3);
  assert.deepEqual(
    issues.map((i) => i.purpose),
    ['conciseness', 'metadata_leak', 'identifier_safety'],
  );
  assert.match(firstIssueMessage(issues) ?? '', /标题/);
  assert.throws(() => assertNoIssues(issues), /标题/);
});

test('Purpose 1 (conciseness.ts): effective unit counting, single-line normalization, prose policies, tags, and proportional cap', () => {
  // 1. Semantic unit & non-whitespace counting
  assert.equal(countEffectiveUnits(''), 0);
  assert.equal(countEffectiveUnits('**茶铺掌柜**'), 4);
  assert.equal(countEffectiveUnits('[港口地图](https://example.com/a/b/c/very-long-url)'), 4);
  assert.equal(countEffectiveUnits('https://example.com/very/long/path?x=1'), 2);
  assert.equal(countEffectiveUnits('No.1892 货栈钥匙'), 6); // "No.1892" folds to 2 + 4 CJK chars = 6
  assert.equal(countEffectiveUnits('A1 区'), 2); // "A1" (<=2 alnum -> 1) + "区" (1) = 2
  assert.equal(countNonWhitespaceChars('  甲 乙\n丙\t'), 3);

  // 2. Single-line normalization & length constraints
  assert.equal(normalizeSingleLine('  第一行 \r\n\t 第二行  '), '第一行 第二行');
  assert.equal(normalizeSingleLine(null), '');
  assert.equal(normalizeSingleLine(undefined), '');
  assert.equal(
    assertSingleLineLength('  克制白描  ', { label: '文风', minUnits: 2, maxUnits: 10 }),
    '克制白描',
  );
  assert.throws(
    () =>
      assertSingleLineLength('第一行\n第二行', {
        label: '自定义基调',
        forbidRawLineBreaks: true,
      }),
    /单行/,
  );
  assert.throws(
    () => assertSingleLineLength('字', { label: '说明', minUnits: 3 }),
    /过短/,
  );
  assert.throws(
    () => assertSingleLineLength('一二三四五六七八九十', { label: '标签', maxUnits: 5 }),
    /过长/,
  );

  // 3. Character & Scene conciseness policies
  // Character policy allows short `、` keyword lists exceeding 35 total units when each item <= 12 units
  assert.doesNotThrow(() =>
    assertConciseProse(
      '- 衣着配饰：靛蓝粗布短袄、磨损牛皮护腕、黄铜船哨、腰挂竹制货牌、防滑草鞋、深灰绑腿',
      characterSectionConcisenessPolicy('外貌与穿搭'),
    ),
  );
  // Soft line breaks without sentence-ending punctuation are merged and caught when forming a long run-on sentence
  const softWrappedIssues = validateConciseProse(
    '她自幼跟随老船工在烟波浩渺的江面上，\n漂泊往来并独自撑起了整座临津北岸货栈的繁杂账目与船期调度',
    characterSectionConcisenessPolicy('身份与背景'),
  );
  assert.ok(softWrappedIssues.some((i) => i.code === 'clause_too_long' || i.code === 'sentence_too_long'));

  // Scene policy splits spatial arrows (`→`, `->`) cleanly and rejects chained >10-unit `、` clauses
  assert.doesNotThrow(() =>
    assertConciseProse(
      '- 动线：北侧石板街 -> 木门门廊 → 前堂茶座 <-> 后院水井',
      sceneFieldConcisenessPolicy('空间结构'),
    ),
  );
  const longEnumIssues = validateConciseProse(
    '- 光影：微弱天光透过高处木格气窗斜照地面、江面潮气混着陈年干茶香气弥漫四周',
    sceneFieldConcisenessPolicy('氛围与细节'),
  );
  assert.equal(longEnumIssues[0]?.code, 'long_enum_chain');
  assert.equal(MAX_CHARACTER_CLAUSE_UNITS, 22);
  assert.equal(MAX_SCENE_CLAUSE_UNITS, 20);

  // 4. Concise tag list validation
  assert.doesNotThrow(() =>
    assertConciseTags(['干练', '外冷内热'], { label: 'candidateKeywords', maxUnits: 8 }),
  );
  assert.equal(
    validateConciseTags(['包含\n换行'], { label: 'candidateKeywords', maxUnits: 20 })[0]?.code,
    'multiline_not_allowed',
  );
  assert.equal(
    validateConciseTags(['一二三四五六七八九十'], { label: 'candidateKeywords', maxUnits: 6 })[0]?.code,
    'tag_too_long',
  );

  // 5. Proportional compression validation (1/5 ratio + 30 floor + speaker prefix stripping)
  assert.equal(stripSourceSpeakerPrefix('  【叙述】 门外传来脚步声。'), '门外传来脚步声。');
  assert.equal(
    measureSourceUnits(['【玩家】谁？', '[叙述] 门后是阿瑟。'], { stripSpeakerPrefix: true }),
    8,
  );
  assert.equal(computeProportionalCap(8, { ratio: 0.2, minUnits: 30 }), 30);
  assert.equal(computeProportionalCap(255, { ratio: 0.2, minUnits: 30 }), 51);

  assert.doesNotThrow(() =>
    assertProportionalLength('乔伊询问门外动静，发现是阿瑟。', {
      label: '事件 evt-1',
      source: ['【玩家】谁？', '【叙述】门后是阿瑟。'],
      ratio: 0.2,
      minUnits: 30,
    }),
  );
  const overCapIssues = validateProportionalLength('甲'.repeat(45), {
    label: '事件 evt-1',
    sourceUnits: 200, // cap = 40
    ratio: 0.2,
    minUnits: 30,
  });
  assert.equal(overCapIssues[0]?.code, 'proportional_cap_exceeded');
  assert.match(overCapIssues[0]?.message ?? '', /当前字数：45，所引原文字数：200，允许上限字数：40/);
});

test('Purpose 2 (metadata-leak.ts): single source of truth across all 6 leak categories, sanitizer, and Scene/Character proposals', () => {
  const samples = [
    ['internal_filename', '详情参见 PROFILE.md 与 source-ab12cd34.txt'],
    ['machine_id', '关联对象 subj-guild01 与事件 evt-12'],
    ['hash_signature', '签名 sha256: 8f4e2a9b1c0d3e4f5a6b7c8d'],
    ['confidence_score', '当前偏好置信度：0.85（85% 把握度）'],
    ['observer_term', '等待 CharacterObserver 后台观察与调度状态更新'],
    ['meta_ontology', '该场所的归属主体与群体意志已登记在 ownerIds'],
  ] as const;

  assert.equal(ALL_METADATA_LEAK_CATEGORIES.length, 6);
  assert.equal(DEFAULT_LEAK_CATEGORIES.length, 5);

  for (const [expectedCode, sample] of samples) {
    const hits = validateNoMetadataLeak(sample, {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      label: '测试字段',
    });
    assert.ok(
      hits.some((h) => h.code === expectedCode),
      `Expected category ${expectedCode} to match "${sample}"`,
    );
    assert.ok(firstMetadataLeakMessage(sample, { categories: STRICT_NARRATIVE_LEAK_CATEGORIES }));
  }

  // Default 5 technical categories do NOT flag meta_ontology unless STRICT_NARRATIVE_LEAK_CATEGORIES is requested
  assert.equal(
    validateNoMetadataLeak('归属主体分析', { categories: DEFAULT_LEAK_CATEGORIES }).length,
    0,
  );
  assert.throws(
    () =>
      assertNoMetadataLeak('归属主体分析', {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      }),
    /元术语/,
  );

  // Sanitizer strips YAML frontmatter, technical leaks, empty brackets, and blank list items cleanly
  const dirtyMarkdown = [
    '---',
    'id: char-secret',
    '---',
    '',
    '# 人物小传',
    '',
    '- 偏爱朴素工匠（char-secret / 置信度 0.92）',
    '- [PROFILE.md]',
    '- CharacterObserver 调度状态',
    '',
    '',
    '保留干净的自然叙事描述。',
  ].join('\n');
  const stripped = stripMetadataLeaks(dirtyMarkdown, {
    categories: DEFAULT_LEAK_CATEGORIES,
    stripYamlFrontmatter: true,
    collapseBlankLines: true,
  });
  assert.equal(stripped, '# 人物小传\n\n- 偏爱朴素工匠\n\n保留干净的自然叙事描述。');

  // Verify both SceneDesigner and CharacterDesigner now enforce full 6-category leak protection
  for (const leakedSnippet of [
    '隶属 subj-dock',
    '置信度 0.9',
    'SceneObserver 后台观察',
    '代表码头群体意志',
  ]) {
    assert.throws(
      () =>
        assertConciseSceneProposal({
          name: '临水栈桥',
          spaceType: '码头',
          parentSceneId: null,
          structure: `- 布局：木栈道、系船柱`,
          atmosphere: `- 状态：${leakedSnippet}`,
          ownerId: 'protagonist',
        }),
      /不得暴露|不得包含|不得使用/,
    );

    assert.throws(
      () =>
        assertConciseCharacterProposal({
          name: '陈掌柜',
          gender: '男',
          ageRange: '四十岁上下',
          personality: '- 底色：稳重',
          appearance: '- 头发：平头',
          usualAttire: '- 衣着：灰布长衫',
          dailyIdentity: `- 谋生：${leakedSnippet}`,
          content: '',
          explorationKeywords: ['稳重'],
          rationale: '测试',
        }),
      /不得暴露|不得包含|不得使用/,
    );
  }
});

test('Purpose 6 (identifier-safety.ts): path_segment, markdown_safe_id, ascii_slug, and tool-call execution checks', () => {
  // 1. path_segment
  assert.equal(assertSafeIdentifier('  game-01_中文  ', { label: '游戏 ID' }), 'game-01_中文');
  for (const unsafePath of ['', '   ', '.', '..', '../escape', 'a/b', 'a\\b', 'bad\0id']) {
    assert.ok(validateSafeIdentifier(unsafePath, { label: '游戏 ID', mode: 'path_segment' }));
    assert.throws(() => assertSafeIdentifier(unsafePath, { label: '游戏 ID' }), /非法游戏 ID/);
  }
  // path_segment allows colons/pipes that markdown_safe_id forbids
  assert.equal(
    validateSafeIdentifier('id:with:colon', { label: '路径段', mode: 'path_segment' }),
    undefined,
  );

  // 2. markdown_safe_id
  assert.equal(
    assertSafeIdentifier('subj-老渔夫_01', { label: '主体 ID', mode: 'markdown_safe_id' }),
    'subj-老渔夫_01',
  );
  for (const unsafeMd of ['[[wiki]]', 'a|b', 'a:b', 'line1\nline2', '../up']) {
    const issue = validateSafeIdentifier(unsafeMd, { label: '主体 ID', mode: 'markdown_safe_id' });
    assert.ok(issue);
  }

  // 3. ascii_slug
  assert.equal(
    assertSafeIdentifier(' evt-12_a ', { label: '事件 ID', mode: 'ascii_slug' }),
    'evt-12_a',
  );
  for (const nonSlug of ['evt-中文', 'evt 1', 'evt.1', '../evt']) {
    const issue = validateSafeIdentifier(nonSlug, { label: '事件 ID', mode: 'ascii_slug' });
    assert.equal(issue?.code, 'invalid_ascii_slug');
  }

  // 4. Agent execution required tool calls
  assert.equal(hasCalledAnyTool(undefined, ['bash']), false);
  assert.equal(hasCalledAnyTool([], ['bash']), false);
  assert.equal(
    validateRequiredToolCalls([], { requiredAnyOf: ['bash'], message: '需调用 bash' }),
    undefined, // skipWhenEmpty defaults to true
  );
  assert.equal(
    validateRequiredToolCalls([], {
      requiredAnyOf: ['bash'],
      message: '需调用 bash',
      skipWhenEmpty: false,
    }),
    '需调用 bash',
  );

  const eventsWithoutBash = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'tool/call', data: { name: 'write' } },
  ];
  assert.equal(
    validateRequiredToolCalls(eventsWithoutBash, {
      requiredAnyOf: ['bash'],
      message: '需调用 bash',
    }),
    '需调用 bash',
  );

  const eventsWithBash = [
    ...eventsWithoutBash,
    { type: 'tool/call', data: { callId: 'c-2', name: 'bash' } },
  ];
  assert.equal(hasCalledAnyTool(eventsWithBash, ['bash']), true);
  assert.equal(
    validateRequiredToolCalls(eventsWithBash, {
      requiredAnyOf: ['bash'],
      message: '需调用 bash',
    }),
    undefined,
  );
});
