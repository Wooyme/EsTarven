import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CharacterProposal } from '../src/ui/remote.ts';
import type { TavernHostRuntime } from '../src/agents/base.ts';
import {
  CharacterDesignerAgent,
  buildCharacterAvoidList,
} from '../src/agents/designers/character.ts';
import {
  CHARACTER_DIALOGUE_EMOTIONS,
  CharacterDialogueAgent,
  CharacterDialogueReviewerAgent,
  DIALOGUES_FILENAME,
  formatCharacterDialoguesMarkdown,
  generateAndReviewCharacterDialogues,
  parseCharacterDialogues,
  type CharacterDialogueEntry,
  type DialogueReviewVerdict,
} from '../src/agents/designers/character-dialogue.ts';
import type { DesignTarget } from '../src/agents/designers/review.ts';
import { GameWorkspace } from '../src/agents/workspace.ts';
import {
  PROTOTYPE_SAMPLE_BATCH_SIZE,
  PROTOTYPE_SAMPLE_MAX_ATTEMPTS,
  PrototypeSampleTracker,
  createCharacterPrototypeSamplerTool,
  sampleCharacterPrototypes,
} from '../src/tools/designer-tools.ts';

function createTempCapsFixture(t: { after: (fn: () => void) => void }, count = 18, withIndex = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-caps-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = ['id\tpath\ttitle\tsite_name'];
  const allPaths: string[] = [];

  for (let i = 0; i < count; i++) {
    const rel = `characters/Test-Wiki/c${i % 3}/Char-${i}.md`;
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `---\ntitle: "Char ${i}"\n---\n\n## Description\nSample char ${i}.\n`, 'utf-8');
    rows.push(`id-${i}\t${rel}\tChar ${i}\tTest Wiki`);
    allPaths.push(abs);
  }

  if (withIndex) {
    fs.writeFileSync(path.join(root, 'index.tsv'), `${rows.join('\n')}\n`, 'utf-8');
  }
  return { capsDir: root, allPaths };
}

function sampleValidDialoguesMd(suffix = ''): string {
  const entries: CharacterDialogueEntry[] = CHARACTER_DIALOGUE_EMOTIONS.map((emotion) => ({
    emotion,
    scene: `${emotion}触发的具体日常小情境${suffix}`,
    lines: [`「这是${emotion}下的第一句自然口语${suffix}。」`, `「这是${emotion}下的第二句顺口接话${suffix}。」`],
  }));
  return formatCharacterDialoguesMarkdown(entries);
}

const SAMPLE_PROPOSAL: CharacterProposal = {
  name: '周晚晴',
  gender: '女',
  ageRange: '二十五岁左右',
  personality: '- 处事：利落、怕麻烦\n- 脾气：嘴硬心软',
  appearance: '- 发型：黑长直低马尾\n- 神态：眼尾微挑',
  usualAttire: '- 上装：灰蓝工装衬衫\n- 鞋履：旧帆布鞋',
  dailyIdentity: '- 职业：修钟表学徒\n- 习惯：随身带小镊子',
  explorationKeywords: ['低马尾', '修表'],
  rationale: '保留直爽利落底色并适配老街修表铺身份',
  content: '',
};

test('sampleCharacterPrototypes samples 5 unique paths and enforces 3-attempt cap with remaining count', async (t) => {
  const { capsDir } = createTempCapsFixture(t, 18, true);
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-ws-test-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));
  const workspace = new GameWorkspace(wsRoot);
  const { gameId } = workspace.createGame();
  const reviewId = 'rev-char-01';
  const stagingDir = workspace.stagingDir(gameId, reviewId);
  fs.mkdirSync(stagingDir, { recursive: true });

  const fakeAgent = { session: { id: 'sess-sample-1' } } as unknown as Agent;
  const runtime = {
    ctx: { workingDirectory: { get: () => stagingDir } },
    config: { personaCapsDirectory: capsDir },
    workspace,
  } as unknown as TavernHostRuntime;

  const tracker = new PrototypeSampleTracker();
  const tool = createCharacterPrototypeSamplerTool(() => runtime, tracker);

  const seenAcrossCalls = new Set<string>();
  for (let expectedAttempt = 1; expectedAttempt <= PROTOTYPE_SAMPLE_MAX_ATTEMPTS; expectedAttempt++) {
    const raw = await tool.execute({}, { agent: fakeAgent } as any);
    const parsed = JSON.parse(raw as string) as {
      attempt: number;
      maxAttempts: number;
      remainingAttempts: number;
      paths: string[];
      instruction: string;
    };
    assert.equal(parsed.attempt, expectedAttempt);
    assert.equal(parsed.maxAttempts, PROTOTYPE_SAMPLE_MAX_ATTEMPTS);
    assert.equal(parsed.remainingAttempts, PROTOTYPE_SAMPLE_MAX_ATTEMPTS - expectedAttempt);
    assert.equal(parsed.paths.length, PROTOTYPE_SAMPLE_BATCH_SIZE);
    assert.equal(new Set(parsed.paths).size, PROTOTYPE_SAMPLE_BATCH_SIZE);
    for (const p of parsed.paths) {
      assert.equal(fs.existsSync(p), true);
      assert.equal(tracker.isAllowedPath('sess-sample-1', p), true);
      assert.equal(seenAcrossCalls.has(p), false, 'should avoid repeating previously sampled paths');
      seenAcrossCalls.add(p);
    }
  }

  await assert.rejects(
    () => tool.execute({}, { agent: fakeAgent } as any),
    /已用完全部 3 次随机抽样机会/,
  );
});

