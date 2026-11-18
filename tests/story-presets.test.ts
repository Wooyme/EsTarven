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
import { WishAssistant } from '../src/agents/story/wish-assistant.ts';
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
    wish: new WishAssistant(runtime, async () => []),
  };
}

function promptsOf(box: ReturnType<typeof harness>) {
  return {
    story: box.story.buildSystemPrompt(),
    coCreation: box.coCreation.buildSystemPrompt(),
    wish: box.wish.buildSystemPrompt(),
    archive: box.archive.buildSystemPrompt(),
  };
}

test('default preset leads every story prompt and is the only 你是', () => {
  const prompts = promptsOf(harness());
  assert.equal(readStoryPreset(undefined), 'SFW·说书人');
  assert.deepEqual([...STORY_PRESET_IDS], ['SFW·说书人', 'SFW·搭子', 'NSFW·夜谈', 'NSFW·放肆']);

  assert.match(prompts.story, /^你是说书人。/);
  assert.match(prompts.coCreation, /^你是说书人。/);
  assert.match(prompts.wish, /^你是说书人。/);
  assert.match(prompts.archive, /^你是说书人。/);

  assert.ok(prompts.story.indexOf('围绕当下的具体情境') > prompts.story.indexOf('你是说书人'));
  assert.ok(prompts.coCreation.indexOf('正式故事还没开始') > 0);
  assert.ok(prompts.wish.indexOf('一句话说清') > prompts.wish.indexOf('你是说书人'));
  assert.ok(prompts.archive.indexOf('整理成结构化归档草稿') > 0);

  for (const prompt of Object.values(prompts)) {
    assert.deepEqual(prompt.match(/你是/g), ['你是']);
    for (const name of ROLE_NAMES) assert.equal(prompt.includes(name), false, name);
  }

  assert.match(prompts.story, /design_character/);
  assert.match(prompts.story, /设定底稿与正文文风隔离/);
  assert.match(prompts.story, /不得把叙述人设或尺度写进这些参数/);
  assert.match(prompts.coCreation, /complete_co_creation/);
  assert.match(prompts.coCreation, /不做长线规划与伏笔/);
  assert.match(prompts.coCreation, /individual\/collective\/mystic\/construct/);
  assert.match(prompts.wish, /publish_wish_suggestions/);
  assert.match(prompts.wish, /一句话说清/);
  assert.match(prompts.archive, /read_chapter_source/);
  assert.match(prompts.archive, /极简索引/);
});

test('SFW stays off explicit sex and NSFW story presets state the adult boundary', () => {
  const storyteller = harness('SFW·说书人');
  const buddy = harness('SFW·搭子');
  for (const prompt of Object.values(promptsOf(storyteller))) {
    assert.doesNotMatch(prompt, /直接写性行为/);
  }
  for (const prompt of Object.values(promptsOf(buddy))) {
    assert.doesNotMatch(prompt, /直接写性行为/);
  }

  const buddyStory = buddy.story.buildSystemPrompt();
  assert.match(buddyStory, /心跳、脸热/);
  assert.match(buddyStory, /不写露骨性内容/);

  for (const id of ['NSFW·夜谈', 'NSFW·放肆'] as const) {
    const story = harness(id).story.buildSystemPrompt();
    assert.match(story, /直接写性行为/);
    assert.match(story, /参与亲密或性的角色都是虚构的成年人/);
    assert.match(story, /不写未成年人/);
    assert.doesNotMatch(story, /可以写未成年人|未成年人可以/);
  }
  assert.match(harness('NSFW·夜谈').story.buildSystemPrompt(), /不淡出/);
  assert.match(harness('NSFW·放肆').story.buildSystemPrompt(), /粗口/);
});

test('co-creation, wishes, and archives keep their job boundaries under every preset', () => {
  for (const id of STORY_PRESET_IDS) {
    const box = harness(id);
    assert.match(box.coCreation.buildSystemPrompt(), /人设不得写入 WORLD\.md、PROTAGONIST\.md、OPENING\.md/);
  }

  const intimate = harness('NSFW·夜谈');
  const archive = intimate.archive.buildSystemPrompt();
  assert.match(archive, /极简事实/);
  assert.match(archive, /不写成情色/);
  assert.doesNotMatch(archive, /直接写性行为/);

  const wish = intimate.wish.buildSystemPrompt();
  assert.match(wish, /一句说清/);
  assert.match(wish, /不展开过程/);
});

test('the next buildSystemPrompt follows a live storyPreset change', () => {
  const box = harness('SFW·说书人');
  assert.match(box.story.buildSystemPrompt(), /^你是说书人。/);
  box.set('NSFW·放肆');
  assert.match(box.story.buildSystemPrompt(), /^你是放肆。/);
  assert.match(box.coCreation.buildSystemPrompt(), /^你是放肆。/);
  box.set('SFW·搭子');
  assert.match(box.wish.buildSystemPrompt(), /^你是搭子。/);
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
    assert.equal(context.includes('你是说书人'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
