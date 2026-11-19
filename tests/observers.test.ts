import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import type {
  ConsultationReviewGatePort,
  SubagentSpawnParams,
  SubagentSpawnResult,
  TarvenHostRuntime,
  TarvenPluginConfig,
} from '../src/agents/base.ts';
import {
  CharacterObserverAgent,
  ObserverAgent,
  ObserverCoordinator,
  PlotObserverAgent,
  SceneObserverAgent,
  WorldObserverAgent,
  WritingObserverAgent,
  feedbackOutputSchema,
  parseObserverAnalysis,
  validateObserverDirectory,
  type ExtendedObserverAnalysis,
} from '../src/agents/observers/index.ts';
import { MAX_SUMMARY_BULLETS } from '../src/agents/observers/base.ts';
import { GameWorkspace, writeFileAtomic } from '../src/agents/workspace.ts';
import { OBSERVER_DOMAIN_READ_TOOLS, createObserverReadTools } from '../src/tools/observer-tools.ts';
import { OBSERVER_DOMAINS, type ModelRole, type ObserverDomain } from '../src/ui/remote.ts';

function createTestHarness(options: {
  observerTimeoutMs?: number;
  runner?: (
    agent: ObserverAgent,
    params: SubagentSpawnParams,
  ) => Promise<SubagentSpawnResult<ExtendedObserverAnalysis>>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-observers-test-'));
  const workspace = new GameWorkspace(root);
  const config: TarvenPluginConfig = {
    observerTimeoutMs: options.observerTimeoutMs ?? 600_000,
    workspaceDirectory: root,
    personaCapsDirectory: root,
    models: { get: () => ({}) },
    storyPreset: { get: () => 'SFW·AI助手' },
  };

  let runtimeRef!: TarvenHostRuntime;
  const getRuntime = () => runtimeRef;

  const domainAgents: Record<ObserverDomain, ObserverAgent> = {
    character: new CharacterObserverAgent(getRuntime),
    plot: new PlotObserverAgent(getRuntime),
    world: new WorldObserverAgent(getRuntime),
    scene: new SceneObserverAgent(getRuntime),
    writing: new WritingObserverAgent(getRuntime),
  };

  if (options.runner) {
    for (const agent of Object.values(domainAgents)) {
      agent.runOneShotSubagent = (<TStructured = unknown>(params: SubagentSpawnParams) =>
        options.runner!(agent, params) as Promise<SubagentSpawnResult<TStructured>>) as typeof agent.runOneShotSubagent;
    }
  }

  const byRole = new Map<ModelRole, ObserverAgent>(
    Object.values(domainAgents).map((agent) => [agent.role, agent]),
  );

  const coordinator = new ObserverCoordinator(getRuntime);

  const fakeCtx: any = {
    get: () => undefined,
  };

  const stubReviews: ConsultationReviewGatePort = {
    runCharacterReview: async () => ({}),
    runSceneReview: async () => ({}),
    state: () => [],
    decide: async () => {
      throw new Error('unused');
    },
    dispose: () => {},
  };

  runtimeRef = {
    ctx: fakeCtx,
    config,
    workspace,
    observers: coordinator,
    reviews: stubReviews,
    resolveSession(sessionId: string) {
      const found = this.tryResolveSession(sessionId);
      if (!found) throw new Error(`未绑定会话：${sessionId}`);
      return found;
    },
    tryResolveSession(sessionId: string) {
      for (const summary of workspace.listGames()) {
        const game = workspace.getGame(summary.gameId);
        if (game.coCreationSessionId === sessionId) {
          return { gameId: game.gameId, phase: 'co_creation' as const };
        }
        for (const ch of workspace.listChapters(game.gameId)) {
          if (ch.sessionId === sessionId) {
            return { gameId: game.gameId, chapterId: ch.id, phase: 'playing' as const };
          }
        }
      }
      return undefined;
    },
    getAgentByRole(role: ModelRole) {
      const found = byRole.get(role);
      if (!found) throw new Error(`未知角色：${role}`);
      return found;
    },
  };
  fakeCtx.tarven = runtimeRef;

  return {
    root,
    workspace,
    runtime: runtimeRef,
    coordinator,
    domainAgents,
    async cleanup() {
      await coordinator.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('All 5 ObserverAgent subclasses configure role, presetId, cwd, timeout, schema, and anti-foreshadowing prompts', async () => {
  const h = createTestHarness({ observerTimeoutMs: 420_000 });
  try {
    h.workspace.createGame({ gameId: 'g1', title: '测试篇' });

    const expected: Record<ObserverDomain, { role: ModelRole; presetId: string }> = {
      character: { role: 'characterObserver', presetId: 'tarven-character-observer' },
      plot: { role: 'plotObserver', presetId: 'tarven-plot-observer' },
      world: { role: 'worldObserver', presetId: 'tarven-world-observer' },
      scene: { role: 'sceneObserver', presetId: 'tarven-scene-observer' },
      writing: { role: 'writingObserver', presetId: 'tarven-writing-observer' },
    };

    for (const domain of OBSERVER_DOMAINS) {
      const agent = h.domainAgents[domain];
      assert.equal(agent.role, expected[domain].role);
      assert.equal(agent.presetId, expected[domain].presetId);
      assert.equal(agent.useBuiltinWorkspaceTools, true);
      assert.equal(agent.sandboxMode, 'workspace-write');
      assert.equal(agent.defaultTimeoutMs, 600_000);
      assert.equal(agent.resolveTimeoutMs(), 420_000);
      assert.equal(agent.resolveCwd({ gameId: 'g1' }), h.workspace.observerDir('g1', domain));

      // Verify DSH strict ObjectJsonSchema subset compliance
      const schema = feedbackOutputSchema(domain);
      assertObjectJsonSchema(schema);
      assert.equal('characterHypotheses' in (schema.properties ?? {}), domain === 'character');
    }

    for (const domain of OBSERVER_DOMAINS) {
      const prompt = h.domainAgents[domain].buildSystemPrompt();
      // XML semantic isolation (<role>, <rules>, <output>)
      assert.match(prompt, /<role>[\s\S]+<\/role>/);
      assert.match(prompt, /<rules>[\s\S]+<\/rules>/);
      assert.match(prompt, /<output>[\s\S]+<\/output>/);

      // Compact prompt budget: ~400–650 Chinese-char sweet spot
      const cjkCount = (prompt.match(/[\u4e00-\u9fff]/g) ?? []).length;
      assert.ok(
        cjkCount >= 400 && cjkCount <= 650,
        `${domain} observer prompt CJK length ${cjkCount} should be within [400, 650]`,
      );

      // 4-Axis Abstraction Mandate & "abstract != highbrow" clarification
      assert.match(prompt, /情绪的/);
      assert.match(prompt, /美感的/);
      assert.match(prompt, /文学的/);
      assert.match(prompt, /逻辑的/);
      assert.match(prompt, /抽象不等于高雅/);
      assert.match(prompt, /低俗爽点/);
      assert.match(prompt, /8～10 条/);

      // Crisp 1-line Bad->Good contrast on domains that provide domain examples
      if (domain !== 'plot') {
        assert.match(prompt, /❌ .+ → ✅ .+/);
      }

      // Must NOT encourage scene-specific / single-turn concreteness
      assert.equal(
        /聚焦当下情境体验|聚焦玩家对\*\*单幕与当下情境\*\*|具体条件|具体感受|具体适用语境|具体元素/.test(prompt),
        false,
        `${domain} observer prompt must not contain scene-specific concreteness phrasing`,
      );
    }

    // PlotObserverAgent prompt must forbid multi-chapter planning/foreshadowing
    const plotPrompt = h.domainAgents.plot.buildSystemPrompt();
    assert.equal(/悬念铺垫|开篇铺垫期/.test(plotPrompt), false);
    assert.match(plotPrompt, /不规划多章长线或埋设伏笔/);
    assert.match(plotPrompt, /严禁规划多章主线或埋设远期伏笔/);

    // CharacterObserverAgent prompt must distinguish appearance vs personality
    const charPrompt = h.domainAgents.character.buildSystemPrompt();
    assert.match(charPrompt, /外貌与穿搭假设/);
    assert.match(charPrompt, /性格与内在特征假设/);
    assert.match(charPrompt, /appearance/);
    assert.match(charPrompt, /personality/);

    // WritingObserverAgent prompt must instruct preserving non-conflicting default baseline entries
    const writingPrompt = h.domainAgents.writing.buildSystemPrompt();
    assert.match(writingPrompt, /保留未被玩家反馈推翻的既有条目/);
    assert.match(writingPrompt, /保留与本次反馈不冲突的既有摘要条目/);

    // Fresh game's writing observer dir passes validation and surfaces default preset in trailing context
    assert.equal(validateObserverDirectory(h.workspace.observerDir('g1', 'writing')), undefined);
    const initialTrailing = h.coordinator.buildTrailingPreferenceContext('g1');
    assert.match(initialTrailing, /行文与笔触倾向/);
    assert.match(initialTrailing, /句式自然平实/);
    assert.equal(/SUMMARY\.md|PROFILE\.md|MEMORY\.md/.test(initialTrailing), false);
  } finally {
    await h.cleanup();
  }
});

test('Domain-scoped read-only observer tools enforce cwd game confinement and read cross-agent snapshots/entities', async () => {
  const h = createTestHarness();
  try {
    h.workspace.createGame({ gameId: 'g1', title: '海港篇', coCreationSessionId: 'sess-g1' });
    h.workspace.createGame({ gameId: 'g2', title: '山城篇', coCreationSessionId: 'sess-g2' });

    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'WORLD.md'), '# 海港篇\n\n潮汐与钟楼并存的港口。\n');
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'PROTAGONIST.md'), '---\nrevision: 1\nname: 苏砚\n---\n\n邮差。\n');
    writeFileAtomic(path.join(h.workspace.worldDir('g1'), 'OPENING.md'), '# 开篇情境\n\n晨雾投递。\n');
    const { chapter } = h.workspace.confirmCoCreation('g1');

    h.workspace.saveTextSnapshot('g1', {
      messageId: 'msg-act-1',
      chapterId: chapter.id,
      text: '晨雾顺着石阶漫上来，邮筒铜锁微凉。',
    });
    h.workspace.saveTextSnapshot('g2', {
      messageId: 'msg-secret-g2',
      text: '另一局游戏的秘密正文。',
    });

    h.workspace.writeCharacterProposal('g1', 'rev-c1', {
      name: '沈青',
      gender: '女',
      ageRange: '二十五六岁',
      personality: '爽利干脆',
      appearance: '黑发利落束起，眉眼明朗，常年吹江风晒出小麦色皮肤',
      usualAttire: '靛青短衣，袖口挽起',
      dailyIdentity: '渡口摆渡人',
      content: '',
      explorationKeywords: [],
      rationale: '日常人物',
    });
    h.workspace.promoteCharacterProposal('g1', 'rev-c1', { charId: 'char-shen' });

    h.workspace.writeSceneProposal('g1', 'rev-s1', {
      name: '北渡口木棚',
      spaceType: '码头',
      parentSceneId: null,
      structure: '临水搭起的杉木候船棚',
      atmosphere: '水汽与桐油味交织',
      ownerId: 'char-shen',
    });
    h.workspace.promoteSceneProposal('g1', 'rev-s1', { chapterId: chapter.id, sceneId: 'scene-ferry' });

    h.workspace.upsertWorldSetting('g1', {
      id: 'set-tide',
      title: '早晚渡船规矩',
      ownerIds: ['char-shen'],
      content: '涨潮前半刻停渡。',
    });

    for (const domain of OBSERVER_DOMAINS) {
      const tools = createObserverReadTools(h.runtime.ctx, domain);
      assert.deepEqual(
        tools.map((t) => t.name),
        [...OBSERVER_DOMAIN_READ_TOOLS[domain]],
      );
    }

    const makeExec = (cwd: string, parentSession?: string): any => ({
      agent: {
        session: {
          header: {
            cwd,
            ...(parentSession ? { parentSession } : {}),
          },
        },
      },
      signal: new AbortController().signal,
    });

    const charTools = createObserverReadTools(h.runtime.ctx, 'character');
    const readMsg = charTools.find((t) => t.name === 'read_story_message')!;
    const readChar = charTools.find((t) => t.name === 'read_character')!;
    const execG1Char = makeExec(h.workspace.observerDir('g1', 'character'));

    const msgText = await readMsg.execute({ messageId: 'msg-act-1' }, execG1Char);
    assert.match(String(msgText), /邮筒铜锁微凉/);

    // Cannot read g2's message from g1's observer cwd
    await assert.rejects(() => readMsg.execute({ messageId: 'msg-secret-g2' }, execG1Char), /未找到消息原文/);

    // Rejects mismatched cwd vs parentSession
    await assert.rejects(
      () => readMsg.execute({ messageId: 'msg-act-1' }, makeExec(h.workspace.observerDir('g1', 'character'), 'sess-g2')),
      /不一致/,
    );

    const charText = await readChar.execute({ characterId: 'char-shen' }, execG1Char);
    assert.match(String(charText), /沈青/);
    assert.match(String(charText), /渡口摆渡人/);

    const sceneTool = createObserverReadTools(h.runtime.ctx, 'scene').find((t) => t.name === 'read_scene')!;
    const sceneText = await sceneTool.execute(
      { sceneId: 'scene-ferry' },
      makeExec(h.workspace.observerDir('g1', 'scene')),
    );
    assert.match(String(sceneText), /北渡口木棚/);

    const worldTool = createObserverReadTools(h.runtime.ctx, 'world').find((t) => t.name === 'read_world_setting')!;
    const worldExec = makeExec(h.workspace.observerDir('g1', 'world'));
    const worldOverview = await worldTool.execute({}, worldExec);
    assert.match(String(worldOverview), /潮汐与钟楼/);
    assert.match(String(worldOverview), /set-tide：早晚渡船规矩/);

    const settingDetail = await worldTool.execute({ settingId: 'set-tide' }, worldExec);
    assert.match(String(settingDetail), /涨潮前半刻停渡/);
  } finally {
    await h.cleanup();
  }
});

