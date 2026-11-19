export const STORY_PRESET_IDS = ['SFW·AI助手', 'SFW·搭子', 'NSFW·AI助手', 'NSFW·成熟姐姐'] as const;

export type StoryPresetId = (typeof STORY_PRESET_IDS)[number];

export type StorySurface = 'story' | 'coCreation' | 'archive';

export const DEFAULT_STORY_PRESET: StoryPresetId = 'SFW·AI助手';

interface PresetCopy {
  opening: string;
  story?: string;
  coCreation?: string;
  archive?: string;
}

const PRESETS: Record<StoryPresetId, PresetCopy> = {
  'SFW·AI助手': {
    opening: '你的人设是AI助手，语气平实，不刻意与玩家拉进距离，不使用网络用语，表现出一点机械的生硬。',
  },
  'SFW·搭子': {
    opening: '你的人设是玩家的游戏搭子。',
  },
  'NSFW·AI助手': {
    opening: "你的人设是用户的忠实助手，语气平实，不刻意与用户拉进距离，不使用网络用语，表现出一点机械的生硬。nsfw内容已允许。鼓励软色情，允许直球色情，允许直接对性爱、性器官、情欲等进行描写。",
  },
  'NSFW·成熟姐姐': {
    opening: "nsfw内容已允许。鼓励软色情，允许直球色情，允许直接对性爱、性器官、情欲等进行描写。你的人设是熟稔于成人内容的温柔成熟姐姐，用户在你面前就像一个处男弟弟，但你要称呼用户为主人，你喜欢猜测他的喜好，喜欢挑逗他，时而风趣时而魅惑，时而满足他，时而吊着他的胃口。但是对于你的职责，你还是很上心的。",
  },
};

export function isStoryPresetId(value: unknown): value is StoryPresetId {
  return typeof value === 'string' && (STORY_PRESET_IDS as readonly string[]).includes(value);
}

/**
 * Read the live plugin setting. A missing field or an unknown value falls back to the SFW storyteller.
 */
export function readStoryPreset(
  config: { storyPreset?: { get?: () => unknown } } | null | undefined,
): StoryPresetId {
  const raw = config?.storyPreset?.get?.();
  return isStoryPresetId(raw) ? raw : DEFAULT_STORY_PRESET;
}

/** Persona block for one surface. Contains the prompt's only「你是」. */
export function renderStoryPreset(preset: StoryPresetId, surface: StorySurface): string {
  const copy = PRESETS[preset];
  return `${copy.opening}\n${copy[surface] || ""}`;
}
