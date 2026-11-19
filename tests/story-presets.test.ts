import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArchiveAgent } from '../src/agents/story/archive.ts';
import { CoCreationAgent } from '../src/agents/story/co-creation.ts';
import {
  DEFAULT_STORY_PRESET,
  STORY_PRESET_IDS,
  readStoryPreset,
  type StoryPresetId,
} from '../src/agents/story/presets.ts';
import { StoryAgent } from '../src/agents/story/story.ts';
import { GameWorkspace } from '../src/agents/workspace.ts';

const ROLE_NAMES = ['开篇共创引导者', '互动故事的叙述者', '愿望助手', '章节整理助手'];

function harness(initial: StoryPresetId = DEFAULT_STORY_PRESET) {
  let current: StoryPresetId = initial;
  const runtime = () => ({ config: { storyPreset: { get: () => current } } }) as any;
  return {
    set(id: StoryPresetId) {
      current = id;
    },
    story: new StoryAgent(runtime),
    coCreation: new CoCreationAgent(runtime),
    archive: new ArchiveAgent(runtime),
  };
}

function promptsOf(box: ReturnType<typeof harness>) {
  return {
    story: box.story.buildSystemPrompt(),
    coCreation: box.coCreation.buildSystemPrompt(),
    archive: box.archive.buildSystemPrompt(),
  };
}

test('default preset leads every story prompt and keeps role boundaries clean', () => {
  const prompts = promptsOf(harness());
  assert.equal(readStoryPreset(undefined), 'SFW·AI助手');
  assert.deepEqual([...STORY_PRESET_IDS], ['SFW·AI助手', 'SFW·搭子', 'NSFW·AI助手', 'NSFW·成熟姐姐']);

  assert.match(prompts.story, /^你的人设是AI助手/);
  assert.match(prompts.coCreation, /^你的人设是AI助手/);
  assert.match(prompts.archive, /^你的人设是AI助手/);

  assert.ok(prompts.story.indexOf('<role>') > prompts.story.indexOf('你的人设是AI助手'));
  assert.ok(prompts.coCreation.indexOf('开篇共创') > 0);
  assert.ok(prompts.archive.indexOf('整理成结构化归档草稿') > 0);

  for (const prompt of Object.values(prompts)) {
    for (const name of ROLE_NAMES) assert.equal(prompt.includes(name), false, name);
  }

  assert.match(prompts.story, /design_character/);
  assert.match(prompts.story, /设定底稿与正文文风隔离/);
  assert.match(prompts.story, /反注水/);
  assert.match(prompts.coCreation, /complete_co_creation/);
  assert.match(prompts.coCreation, /不做长线规划与伏笔/);
  assert.match(prompts.coCreation, /individual\/collective\/mystic\/construct/);
  assert.match(prompts.archive, /read_chapter_source/);
  assert.match(prompts.archive, /极简索引/);
});

test('SFW stays off explicit sex and NSFW story presets state the adult boundary', () => {
  const assistant = harness('SFW·AI助手');
  const buddy = harness('SFW·搭子');
  for (const prompt of Object.values(promptsOf(assistant))) {
    assert.doesNotMatch(prompt, /nsfw内容已允许/);
  }
  for (const prompt of Object.values(promptsOf(buddy))) {
    assert.doesNotMatch(prompt, /nsfw内容已允许/);
  }

  for (const id of ['NSFW·AI助手', 'NSFW·成熟姐姐'] as const) {
    const story = harness(id).story.buildSystemPrompt();
    assert.match(story, /nsfw内容已允许/);
    assert.match(story, /鼓励软色情/);
  }
  assert.match(harness('NSFW·成熟姐姐').story.buildSystemPrompt(), /温柔成熟姐姐/);
});

test('co-creation and archives keep their job boundaries under every preset', () => {
  for (const id of STORY_PRESET_IDS) {
    const box = harness(id);
    assert.match(box.coCreation.buildSystemPrompt(), /complete_co_creation/);
    assert.match(box.archive.buildSystemPrompt(), /极简索引/);
  }
});

test('the next buildSystemPrompt follows a live storyPreset change', () => {
  const box = harness('SFW·AI助手');
  assert.match(box.story.buildSystemPrompt(), /^你的人设是AI助手/);
  box.set('NSFW·成熟姐姐');
  assert.match(box.story.buildSystemPrompt(), /温柔成熟姐姐/);
  assert.match(box.coCreation.buildSystemPrompt(), /温柔成熟姐姐/);
  box.set('SFW·搭子');
  assert.match(box.archive.buildSystemPrompt(), /^你的人设是玩家的游戏搭子/);
});

test('unknown and legacy tone settings do not change the narrator', () => {
  const unknown = new StoryAgent(() => ({ config: { storyPreset: { get: () => 'cyber-bartender' } } }) as any);
  const missing = new StoryAgent(() => ({ config: {} }) as any);
  const legacyTone = '像雨夜老侦探般低沉叙述';
  const legacy = new StoryAgent(
    () => ({ config: { tones: { get: () => ({ story: legacyTone }) } } }) as any,
  );
  assert.equal(unknown.buildSystemPrompt(), missing.buildSystemPrompt());
  assert.equal(legacy.buildSystemPrompt(), missing.buildSystemPrompt());
  assert.equal(missing.buildSystemPrompt().includes(legacyTone), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-preset-context-'));
  try {
    const workspace = new GameWorkspace(tmpDir);
    const gameId = 'g-preset';
    const direction = '用第二人称叙述，少用比喻';
    workspace.createGame({ gameId });
    workspace.writeDirectionMd(gameId, direction);
    const chapter = workspace.createChapter(gameId, { kind: 'mainline' });
    const story = new StoryAgent(
      () =>
        ({
          config: { tones: { get: () => ({ story: legacyTone }) } },
          workspace,
          observers: { buildTrailingPreferenceContext: () => '' },
        }) as any,
    );
    const context = story.buildRuntimeContext({ gameId, chapterId: chapter.id });
    assert.ok(context.includes(direction));
    assert.equal(context.includes(legacyTone), false);
    assert.equal(context.includes('你的人设是AI助手'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