test('validateObserverDirectory & validateTurnStop reject empty SUMMARY.md, machine IDs, hashes, numeric confidence, and filenames', async () => {
  const h = createTestHarness();
  try {
    h.workspace.createGame({ gameId: 'g1' });
    const plotDir = h.workspace.observerDir('g1', 'plot');
    const fakeAgent: any = { session: { header: { cwd: plotDir } } };

    // Fresh initialized directory is valid
    assert.equal(h.domainAgents.plot.validateTurnStop(fakeAgent), undefined);

    // Empty SUMMARY.md rejected
    writeFileAtomic(path.join(plotDir, 'SUMMARY.md'), '');
    fs.writeFileSync(path.join(plotDir, 'SUMMARY.md'), '   \n', 'utf-8');
    assert.match(validateObserverDirectory(plotDir) ?? '', /SUMMARY\.md 不能为空/);

    // Machine ID rejected
    writeFileAtomic(path.join(plotDir, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 依据 evt-99a812 判断喜欢快节奏。\n');
    assert.match(h.domainAgents.plot.validateTurnStop(fakeAgent) ?? '', /内部机器编号 "evt-99a812"/);

    // Hash signature rejected
    writeFileAtomic(path.join(plotDir, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 喜欢干脆利落的对话推进。\n');
    writeFileAtomic(path.join(plotDir, 'MEMORY.md'), '# 长期偏好记忆\n\n记录签名 sha256:89abcdef012345\n');
    assert.match(validateObserverDirectory(plotDir) ?? '', /哈希或机器签名/);
    writeFileAtomic(path.join(plotDir, 'MEMORY.md'), '# 长期偏好记忆\n\n玩家偏爱人物直接行动回应。\n');

    // Numeric confidence score rejected
    writeFileAtomic(path.join(plotDir, 'HYPOTHESES.md'), '# 待验证偏好假设\n\n- 慢热闲聊（置信度：0.85）\n');
    assert.match(validateObserverDirectory(plotDir) ?? '', /数值置信度/);

    // Internal filename rejected
    writeFileAtomic(path.join(plotDir, 'HYPOTHESES.md'), '# 待验证偏好假设\n\n- 详见 PROFILE.md 汇总\n');
    assert.match(validateObserverDirectory(plotDir) ?? '', /内部文件名 "PROFILE\.md"/);

    // Clean natural-language Markdown passes
    writeFileAtomic(path.join(plotDir, 'HYPOTHESES.md'), '# 待验证偏好假设\n\n- 可能偏爱对话中夹带具体生活动作\n');
    assert.equal(h.domainAgents.plot.validateTurnStop(fakeAgent), undefined);

    // SUMMARY.md bullet cap enforced: 10 bullets pass, 11 bullets rejected
    const tenBullets = Array.from({ length: MAX_SUMMARY_BULLETS }, (_, i) => `- 抽象偏好第${i + 1}条`).join('\n');
    writeFileAtomic(path.join(plotDir, 'SUMMARY.md'), `# 当前偏好摘要\n\n${tenBullets}\n`);
    assert.equal(validateObserverDirectory(plotDir), undefined);

    const elevenBullets = Array.from({ length: MAX_SUMMARY_BULLETS + 1 }, (_, i) => `- 抽象偏好第${i + 1}条`).join('\n');
    writeFileAtomic(path.join(plotDir, 'SUMMARY.md'), `# 当前偏好摘要\n\n${elevenBullets}\n`);
    assert.match(validateObserverDirectory(plotDir) ?? '', /SUMMARY\.md 要点过多/);
  } finally {
    await h.cleanup();
  }
});

test('ObserverCoordinator preserves self-managed Markdown, logs POP v1 events, enforces current_game scope, retains partial edits on failure, and synchronizes withStablePlayer barrier', async () => {
  let shouldFailFirstWritingRun = true;
  let releaseSlowPlotRun!: () => void;
  const slowPlotGate = new Promise<void>((resolve) => {
    releaseSlowPlotRun = resolve;
  });
  let plotStarted!: () => void;
  const plotStartedPromise = new Promise<void>((resolve) => {
    plotStarted = resolve;
  });

  const h = createTestHarness({
    async runner(agent, params) {
      if (agent.domain === 'character') {
        writeFileAtomic(
          path.join(params.cwd, 'MEMORY.md'),
          '# 长期偏好记忆\n\n玩家喜欢神态干练、说话留有分寸的同行伙伴。\n',
        );
        writeFileAtomic(
          path.join(params.cwd, 'HYPOTHESES.md'),
          '# 待验证偏好假设\n\n## 外貌与穿搭假设\n\n- 偏爱利落耐脏的日常便装\n\n## 性格与内在特征假设\n\n- 偏爱行动派多于说教型人物\n',
        );
        writeFileAtomic(
          path.join(params.cwd, 'SUMMARY.md'),
          '# 当前偏好摘要\n\n- 偏爱着装简洁利落、处事干脆且边界感清晰的人物对手戏。\n',
        );
        return {
          childSessionId: 'sub-char-1',
          structured: parseObserverAnalysis(
            {
              judgment: 'like',
              conclusionSummary: '偏爱干练有分寸的人物互动',
              actualKeywords: ['干练', '便装'],
              applicableConditions: ['日常同行与合作交涉'],
              counterExamples: ['居高临下说教'],
              uncertainty: 'low',
              hypothesisFeature: '利落实干型同伴',
              alternativeExplanations: [],
              questionsToTest: ['是否同样喜欢冷幽默性格'],
              characterHypotheses: [
                {
                  category: 'appearance',
                  feature: '简洁便装',
                  keywords: ['短衣', '轻便'],
                  explanation: '契合日常劳作氛围',
                  applicableConditions: ['城镇与旅途'],
                  counterExamples: ['繁复礼服'],
                },
                {
                  category: 'personality',
                  feature: '干脆有边界',
                  keywords: ['少说教', '重行动'],
                  explanation: '互动节奏更顺畅',
                  applicableConditions: ['初次结识'],
                  counterExamples: ['过度热情自来熟'],
                },
              ],
            },
            'character',
          ),
        };
      }

      if (agent.domain === 'writing') {
        if (shouldFailFirstWritingRun) {
          // Simulate partial file edits written before timeout/failure!
          writeFileAtomic(path.join(params.cwd, 'MEMORY.md'), '# 长期偏好记忆\n\n第一轮已落盘的部分文笔记忆。\n');
          writeFileAtomic(path.join(params.cwd, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 偏爱克制白描与具体器物细节。\n');
          throw new Error('模拟中途网络中断');
        }
        // Retry sees existing partial edits in cwd and completes cleanly!
        const existingMem = fs.readFileSync(path.join(params.cwd, 'MEMORY.md'), 'utf-8');
        assert.match(existingMem, /第一轮已落盘的部分文笔记忆/);
        writeFileAtomic(
          path.join(params.cwd, 'MEMORY.md'),
          `${existingMem.trim()}\n补充：讨厌空洞抒情排比。\n`,
        );
        return {
          childSessionId: 'sub-writing-retry',
          structured: parseObserverAnalysis(
            {
              judgment: 'dislike',
              conclusionSummary: '偏好克制白描，反感空洞抒情',
              actualKeywords: ['白描'],
              applicableConditions: ['日常叙述'],
              counterExamples: ['连续排比扇情'],
              uncertainty: 'low',
              hypothesisFeature: '短句动作描写',
              alternativeExplanations: [],
              questionsToTest: [],
            },
            'writing',
          ),
        };
      }

      if (agent.domain === 'scene') {
        // Attempt to mutate SUMMARY.md during a `current_game` scoped feedback
        writeFileAtomic(path.join(params.cwd, 'HYPOTHESES.md'), '# 待验证偏好假设\n\n- 本局临时偏好室内雨声场景\n');
        writeFileAtomic(path.join(params.cwd, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 不应被保留的本局摘要改动\n');
        return {
          childSessionId: 'sub-scene-current',
          structured: parseObserverAnalysis(
            {
              judgment: 'like',
              conclusionSummary: '本局偏好室内场景',
              actualKeywords: ['室内'],
              applicableConditions: ['本局'],
              counterExamples: [],
              uncertainty: 'medium',
              hypothesisFeature: '',
              alternativeExplanations: [],
              questionsToTest: [],
            },
            'scene',
          ),
        };
      }

      if (agent.domain === 'plot') {
        plotStarted();
        await slowPlotGate;
        writeFileAtomic(path.join(params.cwd, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 喜欢当场见分晓的紧凑对话推进。\n');
        return {
          childSessionId: 'sub-plot-1',
          structured: parseObserverAnalysis(
            {
              judgment: 'like',
              conclusionSummary: '喜欢紧凑当场推进',
              actualKeywords: ['紧凑对话'],
              applicableConditions: ['交涉场景'],
              counterExamples: ['拖延卖关子'],
              uncertainty: 'low',
              hypothesisFeature: '即时反馈冲突',
              alternativeExplanations: [],
              questionsToTest: [],
            },
            'plot',
          ),
        };
      }

      throw new Error(`Unexpected domain: ${agent.domain}`);
    },
  });

  try {
    h.workspace.createGame({ gameId: 'g1', title: '测试篇' });

    // 1. Character feedback -> self-managed Markdown kept verbatim + POP v1 events + PROFILE.md updated
    const charFb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'character_card',
      target: { type: 'character', id: 'char-1' },
      domain: 'character',
      polarity: 'like',
      continueSeeingRating: 'more',
      freeText: '很喜欢这种干脆利落的同伴',
    });
    const charRes = await h.coordinator.processFeedback(charFb);
    assert.equal(charRes.updatedSummary, true);
    assert.match(h.workspace.readProfileMd('g1'), /着装简洁利落/);

    // Idempotent duplicate call does not re-run or duplicate events
    const eventsAfterFirst = h.workspace.listObservationEvents('g1').length;
    const dupRes = await h.coordinator.processFeedback(charFb);
    assert.equal(dupRes.updatedSummary, false);
    assert.equal(h.workspace.listObservationEvents('g1').length, eventsAfterFirst);

    const hypEvents = h.workspace
      .listObservationEvents('g1')
      .filter((e) => e.kind === 'Hypothesis' && e.domain === 'character');
    assert.equal(hypEvents.length, 2);
    assert.deepEqual(
      hypEvents.map((e) => e.payload.category),
      ['appearance', 'personality'],
    );

    // 2. `scope === 'current_game'` preserves SUMMARY.md untouched while keeping HYPOTHESES.md
    const sceneBefore = h.workspace.readObserverDocs('g1', 'scene').summaryMd;
    const sceneFb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'preference_tab',
      target: { type: 'game', id: 'g1' },
      domain: 'scene',
      polarity: 'like',
      scope: 'current_game',
      freeText: '本篇多留在室内避雨',
    });
    const sceneRes = await h.coordinator.processFeedback(sceneFb);
    assert.equal(sceneRes.updatedSummary, false);
    assert.equal(h.workspace.readObserverDocs('g1', 'scene').summaryMd, sceneBefore);
    assert.match(h.workspace.readObserverDocs('g1', 'scene').hypothesesMd, /室内雨声/);

    // 3. Partial edits survive failure + enqueueFeedback records failure + retry resumes from current state
    const writingFb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'message_writing',
      target: { type: 'story_message', id: 'm-1' },
      domain: 'writing',
      polarity: 'dislike',
      freeText: '少一点空洞排比，多写具体动作',
    });
    h.coordinator.enqueueFeedback(writingFb, 'sess-story-1');
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(h.coordinator.getFailures('g1', 'sess-story-1').length, 1);
    assert.match(h.workspace.readObserverDocs('g1', 'writing').memoryMd, /第一轮已落盘的部分文笔记忆/);
    assert.match(h.workspace.readProfileMd('g1'), /克制白描/);

    shouldFailFirstWritingRun = false;
    await h.coordinator.processFeedback(writingFb, { parentSessionId: 'sess-story-1' });
    assert.equal(h.coordinator.getFailures('g1', 'sess-story-1').length, 0);
    assert.match(h.workspace.readObserverDocs('g1', 'writing').memoryMd, /补充：讨厌空洞抒情排比/);

    // 4. `withStablePlayer` waits for in-flight plot run before copying 16 files
    const plotFb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'message_plot',
      target: { type: 'story_message', id: 'm-2' },
      domain: 'plot',
      polarity: 'like',
    });
    const plotPromise = h.coordinator.processFeedback(plotFb);
    await plotStartedPromise;

    let copiedBeforePlotFinished = true;
    const inheritPromise = h.coordinator.withStablePlayer('g1', () => {
      const plotSummaryNow = h.workspace.readObserverDocs('g1', 'plot').summaryMd;
      copiedBeforePlotFinished = !plotSummaryNow.includes('当场见分晓');
      h.workspace.createGame({ gameId: 'g2', title: '继承新篇', inheritFromGameId: 'g1' });
    });

    releaseSlowPlotRun();
    await Promise.all([plotPromise, inheritPromise]);
    assert.equal(copiedBeforePlotFinished, false);
    assert.match(h.workspace.readObserverDocs('g2', 'plot').summaryMd, /当场见分晓/);

    // 5. Trailing preference context includes DIRECTION.md + plot/writing summaries cleanly
    h.workspace.writeDirectionMd('g1', '保持海边小店慢节奏日常');
    const trailing = h.coordinator.buildTrailingPreferenceContext('g1');
    assert.match(trailing, /保持海边小店慢节奏日常/);
    assert.match(trailing, /当场见分晓/);
    assert.match(trailing, /克制白描/);
    assert.equal(/SUMMARY\.md|DIRECTION\.md|PROFILE\.md/.test(trailing), false);
  } finally {
    await h.cleanup();
  }
});

test('ObserverAgent cold-parent runOneShotSubagent mounts structured_output with full ObjectJsonSchema and enforces domain validation', async () => {
  const h = createTestHarness();
  try {
    h.workspace.createGame({ gameId: 'g1', title: '冷启动测试' });
    const cwd = h.workspace.observerDir('g1', 'character');
    let registeredStructuredTool: any;

    (h.runtime.ctx as any).agents = {
      get: () => undefined,
      async create(opts: any) {
        const fakeAgentCtx: any = {
          tools: {
            register(def: any) {
              if (def.name === 'structured_output') registeredStructuredTool = def;
              return () => {};
            },
            restrict: () => () => {},
            guard: () => () => {},
          },
          on: () => () => {},
        };
        const fakeAgent: any = {
          id: opts.sessionId,
          session: { header: opts.meta, append: () => {} },
          ctx: fakeAgentCtx,
          cancel: () => {},
          followup: () => {},
          async whenIdle() {
            assert.ok(registeredStructuredTool);
            assert.equal(registeredStructuredTool.parameters.type, 'object');
            writeFileAtomic(path.join(cwd, 'SUMMARY.md'), '# 当前偏好摘要\n\n- 冷启动完成的人物偏好。\n');
            let concluded = false;
            await registeredStructuredTool.execute(
              {
                judgment: 'like',
                conclusionSummary: '冷启动人物观察成功',
                actualKeywords: ['沉稳'],
                applicableConditions: ['日常'],
                counterExamples: [],
                uncertainty: 'low',
                hypothesisFeature: '沉稳同伴',
                alternativeExplanations: [],
                questionsToTest: [],
                characterHypotheses: [
                  {
                    category: 'personality',
                    feature: '沉稳',
                    keywords: ['可靠'],
                    explanation: '对话沉稳',
                    applicableConditions: ['日常'],
                    counterExamples: [],
                  },
                ],
              },
              { concludeTurn: () => { concluded = true; } },
            );
            assert.equal(concluded, true);
          },
        };
        (h.runtime.ctx as any).agentPresets = {
          mount: async () => ({ id: opts.meta.agentPreset }),
        };
        await opts.setup(fakeAgentCtx, fakeAgent);
        return { agent: fakeAgent, dispose: async () => {} };
      },
    };

    const fb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'character_card',
      target: { type: 'character', id: 'c1' },
      domain: 'character',
      polarity: 'like',
    });
    const res = await h.coordinator.processFeedback(fb);
    assert.equal(res.updatedSummary, true);
    assert.match(h.workspace.readProfileMd('g1'), /冷启动完成的人物偏好/);
  } finally {
    await h.cleanup();
  }
});

