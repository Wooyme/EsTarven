import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TarvenRuntime } from '../src/tarven/runtime.ts';
import { resolveDshProfile, setupDshProfile } from '../src/tarven/dsh-profile.ts';
import {
  checkFilePermission,
  executeSandboxedShell,
  SandboxViolationError,
} from '../src/tarven/permissions.ts';
import type { ExposurePayload, InferencePayload, ObservationEnvelope } from '../src/tarven/types.ts';

import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';

function createTempWorkspace(prefix = 'tarven-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Profile workspace deployment', () => {
  it('uses the native global DSH home and honors its environment overrides', () => {
    const defaultHome = path.join(os.homedir(), '.dsh');
    for (const env of [{}, { DSH_HOME: '' }, { DSH_HOME: '   ' }]) {
      assert.equal(resolveDshProfile('/unrelated/project', env).homeDir, defaultHome);
    }
    assert.equal(resolveDshProfile('/unrelated/project', {}).profileDir,
      path.join(defaultHome, 'profiles/EsTarven'));
    assert.equal(resolveDshProfile('/unrelated/project', { DSH_HOME: '~/custom-dsh' }).homeDir,
      path.join(os.homedir(), 'custom-dsh'));
    assert.equal(resolveDshProfile('/unrelated/project', { DSH_HOME: './custom-dsh' }).homeDir,
      path.resolve('custom-dsh'));
  });

  it('isolates profiles without importing legacy stories, workspace registrations or chat logs', (t) => {
    const root = createTempWorkspace('tarven-profiles-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'plugins/dsh-tarven-plugin'), { recursive: true });
    const legacyFiles = ['workspace/game.json', '.dsh-home/storages/workspace.json', '.dsh-home/sessions/old.jsonl'];
    for (const file of legacyFiles) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), 'legacy data');
    }
    const env = { DSH_HOME: path.join(root, 'test-global-home') };
    const first = resolveDshProfile(root, env);
    setupDshProfile(first);
    const userPatch = '- id: custom-setting\n  disabled: true\n';
    fs.writeFileSync(path.join(first.profileDir, 'cordis.patch.yml'), userPatch);
    fs.writeFileSync(path.join(first.workspaceDir, 'first-story'), 'profile one');
    setupDshProfile(first);
    const second = resolveDshProfile(root, { ...env, TARVEN_PROFILE: 'AnotherStory' });
    setupDshProfile(second);

    assert.equal(first.profileName, 'EsTarven');
    assert.equal(first.workspaceDir, path.join(first.profileDir, 'workspace'));
    assert.deepEqual(fs.readdirSync(second.workspaceDir), []);
    for (const profile of [first, second]) {
      assert.deepEqual(fs.readdirSync(profile.sessionsDir), []);
      assert.deepEqual(fs.readdirSync(profile.storagesDir), []);
    }
    assert.equal(fs.readFileSync(path.join(first.profileDir, 'cordis.patch.yml'), 'utf-8'), userPatch);
    for (const file of legacyFiles) assert.equal(fs.readFileSync(path.join(root, file), 'utf-8'), 'legacy data');
    assert.throws(() => resolveDshProfile(root, { TARVEN_PROFILE: '../other' }), /profile name/);
    assert.throws(() => resolveDshProfile(root, { TARVEN_PROFILE: '..' }), /profile name/);
  });

  it('keeps profile data in the global home and repairs plugin links after moving the project', (t) => {
    const temp = createTempWorkspace('tarven-relocation-');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const beforeRoot = path.join(temp, 'original project');
    fs.mkdirSync(path.join(beforeRoot, 'plugins/dsh-tarven-plugin'), { recursive: true });
    const env = { DSH_HOME: path.join(temp, 'test-global-home') };
    const before = resolveDshProfile(beforeRoot, env);
    setupDshProfile(before);
    const link = path.join(before.profileDir, 'node_modules/dsh-tarven-plugin');
    // A copied profile can contain a dangling absolute link from its previous host.
    fs.unlinkSync(link);
    fs.symlinkSync('/unavailable/previous-install/plugins/dsh-tarven-plugin', link);
    setupDshProfile(before);
    assert.equal(path.isAbsolute(fs.readlinkSync(link)), false);
    fs.writeFileSync(path.join(before.workspaceDir, 'story'), 'keep this story');

    const afterRoot = path.join(temp, 'moved project');
    fs.renameSync(beforeRoot, afterRoot);
    const after = resolveDshProfile(afterRoot, env);
    setupDshProfile(after);
    assert.equal(after.profileDir, before.profileDir);
    assert.equal(fs.readFileSync(path.join(after.workspaceDir, 'story'), 'utf-8'), 'keep this story');
    assert.equal(fs.realpathSync(path.join(after.profileDir, 'node_modules/dsh-tarven-plugin')),
      path.join(afterRoot, 'plugins/dsh-tarven-plugin'));
    const manifest = JSON.parse(fs.readFileSync(path.join(after.profileDir, 'package.json'), 'utf-8'));
    assert.equal(manifest.dependencies['dsh-tarven-plugin'].includes(beforeRoot), false);
    const patch: Array<{ id: string; config: Record<string, string> }> =
      JSON.parse(fs.readFileSync(after.runtimePatchPath, 'utf-8'));
    assert.equal(patch.find((row) => row.id === 'storage-json')?.config.root, after.storagesDir);
    assert.equal(patch.find((row) => row.id === 'session-persistence-jsonl')?.config.root, after.sessionsDir);
    assert.equal(patch.find((row) => row.id === 'dsh-tarven-plugin')?.config.workspaceDirectory, after.workspaceDir);
    assert.equal(resolveDshProfile(afterRoot, { DSH_HOME: path.join(temp, 'custom-home') }).homeDir,
      path.join(temp, 'custom-home'));
  });
});