test('sampleCharacterPrototypes falls back to scanning characters/ when index.tsv is absent and supports large index.tsv seek', (t) => {
  const { capsDir: noIndexDir } = createTempCapsFixture(t, 8, false);
  const fallback = sampleCharacterPrototypes(noIndexDir, { count: 5 });
  assert.equal(fallback.length, 5);
  assert.equal(new Set(fallback).size, 5);

  // Build a >2 MiB index.tsv pointing to real files to exercise random byte-offset seek path
  const largeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-large-caps-'));
  t.after(() => fs.rmSync(largeDir, { recursive: true, force: true }));
  const realFiles: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rel = `characters/Large-Wiki/a0/Char-${i}.md`;
    const abs = path.join(largeDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `# Char ${i}\n`, 'utf-8');
    realFiles.push(rel);
  }
  const lines = ['id\tpath\ttitle\tsite_name'];
  const pad = 'X'.repeat(60);
  for (let i = 0; i < 22000; i++) {
    const rel = realFiles[i % realFiles.length]!;
    lines.push(`id-${i}\t${rel}\tTitle-${i}-${pad}\tLarge Wiki`);
  }
  const indexPath = path.join(largeDir, 'index.tsv');
  fs.writeFileSync(indexPath, `${lines.join('\n')}\n`, 'utf-8');
  assert.ok(fs.statSync(indexPath).size > 2 * 1024 * 1024);

  const sampled = sampleCharacterPrototypes(largeDir, { count: 5 });
  assert.equal(sampled.length, 5);
  assert.equal(new Set(sampled).size, 5);
  for (const p of sampled) {
    assert.equal(fs.existsSync(p), true);
  }
});

