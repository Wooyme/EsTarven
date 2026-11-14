import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TarvenRuntime } from '../src/tarven/runtime.ts';
import { FixtureLlmDriver } from '../tests/helpers/fixture-llm-driver.ts';
import { OBSERVER_DOMAINS } from '../src/tarven/types.ts';

async function runStageFEvaluation() {
  const evalWs = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-eval-stage-f-'));
  const rt = new TarvenRuntime(evalWs, {
    llmDriver: new FixtureLlmDriver(),
    maxTurnsPerSession: 4,
    maxContextBytes: 8192,
  });

  await rt.world.createGameInCoCreation({
    gameId: 'game-1',
    title: '评估测试篇',
    context: '边境自治港湾的契约调查',
  });
  await rt.world.confirmCoCreationAndStartActOne({
    gameId: 'game-1',
    worldSettingSummary: '边境自治港湾的契约调查。',
    openingSceneTitle: '序幕开启',
    openingLocation: {
      id: 'loc_1',
      name: '第三栈桥',
      summary: '外港交通枢纽。',
      traits: ['外港', '栈桥'],
    },
    openingProtagonistCompanion: {
      id: 'char_1',
      name: '同伴甲',
      role: '调查搭档',
      keywords: ['守信', '冷静'],
      description: '与主角同行的调查搭档。',
    },
  });
  await rt.executeStoryTurn({
    gameId: 'game-1',
    playerInput: 'Turn 2: 展开调查并遇到监察官。',
    introduceCharacter: {
      id: 'char_2',
      name: '对手乙',
      role: '城邦监察官',
      narrativeNeed: '代表议会进行盘查',
    },
  });

  let pureDialogueTurns = 0;
  let toolInvokedTurns = 1;
  let explicitFeedbacksSubmitted = 0;

  // Simulate 8 pure narrative turns (low-cost path: 0 Observer runs)
  for (let i = 3; i <= 10; i++) {
    await rt.executeStoryTurn({
      gameId: 'game-1',
      playerInput: `Turn ${i}: 在栈桥与地下船坞之间展开潜行调查，观察守卫换岗规律。`,
    });
    pureDialogueTurns++;
  }

  // Simulate explicit UI feedback interactions across Character, Plot, Writing, Scene, World
  await rt.submitExplicitUiFeedback({
    gameId: 'game-1',
    uiEntry: 'character_card',
    target: { type: 'character', id: 'char_2' },
    polarity: 'dislike',
    continueSeeingRating: 'high',
    freeText: '虽然讨厌监察官的苛刻作风，但宿敌交锋张力极佳，强烈希望继续登场',
  });
  explicitFeedbacksSubmitted++;

  for (let k = 1; k <= 5; k++) {
    await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'message_plot',
      target: { type: 'story_message', id: `msg-game-1-main-t${k + 2}` },
      polarity: k === 3 ? 'uninterested' : 'like',
      freeText: `第 ${k} 次显式剧情评价：偏爱试探博弈与代价交换，平淡过渡段需紧凑`,
    });
    explicitFeedbacksSubmitted++;
  }

  await rt.submitExplicitUiFeedback({
    gameId: 'game-1',
    uiEntry: 'message_writing',
    target: { type: 'story_message', id: 'msg-game-1-main-t5' },
    polarity: 'like',
    freeText: '对峙场景的动作留白与器物细节非常到位',
  });
  explicitFeedbacksSubmitted++;

  // Simulate branch rollback at Turn 8
  const rb = await rt.world.rollbackAndForkBranch({
    gameId: 'game-1',
    fromBranchId: 'main',
    targetTurnNumber: 8,
    newBranchId: 'branch-eval-t8',
    reasonDomain: 'plot',
    freeTextReason: '希望在第八回合采取设局反制而非正面冲突',
  });
  explicitFeedbacksSubmitted++;

  // Continue on the forked branch, including 1 new character via design_character
  await rt.executeStoryTurn({
    gameId: 'game-1',
    branchId: rb.newBranch.branchId,
    playerInput: '在分叉线上邀请地下炼金公证人登场见证契约。',
    introduceCharacter: {
      id: 'notary_voss',
      name: '沃斯公证人 (Notary Voss)',
      role: '中立契约公证人',
      narrativeNeed: '以严苛法典条文约束双方阵营',
    },
  });
  toolInvokedTurns++;

  // Create Game 2 in Co-Creation mode with a current-game taste override
  await rt.world.createGameInCoCreation({
    gameId: 'game-2',
    title: '星海孤航：静默黎明',
    themeOverride: '轻松太空日常与冷幽默单元剧',
  });
  toolInvokedTurns++;

  rt.world.negotiateCoCreation({
    gameId: 'game-2',
    playerRequest: '本局尝试慢节奏太空日常，暂不搞高压城邦权谋。',
    tasteOverrides: ['慢节奏太空日常与冷幽默，不搞高压权谋'],
  });

  await rt.world.confirmCoCreationAndStartActOne({
    gameId: 'game-2',
    worldSettingSummary: '偏远星域巡航的旧式科考船黎明号。',
    openingSceneTitle: '舰桥咖啡机的第三次罢工',
  });

  const state = rt.getDashboardState('game-1');
  const metrics = state.cacheMetrics;

  const observerReport = OBSERVER_DOMAINS.map((dom) => {
    const files = rt.observers.readObserverFiles(rt.defaultPlayerId, dom);
    return {
      domain: dom,
      generation: files.sessionState.generation,
      turnCountInCurrentGen: files.sessionState.turnCount,
      rotations: files.sessionState.rotationHistory.length,
      memoryBytes: Buffer.byteLength(files.memoryMd, 'utf-8'),
      summaryLines: files.summaryMd.split('\n').filter(Boolean).length,
    };
  });

  console.log(
    JSON.stringify(
      {
        pureDialogueTurns,
        toolInvokedTurns,
        explicitFeedbacksSubmitted,
        promptContextVersion: state.promptSnapshot?.version ?? 0,
        cacheMetrics: {
          stableSystemPrefixTokens: metrics.stableSystemPrefixTokens,
          dynamicTrailingContextTokens: metrics.dynamicTrailingContextTokens,
          prompt_cache_hit_tokens: metrics.prompt_cache_hit_tokens,
          prompt_cache_miss_tokens: metrics.prompt_cache_miss_tokens,
          cacheHitRatio: metrics.cacheHitRatio,
          totalTurnsMeasured: metrics.totalTurnsMeasured,
        },
        observerReport,
        totalPopEvents: rt.store.readAllRaw(rt.defaultPlayerId).length,
      },
      null,
      2,
    ),
  );
}

runStageFEvaluation().catch((err) => {
  console.error(err);
  process.exit(1);
});