async function seedTestStoryGame(rt: TarvenRuntime, gameId = 'game-1'): Promise<void> {
  await rt.world.createGameInCoCreation({
    gameId,
    title: '测试故事局',
    context: '一座边境自治城邦的旧日契约调查。',
  });
  await rt.world.confirmCoCreationAndStartActOne({
    gameId,
    worldSettingSummary: '一座边境自治城邦的旧日契约调查。',
    openingSceneTitle: '序幕开启',
    openingLocation: {
      id: 'loc_1',
      name: '第三栈桥',
      summary: '边境城邦外港的交通枢纽。',
      traits: ['边境港湾', '夜间航道'],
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
    gameId,
    playerInput: '沿着第三栈桥展开初步调查。',
    introduceCharacter: {
      id: 'char_2',
      name: '对手乙',
      role: '城邦监察官',
      narrativeNeed: '代表议会进行盘查',
    },
  });
}

describe('Tarven DSH Plugin v3 — Mandatory 9-Suite Acceptance Tests', () => {
  it('1. 权限与隔离测试 (Permissions & Isolation)', async () => {
    const ws = createTempWorkspace('tarven-perm-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');
    const playerId = rt.defaultPlayerId;

    const storyActor = {
      kind: 'story_agent' as const,
      playerId,
      gameId: 'game-1',
      branchId: 'main',
    };

    // Story Agent cannot write to observers/ or observer-events/
    assert.equal(
      checkFilePermission(
        ws,
        storyActor,
        `players/${playerId}/observers/character/SUMMARY.md`,
        'write',
      ).allowed,
      false,
    );
    assert.equal(
      checkFilePermission(
        ws,
        storyActor,
        `players/${playerId}/observer-events/events.jsonl`,
        'write',
      ).allowed,
      false,
    );

    // Story Agent cannot read private observer MEMORY.md or HYPOTHESES.md
    assert.equal(
      checkFilePermission(
        ws,
        storyActor,
        `players/${playerId}/observers/character/MEMORY.md`,
        'read',
      ).allowed,
      false,
    );
    assert.equal(
      checkFilePermission(
        ws,
        storyActor,
        `players/${playerId}/observers/plot/HYPOTHESES.md`,
        'read',
      ).allowed,
      false,
    );

    // Story Agent CAN read PROFILE.md and observers/<domain>/SUMMARY.md
    assert.equal(
      checkFilePermission(ws, storyActor, `players/${playerId}/PROFILE.md`, 'read').allowed,
      true,
    );
    assert.equal(
      checkFilePermission(
        ws,
        storyActor,
        `players/${playerId}/observers/character/SUMMARY.md`,
        'read',
      ).allowed,
      true,
    );

    // Story Agent CAN write to active branch in games/
    assert.equal(
      checkFilePermission(ws, storyActor, 'games/game-1/branches/main/STORY.md', 'write').allowed,
      true,
    );

    // Observer isolation: CharacterObserver can write to its own directory, but NOT games/ or other observers
    const charObsActor = {
      kind: 'observer' as const,
      playerId,
      domain: 'character' as const,
    };
    assert.equal(
      checkFilePermission(
        ws,
        charObsActor,
        `players/${playerId}/observers/character/MEMORY.md`,
        'write',
      ).allowed,
      true,
    );
    assert.equal(
      checkFilePermission(
        ws,
        charObsActor,
        `players/${playerId}/observers/plot/MEMORY.md`,
        'write',
      ).allowed,
      false,
    );
    assert.equal(
      checkFilePermission(ws, charObsActor, 'games/game-1/branches/main/WORLD.md', 'write')
        .allowed,
      false,
    );

    // Sandboxed shell: allows rg/grep/find/cat inside active branch, blocks parent traversal and private observer paths
    const okShell = await executeSandboxedShell({
      workspaceRoot: ws,
      actor: storyActor,
      command: 'rg "同伴甲" characters/',
    });
    assert.equal(okShell.exitCode, 0);
    assert.ok(okShell.stdout.includes('同伴甲'));

    await assert.rejects(async () => {
      await executeSandboxedShell({
        workspaceRoot: ws,
        actor: storyActor,
        command: 'cat ../../../players/default-player/observers/character/MEMORY.md',
      });
    }, SandboxViolationError);

    await assert.rejects(async () => {
      await executeSandboxedShell({
        workspaceRoot: ws,
        actor: storyActor,
        command: 'cat observers/character/MEMORY.md',
      });
    }, SandboxViolationError);

    // Formal character creation requires calling design_character first
    assert.throws(() => {
      rt.writeCharacterFileWithGuard({
        gameId: 'game-1',
        branchId: 'main',
        characterId: 'unregistered_npc',
        content: '# Unregistered NPC',
      });
    }, /TOOL_GUARD_VIOLATION/);
  });

  it('2. 回退一致性测试 (Git Branch Rollback & Exposure Rejection)', async () => {
    const ws = createTempWorkspace('tarven-rollback-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });

    await rt.world.createGameInCoCreation({
      gameId: 'game-rb',
      title: '回退一致性测试局',
    });
    await rt.world.confirmCoCreationAndStartActOne({
      gameId: 'game-rb',
      worldSettingSummary: '测试回退与Git快照绑定。',
      openingSceneTitle: '第一幕开启',
      openingProtagonistCompanion: {
        id: 'char_x',
        name: '角色X (Character X)',
        role: '核心同伴',
        keywords: ['守礼', '剑客'],
        description: '状态：存活 (Alive)。随主角一同踏入迷雾。',
      },
    });

    // Turn 2 & Turn 3: Character X remains alive
    await rt.executeStoryTurn({
      gameId: 'game-rb',
      playerInput: 'Turn 2: 与角色X并肩侦查钟楼。',
    });
    await rt.executeStoryTurn({
      gameId: 'game-rb',
      playerInput: 'Turn 3: 角色X发现密道入口。',
    });

    // Turn 4: Character X dies in an ambush
    const turn4 = await rt.executeStoryTurn({
      gameId: 'game-rb',
      playerInput: 'Turn 4: 强行突围，角色X在伏击中阵亡。',
    });
    const charXPathMain = path.join(
      rt.world.getBranchDir('game-rb', 'main'),
      'characters',
      'char_x.md',
    );
    fs.writeFileSync(
      charXPathMain,
      '# 角色X (Character X)\n\n状态：阵亡 (Dead at Turn 4)。\n',
      'utf-8',
    );
    rt.world.commitTurnCheckpoint({
      gameId: 'game-rb',
      branchId: 'main',
      turnNumber: 4,
      sessionSeq: 4,
      assistantMessageId: turn4.assistantMessageId,
      assistantText: 'Turn 4: 角色X阵亡。',
      toolCallIds: turn4.toolCallIds,
    });

    // Turn 5: aftermath on main branch
    await rt.executeStoryTurn({
      gameId: 'game-rb',
      playerInput: 'Turn 5: 独自埋葬角色X的佩剑。',
    });

    // Rollback to Turn 3 into a new branch
    const rbResult = await rt.world.rollbackAndForkBranch({
      gameId: 'game-rb',
      fromBranchId: 'main',
      targetTurnNumber: 3,
      newBranchId: 'branch-saved-x',
      reasonDomain: 'plot',
      freeTextReason: '不希望角色X在第四回合草率阵亡',
    });

    assert.equal(rbResult.newBranch.branchId, 'branch-saved-x');
    const newBranchCheckpoints = rt.world.listCheckpoints('game-rb', 'branch-saved-x');
    assert.equal(newBranchCheckpoints[newBranchCheckpoints.length - 1].turnNumber, 3);

    // Verify in new branch: Character X is Alive, and Turn 4/5 death does not exist
    const charXInNewBranch = fs.readFileSync(
      path.join(rt.world.getBranchDir('game-rb', 'branch-saved-x'), 'characters', 'char_x.md'),
      'utf-8',
    );
    assert.ok(charXInNewBranch.includes('存活 (Alive)'));
    assert.ok(!charXInNewBranch.includes('阵亡 (Dead at Turn 4)'));

    // Verify in old branch ('main'): Turn 4 death is still preserved
    const charXInOldBranch = fs.readFileSync(charXPathMain, 'utf-8');
    assert.ok(charXInOldBranch.includes('阵亡 (Dead at Turn 4)'));

    // Verify Turn 4 & Turn 5 exposures in old branch are marked as 'rejected'
    const mainExposures = rt.store.listEvents(rt.defaultPlayerId, {
      kind: 'Exposure',
      gameId: 'game-rb',
      branchId: 'main',
    }) as ObservationEnvelope<ExposurePayload>[];
    const turn4Exp = mainExposures.find((e) => e.turnId === 'turn-4');
    assert.ok(turn4Exp);
    assert.equal(turn4Exp.payload.status, 'rejected');
  });

  it('3. 统一协议完备性测试 (POP v1 Integrity & Idempotency)', async () => {
    const ws = createTempWorkspace('tarven-pop-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    const allEvents = rt.store.readAllRaw(rt.defaultPlayerId);
    assert.ok(allEvents.length > 0);

    for (const ev of allEvents) {
      assert.equal(ev.schemaVersion, 1);
      assert.ok(ev.eventId);
      assert.ok(ev.playerId);
      assert.ok(ev.createdAt);
      assert.ok(ev.domain);
      assert.ok(['Hypothesis', 'Exposure', 'Feedback', 'Inference'].includes(ev.kind));
      assert.ok(ev.target && ev.target.type && ev.target.id);
    }

    // Replaying the exact same eventId is idempotent and does not duplicate records
    const sampleEvent = allEvents[0];
    const countBefore = allEvents.length;
    rt.store.append(sampleEvent);
    assert.equal(rt.store.readAllRaw(rt.defaultPlayerId).length, countBefore);
  });

  it('4. 多域独立性与错误容忍测试 (Direct UI Routing & Fault Containment)', async () => {
    const ws = createTempWorkspace('tarven-isolation-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    // Simulate failure in SceneObserver
    rt.observers.setSimulatedFailure('scene', true);

    const sceneSub = await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'location_card',
      target: { type: 'location', id: 'loc_1' },
      polarity: 'like',
      freeText: '喜欢外港栈桥的夜间灯影氛围',
    });
    assert.equal(sceneSub.feedbackEnvelope.domain, 'scene');
    assert.ok(sceneSub.observerResult);
    assert.equal(sceneSub.observerResult.result, 'failed');

    // Other Observers (Character, Plot, Writing, World) continue working normally
    const charSub = await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'character_card',
      target: { type: 'character', id: 'char_1' },
      polarity: 'like',
      freeText: '欣赏同伴甲在危机中沉着守信的表现',
    });
    assert.equal(charSub.feedbackEnvelope.domain, 'character');
    assert.ok(charSub.observerResult);
    assert.equal(charSub.observerResult.result, 'updated');

    // Rollback without reasonDomain stays domain: 'shared' and does not guess a domain via semantic router
    const unclassifiedRb = await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'rollback',
      target: { type: 'story_message', id: 'msg-game-1-main-t1' },
      polarity: 'dislike',
      freeText: '',
    });
    assert.equal(unclassifiedRb.feedbackEnvelope.domain, 'shared');
    assert.equal(unclassifiedRb.observerResult, null);
  });

  it('5. 记忆整合与会话轮转测试 (Memory Consolidation & Session Rotation)', async () => {
    const ws = createTempWorkspace('tarven-rotate-');
    // Set maxTurnsPerSession to 5
    const rt = new TarvenRuntime(ws, { maxTurnsPerSession: 5, llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    const initialState = rt.observers.getSessionState(rt.defaultPlayerId, 'plot');
    const initialSessionId = initialState.sessionId;

    // Trigger 6 explicit plot feedback events (> 5 threshold)
    for (let i = 1; i <= 6; i++) {
      await rt.submitExplicitUiFeedback({
        gameId: 'game-1',
        uiEntry: 'message_plot',
        target: { type: 'story_message', id: 'msg-game-1-main-t2' },
        polarity: i % 3 === 0 ? 'uninterested' : 'like',
        freeText: `第 ${i} 次剧情试探博弈与反转节奏反馈`,
      });
    }

    const rotatedState = rt.observers.getSessionState(rt.defaultPlayerId, 'plot');
    assert.notEqual(rotatedState.sessionId, initialSessionId);
    assert.ok(rotatedState.generation > initialState.generation);
    assert.ok(rotatedState.rotationHistory.length >= 1);

    // Check compaction archive in observations/ and bounded MEMORY.md
    const obsDir = path.join(ws, 'players', rt.defaultPlayerId, 'observers', 'plot', 'observations');
    const archiveFiles = fs.readdirSync(obsDir).filter((f) => f.startsWith('compaction-gen-'));
    assert.ok(archiveFiles.length >= 1);

    const memoryMd = fs.readFileSync(
      path.join(ws, 'players', rt.defaultPlayerId, 'observers', 'plot', 'MEMORY.md'),
      'utf-8',
    );
    assert.ok(memoryMd.includes('长期精炼结论'));
  });

  it('6. 偏好归因测试 (Nuanced Attribution: Hate Person vs Love Tension, Uninterested, Conditional Style)', async () => {
    const ws = createTempWorkspace('tarven-attribution-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    // Case A: Player dislikes character as a person, but rates continueSeeingRating='high'
    const resA = await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'character_card',
      target: { type: 'character', id: 'char_2' },
      polarity: 'dislike',
      continueSeeingRating: 'high',
      freeText: '讨厌监察官的苛刻作风，但宿敌交锋张力拉满，强烈希望继续看到他出场交锋',
    });

    assert.ok(resA.observerResult);
    assert.equal(resA.observerResult.result, 'updated');
    const charInferences = rt.store.listEvents(rt.defaultPlayerId, {
      kind: 'Inference',
      domain: 'character',
    }) as ObservationEnvelope<InferencePayload>[];
    const latestCharInf = charInferences[charInferences.length - 1];
    assert.equal(latestCharInf.payload.judgment, 'want_more');

    // Case B: Writing style feedback with freeText context
    const resB = await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      uiEntry: 'message_writing',
      target: { type: 'story_message', id: 'msg-game-1-main-t2' },
      polarity: 'like',
      freeText: '非常喜欢雨夜对峙时的动作留白与光影细节',
    });
    assert.ok(resB.observerResult);
    const writingInferences = rt.store.listEvents(rt.defaultPlayerId, {
      kind: 'Inference',
      domain: 'writing',
    }) as ObservationEnvelope<InferencePayload>[];
    const latestWritingInf = writingInferences[writingInferences.length - 1];
    assert.ok(latestWritingInf.payload.summary.length > 0);
  });

  it('7. 关键词闭环测试 (Prompt-Driven Character Design & Attribution)', async () => {
    const ws = createTempWorkspace('tarven-keywords-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    const turnRes = await rt.executeStoryTurn({
      gameId: 'game-1',
      playerInput: '在议会密室会见流亡女王伊莎贝拉。',
      introduceCharacter: {
        id: 'isabella',
        name: '伊莎贝拉 (Isabella)',
        role: '流亡女王 / 议会密使',
        narrativeNeed: '就城邦契约提出苛刻条件',
        actualStoryParagraph:
          '流亡女王**伊莎贝拉 (Isabella)**端坐在议会密室的主位上，以一枚银质怀表作为契约筹码展开谈判。',
      },
    });

    assert.ok(turnRes.invokedObserverTools.includes('design_character'));

    await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      turnId: turnRes.turnId,
      uiEntry: 'character_card',
      target: { type: 'character', id: 'isabella' },
      polarity: 'like',
      continueSeeingRating: 'high',
      freeText: '喜欢女王殿下在谈判中表现出的筹码博弈感',
    });

    const exposures = rt.store.listEvents(rt.defaultPlayerId, {
      kind: 'Exposure',
      domain: 'character',
      targetId: 'isabella',
    }) as ObservationEnvelope<ExposurePayload>[];
    const isaExp = exposures[exposures.length - 1];
    assert.ok(isaExp);
    assert.ok(Array.isArray(isaExp.payload.plannedKeywords));
    assert.ok(Array.isArray(isaExp.payload.actualKeywords));
    assert.ok((isaExp.payload.actualKeywords?.length ?? 0) > 0);
  });

  it('8. 跨局开局共创测试 (Cross-Game PROFILE.md & DIRECTION.md Override Isolation)', async () => {
    const ws = createTempWorkspace('tarven-cocreation-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    const profileBeforeGame2 = fs.readFileSync(
      path.join(ws, 'players', rt.defaultPlayerId, 'PROFILE.md'),
      'utf-8',
    );

    // Start Game 2 in Co-Creation mode with a temporary taste override
    const game2Init = await rt.world.createGameInCoCreation({
      playerId: rt.defaultPlayerId,
      gameId: 'game-2',
      title: '星海孤航：静默黎明',
      themeOverride: '轻松太空日常与冷幽默单元剧',
    });
    assert.equal(game2Init.game.phase, 'co_creation');
    assert.ok(game2Init.proposals.length >= 3);
    assert.ok(game2Init.proposals[0].title.includes('轻松太空日常与冷幽默单元剧'));

    // Negotiate co-creation direction
    const negRes = rt.world.negotiateCoCreation({
      gameId: 'game-2',
      playerRequest: '这一局我想换个口味：尝试慢节奏太空日常与轻松冷幽默，暂不搞高压城邦权谋。',
      tasteOverrides: ['慢节奏太空日常与轻松冷幽默，暂不搞高压城邦权谋'],
    });

    assert.ok(negRes.directionContent.includes('慢节奏太空日常与轻松冷幽默'));
    // Long-term PROFILE.md must NOT be overwritten by current-game co-creation override
    const profileAfterNeg = fs.readFileSync(
      path.join(ws, 'players', rt.defaultPlayerId, 'PROFILE.md'),
      'utf-8',
    );
    assert.equal(profileAfterNeg, profileBeforeGame2);

    // Confirm co-creation and start Act One
    const actOne = await rt.world.confirmCoCreationAndStartActOne({
      gameId: 'game-2',
      worldSettingSummary: '一艘在偏远星域巡航的旧式科考船「黎明号」，船员们过着散漫而温情的日常。',
      openingSceneTitle: '舰桥咖啡机的第三次罢工',
    });
    assert.equal(actOne.game.phase, 'playing');
    assert.ok(actOne.actOneNarrative.includes('第一幕：舰桥咖啡机的第三次罢工'));
  });

  it('9. 低成本路径与缓存命中测试 (Zero-Observer Pure Turns & Stable Prefix Cache Hits)', async () => {
    const ws = createTempWorkspace('tarven-cache-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await seedTestStoryGame(rt, 'game-1');

    const charTurnBefore = rt.observers.getSessionState(rt.defaultPlayerId, 'character').turnCount;
    const plotTurnBefore = rt.observers.getSessionState(rt.defaultPlayerId, 'plot').turnCount;

    // Pure dialogue turn without new characters, world consults, or UI feedback -> 0 Observer runs
    const t3 = await rt.executeStoryTurn({
      gameId: 'game-1',
      playerInput: '继续沿着栈桥向前走，观察海面上的雾气变化。',
    });
    assert.equal(t3.invokedObserverTools.length, 0);
    assert.equal(
      rt.observers.getSessionState(rt.defaultPlayerId, 'character').turnCount,
      charTurnBefore,
    );
    assert.equal(
      rt.observers.getSessionState(rt.defaultPlayerId, 'plot').turnCount,
      plotTurnBefore,
    );

    const vBefore = t3.promptSnapshot.version;

    // Now user clicks Plot feedback button -> PlotObserver updates SUMMARY.md -> trailing PromptContext increments version
    await rt.submitExplicitUiFeedback({
      gameId: 'game-1',
      turnId: t3.turnId,
      uiEntry: 'message_plot',
      target: { type: 'story_message', id: t3.assistantMessageId },
      polarity: 'like',
      freeText: '喜欢栈桥调查的试探博弈与悬念递进',
    });

    const t4 = await rt.executeStoryTurn({
      gameId: 'game-1',
      playerInput: '推开三号船坞的铁门。',
    });

    assert.ok(t4.promptSnapshot.version > vBefore);
    assert.ok(t4.promptSnapshot.renderedText.includes('Tarven Dynamic Preference Context'));

    // Verify stable system prefix hit the cache on subsequent turns
    const metrics = rt.promptContext.getMetrics();
    assert.ok(metrics.prompt_cache_hit_tokens > 0);
    assert.ok(metrics.cacheHitRatio > 0.5);
  });

  it('10. 独立共创引导 Agent 对话与上下文隔离测试 (Independent Co-Creation Agent & Context Isolation)', async () => {
    const ws = createTempWorkspace('tarven-indep-cocreate-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });

    // 1. Start independent Co-Creation session
    const started = await rt.startCoCreationSession({ gameId: 'game-indep' });
    assert.equal(started.game.phase, 'co_creation');
    assert.ok(started.game.coCreation.coCreationSessionId);
    assert.notEqual(
      started.game.coCreation.coCreationSessionId,
      started.game.dshSessionId,
    );
    assert.equal(started.game.coCreation.negotiationHistory.length, 1);
    assert.equal(started.game.coCreation.negotiationHistory[0].role, 'co_creation_agent');

    // 2. Player answers Dimension 1: World
    const step1 = await rt.sendCoCreationMessage({
      gameId: 'game-indep',
      playerMessage: '想要一个漂浮在云海之上的蒸汽发条群岛世界',
    });
    assert.ok(step1.turnResult.worldSummary.includes('蒸汽发条群岛'));
    assert.equal(step1.turnResult.readyToStart, false);

    // 3. Player answers Dimension 2: Protagonist Role
    const step2 = await rt.sendCoCreationMessage({
      gameId: 'game-indep',
      playerMessage: '我想扮演一名专门修复古代巨型钟塔的年轻钟表匠，性格冷静敏锐',
    });
    assert.ok(step2.turnResult.protagonistSummary.includes('钟表匠'));
    assert.equal(step2.turnResult.readyToStart, false);

    // 4. Player answers Dimension 3: Opening Form
    const step3 = await rt.sendCoCreationMessage({
      gameId: 'game-indep',
      playerMessage: '想从一次暴风雨夜接到神秘飞艇送来的停摆怀表委托开场',
    });
    assert.ok(step3.turnResult.openingSummary.includes('停摆怀表委托'));
    assert.equal(step3.turnResult.readyToStart, true);

    // Verify STORY.md does NOT contain the Co-Creation Agent's chat dialogue before confirmation
    const storyBeforeConfirm = rt.world.readBranchWorldFiles('game-indep', 'main')['STORY.md'];
    assert.ok(!storyBeforeConfirm.includes('在这个世界里'));
    assert.equal(step1.turnResult.suggestedReplies.length, 0);
    assert.equal(step2.turnResult.suggestedReplies.length, 0);
    assert.equal(step3.turnResult.suggestedReplies.length, 0);
    assert.ok(!step1.turnResult.reply.includes('待聊'));
    assert.ok(!step1.turnResult.reply.includes('比如'));

    const bundleDuringCoCreate = rt.getDshPromptBundle('game-indep');
    assert.equal(bundleDuringCoCreate.phase, 'co_creation');

    // 5. Confirm Co-Creation -> Distills WORLD.md, DIRECTION.md, characters/protagonist.md, and generates Act 1
    const confirmed = await rt.confirmCoCreationAndStartActOne({
      gameId: 'game-indep',
    });
    assert.equal(confirmed.game.phase, 'playing');
    assert.equal(confirmed.game.coCreation.confirmed, true);

    const bundleAfterConfirm = rt.getDshPromptBundle('game-indep');
    assert.equal(bundleAfterConfirm.phase, 'playing');
    assert.ok(bundleAfterConfirm.runtimeContextText.includes('蒸汽发条群岛'));
    assert.ok(!bundleAfterConfirm.runtimeContextText.includes('在正式开启新篇之前，我想先听听你的想法'));

    const worldFiles = rt.world.readBranchWorldFiles('game-indep', 'main');
    assert.ok(worldFiles['WORLD.md'].includes('蒸汽发条群岛'));
    assert.ok(worldFiles['DIRECTION.md'].includes('钟表匠'));
    assert.ok(worldFiles['STORY.md'].includes('第一幕'));
    const cards = rt.world.listBranchEntityCards('game-indep', 'main');
    assert.ok(cards.some((c) => c.id === 'protagonist' && c.type === 'character'));
  });

  it('11. Peer Conversation View Tabs, Left Sidebar New Story Menu, Optional Feedback Inputs & AGENTS.md Modal Rule', () => {
    const agentsMd = fs.readFileSync(path.resolve(process.cwd(), 'AGENTS.md'), 'utf-8');
    assert.ok(agentsMd.includes('只在少数简单交互上使用 Modal'));
    assert.ok(agentsMd.includes('conversation.view'));
    assert.ok(agentsMd.includes('sidebar.panellist'));

    const clientPluginJs = fs.readFileSync(
      path.resolve(process.cwd(), 'plugins/dsh-tarven-plugin/src/client.js'),
      'utf-8',
    );
    // Peer tabs registered on conversation.view
    assert.ok(clientPluginJs.includes("id: 'tarven-codex'"));
    assert.ok(clientPluginJs.includes("id: 'tarven-timeline'"));
    assert.ok(clientPluginJs.includes("id: 'tarven-preferences'"));
    // Left sidebar menu bar entry registered on sidebar.panellist
    assert.ok(clientPluginJs.includes("'sidebar.panellist'"));
    assert.ok(clientPluginJs.includes("id: 'tarven-new-story'"));
    // Optional input boxes in Plot Feedback, Writing Feedback, and Codex Preferences
    assert.ok(clientPluginJs.includes('tarven-plot-optional-input'));
    assert.ok(clientPluginJs.includes('tarven-writing-optional-input'));
    assert.ok(clientPluginJs.includes('tarven-codex-optional-input'));
  });

  it('12. Clicking 开启新篇 creates a brand-new DSH session and isolated clean game context', async () => {
    const ws = createTempWorkspace('tarven-new-story-isolation-');
    const rt = new TarvenRuntime(ws, { llmDriver: new FixtureLlmDriver() });
    await rt.ensureDefaultDemoGameSeeded();

    // First game has an active story / co-creation history
    const firstSession = await rt.startCoCreationSession({
      skipInitialLlmGreeting: true,
    });
    const firstGameId = firstSession.game.gameId;
    assert.ok(firstGameId);
    await rt.sendCoCreationMessage({
      gameId: firstGameId,
      playerMessage: '想要一个蒸汽朋克雾港世界，我扮演钟表匠，从暴风雨夜怀表委托开场',
    });
    const firstGameAfterTurn = rt.world.getGame(firstGameId);
    assert.ok(firstGameAfterTurn.coCreation.negotiationHistory.length > 0);

    // User clicks "开启新篇": starts a brand-new co-creation session with skipInitialLlmGreeting: true
    const secondSession = await rt.startCoCreationSession({
      skipInitialLlmGreeting: true,
    });
    assert.notEqual(secondSession.game.gameId, firstGameId);
    assert.equal(secondSession.game.phase, 'co_creation');
    assert.equal(secondSession.game.title, '待定新篇');
    assert.equal(secondSession.game.coCreation.negotiationHistory.length, 0);
    assert.equal(secondSession.game.coCreation.worldSummary, '');
    assert.equal(secondSession.game.coCreation.protagonistSummary, '');
    assert.equal(secondSession.game.coCreation.openingSummary, '');

    const secondDashboard = rt.getDashboardState(secondSession.game.gameId);
    assert.equal(secondDashboard.cards.length, 0);
    assert.equal(secondDashboard.checkpoints.length, 0);
    const secondWorldFiles = secondDashboard.worldFiles as Record<string, string>;
    assert.ok(!secondWorldFiles['WORLD.md'].includes('蒸汽朋克雾港'));

    // Client plugin uses DSH sessions.create and uiWorkspace.openSession for new conversation creation
    const clientPluginJs = fs.readFileSync(
      path.resolve(process.cwd(), 'plugins/dsh-tarven-plugin/src/client.js'),
      'utf-8',
    );
    assert.ok(clientPluginJs.includes("sessionsRef"));
    assert.ok(clientPluginJs.includes("uiWorkspaceRef.openSession"));
    assert.ok(clientPluginJs.includes("inputActionsBySession"));
  });
});