test('CharacterDesignerAgent disables bash, enforces sampler + read execution, and guards unsampled caps reads', async (t) => {
  const { capsDir, allPaths } = createTempCapsFixture(t, 8, true);
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-cd-test-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));
  const workspace = new GameWorkspace(wsRoot);
  const { gameId } = workspace.createGame();
  const reviewId = 'rev-char-guard';
  const stagingDir = workspace.stagingDir(gameId, reviewId);
  fs.mkdirSync(stagingDir, { recursive: true });

  const runtime = {
    ctx: { workingDirectory: { get: () => stagingDir } },
    config: { personaCapsDirectory: capsDir },
    workspace,
  } as unknown as TavernHostRuntime;

  const designer = new CharacterDesignerAgent(() => runtime);
  assert.equal(designer.allowBashTool, false);

  // Execution validation checks
  const makeAgent = (toolNames: string[]) =>
    ({
      session: {
        id: 'sess-guard',
        snapshotEvents: () => toolNames.map((name) => ({ type: 'tool/call', data: { name } })),
      },
    }) as unknown as Agent;

  assert.match(
    (designer as any).validateAgentExecution(makeAgent(['write'])) ?? '',
    /sample_character_prototypes/,
  );
  assert.match(
    (designer as any).validateAgentExecution(makeAgent(['sample_character_prototypes'])) ?? '',
    /read/,
  );
  assert.equal(
    (designer as any).validateAgentExecution(makeAgent(['sample_character_prototypes', 'read'])),
    undefined,
  );

  // Install preset on a minimal fake presetCtx to test the read guard directly
  const createdListeners: Array<(payload: { agent: any }) => void> = [];
  const registeredTools: string[] = [];
  const guards: Array<(exec: any) => string | undefined> = [];
  const fakePresetCtx = {
    plugin: async () => {},
    tools: {
      register: (def: { name: string }) => registeredTools.push(def.name),
      definitions: () => [],
    },
    systemPrompt: {
      suppressRuntimeContext: () => {},
      section: () => {},
    },
    on: (event: string, fn: (payload: { agent: any }) => void) => {
      if (event === 'agent/created') createdListeners.push(fn);
    },
  } as any;

  await designer.installPreset(fakePresetCtx);
  assert.ok(registeredTools.includes('sample_character_prototypes'));

  const fakeChildAgent = {
    session: { id: 'sess-guard', append: () => {} },
    ctx: {
      tools: {
        restrict: () => () => {},
        guard: (fn: (exec: any) => string | undefined) => {
          guards.push(fn);
          return () => {};
        },
      },
      on: () => {},
    },
  };
  for (const fn of createdListeners) fn({ agent: fakeChildAgent });

  const runGuards = (exec: any) => guards.map((g) => g(exec)).find(Boolean);

  // Unsampled file inside capsDir must be blocked
  const unsampledTarget = allPaths[0]!;
  assert.match(
    runGuards({ name: 'read', arguments: { file_path: unsampledTarget } }) ?? '',
    /禁止自行检索或读取未抽样的角色原型文档/,
  );

  // Staging file inside cwd is allowed
  assert.equal(
    runGuards({ name: 'read', arguments: { file_path: path.join(stagingDir, 'PROPOSAL.md') } }),
    undefined,
  );

  // After sampling, sampled paths are allowed
  const attempt = designer.sampleTracker.recordAttempt('sess-guard', capsDir, { batchSize: 5 });
  assert.equal(
    runGuards({ name: 'read', arguments: { file_path: attempt.paths[0]! } }),
    undefined,
  );
});

test('parseCharacterDialogues validates all 9 emotions, scene + 2 lines, and rejects leaks or missing items', () => {
  const valid = sampleValidDialoguesMd();
  const parsed = parseCharacterDialogues(valid);
  assert.equal(parsed.length, 9);
  assert.deepEqual(
    parsed.map((e) => e.emotion),
    [...CHARACTER_DIALOGUE_EMOTIONS],
  );

  // Missing an emotion
  const missingExpectation = valid.split('### 期待')[0]!;
  assert.throws(() => parseCharacterDialogues(missingExpectation), /缺少以下情绪小节：期待/);

  // Only 1 dialogue line
  const oneLine = valid.replace(/- 对白2：「这是喜悦下的第二句顺口接话。」\n?/, '');
  assert.throws(() => parseCharacterDialogues(oneLine), /需要恰好 2 句对白示例/);

  // Metadata leak
  const leaked = valid.replace('日常触发的具体日常小情境', '读取 PROFILE.md 后的日常情境');
  assert.throws(() => parseCharacterDialogues(leaked), /PROFILE\.md/);
});