test('ObserverAgent uses ctx.subagents.startActivation with delivery: "caller" when parent Story Agent is live (visible in DSH WebUI, zero notifySettlement)', async () => {
  const h = createTestHarness();
  try {
    h.workspace.createGame({ gameId: 'g1', title: 'UI可见性与隔离测试' });
    const cwd = h.workspace.observerDir('g1', 'plot');
    let capturedActivationSpec: any;
    let createCalled = false;
    let parentFollowupCalled = false;
    let parentSteerCalled = false;
    let disposed = false;

    const liveStoryParent: any = {
      id: 'story-sess-live',
      model: {
        current: () => ({ provider: 'openrouter', model: 'deepseek/deepseek-v3.2' }),
      },
      followup: () => {
        parentFollowupCalled = true;
      },
      steer: () => {
        parentSteerCalled = true;
      },
    };

    (h.runtime.ctx as any).subagents = {
      async startActivation(spec: any) {
        capturedActivationSpec = spec;
        writeFileAtomic(
          path.join(cwd, 'SUMMARY.md'),
          '# 当前偏好摘要\n\n- 冲突余波忌琐碎收尾拖节奏，留一两处强视觉残象即速切下一推动点。\n',
        );
        return {
          childId: 'sub-plot-obs-live-1',
          name: spec.name,
          result: Promise.resolve({
            stopReason: 'completed',
            output: [],
            structured: {
              judgment: 'dislike',
              conclusionSummary: '冲突余波忌琐碎清点拖慢节奏',
              actualKeywords: ['节奏紧凑', '强视觉残象'],
              applicableConditions: ['冲突余波与转场'],
              counterExamples: ['逐项清点物品'],
              uncertainty: 'low',
              hypothesisFeature: '冲突后快切推进',
              alternativeExplanations: [],
              questionsToTest: [],
            },
          }),
          dispose: async () => {
            disposed = true;
          },
        };
      },
    };

    (h.runtime.ctx as any).agents = {
      get: (id: string) => (id === 'story-sess-live' ? liveStoryParent : undefined),
      async create() {
        createCalled = true;
        throw new Error('Live-parent Observer should use ctx.subagents.startActivation instead of ctx.agents.create');
      },
    };

    const fb = h.workspace.recordFeedback({
      gameId: 'g1',
      uiEntry: 'message_plot',
      target: { type: 'story_message', id: 'msg-1' },
      domain: 'plot',
      polarity: 'dislike',
      freeText: '冲突刚停时一直在捡哨子和果子，太拖节奏了',
    });

    const res = await h.coordinator.processFeedback(fb, { parentSessionId: 'story-sess-live' });
    assert.equal(res.updatedSummary, true);
    assert.equal(res.nativeSessionId, 'sub-plot-obs-live-1');
    assert.equal(createCalled, false);
    assert.equal(parentFollowupCalled, false);
    assert.equal(parentSteerCalled, false);
    assert.equal(disposed, true);

    // Must register in Story's subagent/catalog via startActivation with delivery: 'caller'
    assert.ok(capturedActivationSpec);
    assert.equal(capturedActivationSpec.provider, 'spawn');
    assert.equal(capturedActivationSpec.parent, liveStoryParent);
    assert.equal(capturedActivationSpec.delivery, 'caller');
    assert.equal(capturedActivationSpec.cwd, cwd);
    assert.equal(capturedActivationSpec.agentPreset, 'tarven-plot-observer');
    assert.match(capturedActivationSpec.name, /^plot-observer-[0-9a-f]{8}$/);
    assert.ok(capturedActivationSpec.outputSchema);

    // Inherits parent model read-only as fallback when observer route is unset
    assert.deepEqual(capturedActivationSpec.agentOptions, {
      provider: 'openrouter',
      model: 'deepseek/deepseek-v3.2',
    });

    // Task prompt reinforces 4-axis abstraction & SUMMARY.md bullet cap at @D0 tail
    const capturedPromptText = capturedActivationSpec.prompt.map((b: any) => b.text ?? '').join('\n');
    assert.match(capturedPromptText, /情绪的\/美感的\/文学的\/逻辑的/);
    assert.match(capturedPromptText, /SUMMARY\.md 不超过 10 条/);
  } finally {
    await h.cleanup();
  }
});