describe('Required opening generation', () => {
  it('propagates opening generation failures even when a world summary is supplied', async (t) => {
    const ws = createTempWorkspace('tarven-opening-failure-');
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    const llmDriver = new FixtureLlmDriver();
    const rt = new TarvenRuntime(ws, { llmDriver });
    await rt.world.createGameInCoCreation({ gameId: 'game-failure', title: '开篇测试', context: '世界' });
    const storyBefore = rt.world.readBranchWorldFiles('game-failure', 'main')['STORY.md'];
    const checkpointsBefore = rt.world.listCheckpoints('game-failure', 'main');
    const generate = t.mock.method(llmDriver, 'generateActOneOpening', async () => {
      throw new Error('Opening generation failed');
    });

    await assert.rejects(rt.world.confirmCoCreationAndStartActOne({
      gameId: 'game-failure', worldSettingSummary: '玩家明确提供的世界摘要',
    }), /Opening generation failed/);

    assert.equal(generate.mock.callCount(), 1);
    assert.equal(rt.world.getGame('game-failure').phase, 'co_creation');
    assert.deepEqual(rt.world.listCheckpoints('game-failure', 'main'), checkpointsBefore);
    assert.equal(rt.world.readBranchWorldFiles('game-failure', 'main')['STORY.md'], storyBefore);
  });
});