test('generateAndReviewCharacterDialogues stops early on round 1 pass and caps at 2 review rounds', async (t) => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-dlg-test-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));
  const workspace = new GameWorkspace(wsRoot);
  const { gameId } = workspace.createGame();
  const reviewId = 'rev-char-dlg';
  const stagingDir = workspace.stagingDir(gameId, reviewId);
  fs.mkdirSync(stagingDir, { recursive: true });

  const runtime = {
    ctx: {},
    config: { personaCapsDirectory: wsRoot },
    workspace,
  } as unknown as TavernHostRuntime;

  const target: DesignTarget = {
    gameId,
    chapterId: 'ch-1',
    reviewId,
    agent: {} as Agent,
  };

  // Case 1: passes on round 1 -> no revision
  {
    const dialogueAgent = new CharacterDialogueAgent(() => runtime);
    const reviewerAgent = new CharacterDialogueReviewerAgent(() => runtime);
    let authorCalls = 0;
    let reviewCalls = 0;
    dialogueAgent.runPreset = async () => {
      authorCalls += 1;
      fs.writeFileSync(path.join(stagingDir, DIALOGUES_FILENAME), sampleValidDialoguesMd(`-v${authorCalls}`), 'utf-8');
      return { childSessionId: `author-${authorCalls}` };
    };
    reviewerAgent.runPreset = async <S,>() => {
      reviewCalls += 1;
      const verdict: DialogueReviewVerdict = { passed: true, summary: '自然贴合人设', issues: [] };
      return { childSessionId: `rev-${reviewCalls}`, structured: verdict as S };
    };

    const res = await generateAndReviewCharacterDialogues({
      dialogueAgent,
      reviewerAgent,
      proposal: SAMPLE_PROPOSAL,
      target,
      worldMd: '# 老城\n南方潮湿老街',
    });
    assert.equal(authorCalls, 1);
    assert.equal(reviewCalls, 1);
    assert.equal(res.passed, true);
    assert.equal(res.reviewRounds, 1);
    assert.ok(res.dialoguesMarkdown.includes('-v1'));
  }

  // Case 2: fails both rounds -> strictly capped at 2 review rounds & 2 revisions
  {
    const dialogueAgent = new CharacterDialogueAgent(() => runtime);
    const reviewerAgent = new CharacterDialogueReviewerAgent(() => runtime);
    let authorCalls = 0;
    let reviewCalls = 0;
    dialogueAgent.runPreset = async () => {
      authorCalls += 1;
      fs.writeFileSync(path.join(stagingDir, DIALOGUES_FILENAME), sampleValidDialoguesMd(`-v${authorCalls}`), 'utf-8');
      return { childSessionId: `author-${authorCalls}` };
    };
    reviewerAgent.runPreset = async <S,>() => {
      reviewCalls += 1;
      const verdict: DialogueReviewVerdict = {
        passed: false,
        summary: `第${reviewCalls}轮仍有书面腔`,
        issues: [
          {
            emotion: '愤怒',
            dimension: '情绪直白播报',
            problem: '略显生硬',
            suggestion: '改用短促反问',
          },
        ],
      };
      return { childSessionId: `rev-${reviewCalls}`, structured: verdict as S };
    };

    const res = await generateAndReviewCharacterDialogues({
      dialogueAgent,
      reviewerAgent,
      proposal: SAMPLE_PROPOSAL,
      target,
      worldMd: '# 老城\n南方潮湿老街',
    });
    assert.equal(reviewCalls, 2);
    assert.equal(authorCalls, 3); // 1 initial + 2 revisions
    assert.equal(res.passed, false);
    assert.equal(res.reviewRounds, 2);
    assert.ok(res.dialoguesMarkdown.includes('-v3'));

    // Also verify reviewer structured output guard rejects passed=false with empty issues
    assert.throws(
      () =>
        reviewerAgent.validateStructuredOutput({
          passed: false,
          summary: '有问题',
          issues: [],
        }),
      /issues 至少必须包含 1 条/,
    );
  }
});

test('promoteCharacterProposal embeds ## 对白示例 into character card without breaking avoidList', (t) => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-promote-test-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));
  const workspace = new GameWorkspace(wsRoot);
  const { gameId } = workspace.createGame();
  const reviewId = 'rev-char-promote';

  workspace.writeCharacterProposal(gameId, reviewId, SAMPLE_PROPOSAL);
  const dialoguesMd = sampleValidDialoguesMd();
  const card = workspace.promoteCharacterProposal(gameId, reviewId, {
    dialoguesMarkdown: dialoguesMd,
  });

  assert.equal(card.name, '周晚晴');
  assert.ok(card.content.includes('## 性格'));
  assert.ok(card.content.includes('## 对白示例'));
  assert.ok(card.content.includes('### 期待'));

  const avoid = buildCharacterAvoidList(workspace.listCharacters(gameId));
  assert.equal(avoid.length, 1);
  assert.ok(avoid[0]!.includes('修钟表学徒'));
});

test('CharacterDialogueReviewerAgent generates a DSH-valid subagent name (<= 32 chars)', async () => {
  let capturedName = '';
  const fakeRuntime = {
    ctx: {
      agentDefaultModel: { currentSelection: () => ({}) },
      subagents: {
        startActivation: async (spec: { name: string }) => {
          capturedName = spec.name;
          return {
            childId: 'child-rev-1',
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { passed: true, summary: '通过', issues: [] },
            }),
            dispose: async () => {},
          };
        },
      },
    },
    config: {},
  } as unknown as TavernHostRuntime;

  const reviewer = new CharacterDialogueReviewerAgent(() => fakeRuntime);
  await reviewer.runPreset({
    parent: { model: { current: () => ({}) } } as unknown as Agent,
    cwd: os.tmpdir(),
    label: '对白去AI味审核(第1轮)：玛尔塔',
    prompt: 'review',
    outputSchema: { type: 'object', properties: {} },
  });

  assert.match(capturedName, /^[a-z][a-z0-9-]{0,31}$/u);
  assert.ok(capturedName.length <= 32);
});
