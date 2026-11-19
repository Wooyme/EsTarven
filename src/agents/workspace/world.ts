import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SUBJECT_KINDS,
  type ChapterRecord,
  type CharacterCard,
  type EntityCard,
  type GameInfo,
  type GamePhase,
  type GameSummary,
  type PlayerCharacter,
  type SceneCard,
  type SubjectKind,
  type SubjectRecord,
  type WorldSettingCard,
} from '../../ui/remote.ts';
import { createChapter, listChapters, saveChapterRecord } from './chapters.ts';
import {
  asStringArray,
  parseMarkdownDocument,
  sectionOf,
  serializeMarkdownDocument,
  writeFileAtomic,
} from './markdown.ts';
import { ensureObserverDirectories, inheritPlayerPreferences } from './observers.ts';
import { assertSafeId, type WorkspacePaths } from './paths.ts';

// ── Game Lifecycle & Co-Creation ─────────────────────────────────────────────

export interface CreateGameOptions {
  gameId?: string;
  title?: string;
  workspaceId?: string;
  coCreationSessionId?: string;
  inheritFromGameId?: string;
  inheritSetupFromGameId?: string;
}

export function createGame(paths: WorkspacePaths, options: CreateGameOptions = {}): GameInfo {
  const gameId = assertSafeId(options.gameId ?? `game-${crypto.randomUUID().slice(0, 8)}`, '游戏 ID');
  const dir = paths.gameDir(gameId);
  if (fs.existsSync(path.join(dir, 'GAME.md'))) {
    throw new Error(`篇章已存在：${gameId}`);
  }

  const { inheritFromGameId, inheritSetupFromGameId } = options;
  for (const sourceGameId of [inheritFromGameId, inheritSetupFromGameId]) {
    if (sourceGameId && !hasGame(paths, sourceGameId)) {
      throw new Error(`继承来源篇章不存在：${sourceGameId}`);
    }
  }

  const title = options.title?.trim() || '未命名篇章';
  const sourceWorldDir = inheritSetupFromGameId ? paths.worldDir(inheritSetupFromGameId) : undefined;
  const setupFiles = Object.entries({
    'WORLD.md': `# ${title}\n`,
    'PROTAGONIST.md': serializeMarkdownDocument({
      frontmatter: { revision: 1, name: '', gender: '' },
      title: '待确认主角',
    }),
    'DIRECTION.md': '# 本篇故事基调\n',
    'OPENING.md': '# 开篇情境\n',
  }).map(([filename, initialContent]) => {
    const sourceFile = sourceWorldDir && path.join(sourceWorldDir, filename);
    const content = sourceFile && fs.existsSync(sourceFile) ? fs.readFileSync(sourceFile) : initialContent;
    if (filename === 'PROTAGONIST.md' && sourceFile && fs.existsSync(sourceFile)) {
      const doc = parseMarkdownDocument(content.toString());
      doc.frontmatter.gender = '';
      return { filename, content: serializeMarkdownDocument({ ...doc, sections: [...doc.sections] }) };
    }
    return { filename, content };
  });

  for (const sub of [
    paths.worldDir(gameId),
    paths.subjectsDir(gameId),
    paths.charactersDir(gameId),
    paths.scenesDir(gameId),
    paths.settingsDir(gameId),
    paths.chaptersDir(gameId),
    paths.observerEventsDir(gameId),
  ]) {
    fs.mkdirSync(sub, { recursive: true });
  }

  for (const { filename, content } of setupFiles) {
    writeFileAtomic(path.join(paths.worldDir(gameId), filename), content);
  }

  ensureObserverDirectories(paths, gameId);
  if (inheritFromGameId) {
    inheritPlayerPreferences(paths, (id) => hasGame(paths, id), inheritFromGameId, gameId);
  }

  const createdAt = new Date().toISOString();
  writeFileAtomic(
    path.join(dir, 'GAME.md'),
    serializeMarkdownDocument({
      frontmatter: {
        gameId,
        workspaceId: options.workspaceId ?? null,
        phase: 'co_creation',
        coCreationConfirmed: false,
        coCreationSessionId: options.coCreationSessionId ?? null,
        createdAt,
      },
      title,
    }),
  );

  return getGame(paths, gameId);
}

export function hasGame(paths: WorkspacePaths, gameId: string): boolean {
  try {
    return fs.existsSync(path.join(paths.gameDir(gameId), 'GAME.md'));
  } catch {
    return false;
  }
}

export function listGames(paths: WorkspacePaths): GameSummary[] {
  if (!fs.existsSync(paths.gamesRoot())) return [];
  const summaries: GameSummary[] = [];
  for (const entry of fs.readdirSync(paths.gamesRoot(), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const gameFile = path.join(paths.gamesRoot(), entry.name, 'GAME.md');
    if (!fs.existsSync(gameFile)) continue;
    try {
      const info = getGame(paths, entry.name);
      summaries.push({
        gameId: info.gameId,
        title: info.title,
        createdAt: info.createdAt,
        ...(info.workspaceId ? { workspaceId: info.workspaceId } : {}),
        phase: info.phase,
      });
    } catch {
      // Ignore malformed non-game directory
    }
  }
  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getGame(paths: WorkspacePaths, gameId: string): GameInfo {
  const gameFile = path.join(paths.gameDir(gameId), 'GAME.md');
  if (!fs.existsSync(gameFile)) throw new Error(`未找到篇章：${gameId}`);
  const doc = parseMarkdownDocument(fs.readFileSync(gameFile, 'utf-8'));
  const worldMd = readWorldMd(paths, gameId);
  const worldDoc = parseMarkdownDocument(worldMd);
  const protagonist = readPlayerCharacter(paths, gameId);
  const openingMd = readOpeningMd(paths, gameId);
  const openingDoc = parseMarkdownDocument(openingMd);
  const openingBody = (openingDoc.preamble || [...openingDoc.sections.values()].join('\n\n')).trim();
  const worldBody = (worldDoc.preamble || [...worldDoc.sections.values()].join('\n\n')).trim();

  const title = (worldDoc.title && worldDoc.title !== '未命名篇章' ? worldDoc.title : doc.title) || '未命名篇章';
  const phase: GamePhase = doc.frontmatter.phase === 'playing' ? 'playing' : 'co_creation';
  const coCreationConfirmed = Boolean(doc.frontmatter.coCreationConfirmed) || phase === 'playing';
  const readyToStart = Boolean(protagonist?.name.trim() && protagonist.gender && worldBody && openingBody);
  const workspaceId =
    typeof doc.frontmatter.workspaceId === 'string' && doc.frontmatter.workspaceId
      ? doc.frontmatter.workspaceId
      : undefined;
  const coCreationSessionId =
    typeof doc.frontmatter.coCreationSessionId === 'string' && doc.frontmatter.coCreationSessionId
      ? doc.frontmatter.coCreationSessionId
      : undefined;

  return {
    gameId,
    title,
    createdAt: typeof doc.frontmatter.createdAt === 'string' ? doc.frontmatter.createdAt : new Date(0).toISOString(),
    ...(workspaceId ? { workspaceId } : {}),
    phase,
    ...(coCreationSessionId ? { coCreationSessionId } : {}),
    coCreationConfirmed,
    readyToStart,
    openingSummary: openingBody,
  };
}

export function updateGameMeta(
  paths: WorkspacePaths,
  gameId: string,
  patch: {
    title?: string;
    workspaceId?: string;
    phase?: GamePhase;
    coCreationConfirmed?: boolean;
    coCreationSessionId?: string;
  },
): GameInfo {
  const gameFile = path.join(paths.gameDir(gameId), 'GAME.md');
  if (!fs.existsSync(gameFile)) throw new Error(`未找到篇章：${gameId}`);
  const doc = parseMarkdownDocument(fs.readFileSync(gameFile, 'utf-8'));
  const nextFm: Record<string, unknown> = {
    ...doc.frontmatter,
    ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
    ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
    ...(patch.coCreationConfirmed !== undefined ? { coCreationConfirmed: patch.coCreationConfirmed } : {}),
    ...(patch.coCreationSessionId !== undefined ? { coCreationSessionId: patch.coCreationSessionId } : {}),
  };
  writeFileAtomic(
    gameFile,
    serializeMarkdownDocument({
      frontmatter: nextFm,
      title: patch.title?.trim() || doc.title || '未命名篇章',
      preamble: doc.preamble,
      sections: [...doc.sections.entries()],
    }),
  );
  return getGame(paths, gameId);
}

export function confirmCoCreation(
  paths: WorkspacePaths,
  gameId: string,
): { game: GameInfo; chapter: ChapterRecord } {
  const current = getGame(paths, gameId);
  if (current.coCreationConfirmed) {
    const existingChapter = listChapters(paths, gameId)[0];
    if (!existingChapter) throw new Error('主线首章不存在');
    return { game: current, chapter: existingChapter };
  }
  const protagonist = readPlayerCharacter(paths, gameId);
  if (!current.readyToStart || !protagonist?.name.trim()) {
    throw new Error('请先在共创中确认世界背景、玩家角色姓名、性别与设定以及开篇情境');
  }

  upsertSubject(paths, gameId, {
    id: 'protagonist',
    name: protagonist.name.trim(),
    kind: 'individual',
    knownFacts: protagonist.description.trim(),
  });

  const existingChapters = listChapters(paths, gameId);
  const chapter =
    existingChapters.length > 0
      ? existingChapters[0]!
      : createChapter(paths, gameId, {
          kind: 'mainline',
          opening: current.openingSummary,
        });

  const updated = updateGameMeta(paths, gameId, {
    title: current.title,
    phase: 'playing',
    coCreationConfirmed: true,
  });
  return { game: updated, chapter };
}

// ── World Files & Player Character ───────────────────────────────────────────

export function readWorldMd(paths: WorkspacePaths, gameId: string): string {
  const p = path.join(paths.worldDir(gameId), 'WORLD.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
}

export function writeWorldMd(paths: WorkspacePaths, gameId: string, content: string): void {
  writeFileAtomic(path.join(paths.worldDir(gameId), 'WORLD.md'), content);
}

export function readDirectionMd(paths: WorkspacePaths, gameId: string): string {
  const p = path.join(paths.worldDir(gameId), 'DIRECTION.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
}

export function writeDirectionMd(
  paths: WorkspacePaths,
  gameId: string,
  directive: string,
  action: 'append' | 'replace' = 'append',
): string {
  const trimmed = directive.trim();
  if (!trimmed) throw new Error('故事基调内容不能为空');
  const current = readDirectionMd(paths, gameId).trim();
  const next =
    action === 'replace' || !current || current === '# 本篇故事基调'
      ? `# 本篇故事基调\n\n- ${trimmed}\n`
      : `${current}\n- ${trimmed}\n`;
  writeFileAtomic(path.join(paths.worldDir(gameId), 'DIRECTION.md'), next);
  return readDirectionMd(paths, gameId);
}

export function readOpeningMd(paths: WorkspacePaths, gameId: string): string {
  const p = path.join(paths.worldDir(gameId), 'OPENING.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
}

export function readPlayerCharacter(paths: WorkspacePaths, gameId: string): PlayerCharacter | null {
  const p = path.join(paths.worldDir(gameId), 'PROTAGONIST.md');
  if (!fs.existsSync(p)) return null;
  const doc = parseMarkdownDocument(fs.readFileSync(p, 'utf-8'));
  const fmName = typeof doc.frontmatter.name === 'string' ? doc.frontmatter.name.trim() : '';
  const titleName = doc.title && doc.title !== '待确认主角' && doc.title !== '我的角色' ? doc.title.trim() : '';
  const name = fmName || titleName;
  const revision =
    typeof doc.frontmatter.revision === 'number' && doc.frontmatter.revision >= 1 ? doc.frontmatter.revision : 1;
  const parts: string[] = [];
  if (doc.preamble) parts.push(doc.preamble);
  for (const [heading, content] of doc.sections.entries()) {
    parts.push(doc.sections.size === 1 && heading === '角色描述' ? content : `## ${heading}\n\n${content}`);
  }
  return {
    name,
    ...(doc.frontmatter.gender === '男' || doc.frontmatter.gender === '女' ? { gender: doc.frontmatter.gender } : {}),
    description: parts.join('\n\n').trim(),
    revision,
  };
}

export function updatePlayerCharacter(
  paths: WorkspacePaths,
  gameId: string,
  input: { revision: number; name: string; description: string },
): PlayerCharacter {
  const name = input.name.trim();
  if (!name) throw new Error('主角姓名不能为空');
  const current = readPlayerCharacter(paths, gameId) ?? { name: '', description: '', revision: 1 };
  if (input.revision !== current.revision) {
    throw new Error('主角资料已更新，请刷新后重试');
  }
  const nextRevision = current.revision + 1;
  writeFileAtomic(
    path.join(paths.worldDir(gameId), 'PROTAGONIST.md'),
    serializeMarkdownDocument({
      frontmatter: { revision: nextRevision, name, gender: current.gender ?? '' },
      title: name,
      preamble: input.description.trim(),
    }),
  );
  if (hasSubject(paths, gameId, 'protagonist') || getGame(paths, gameId).coCreationConfirmed) {
    upsertSubject(paths, gameId, {
      id: 'protagonist',
      name,
      kind: 'individual',
      knownFacts: input.description.trim(),
    });
  }
  return { ...current, name, description: input.description.trim(), revision: nextRevision };
}

// ── Subjects (`world/subjects/*.md`) ─────────────────────────────────────────

export function hasSubject(paths: WorkspacePaths, gameId: string, subjectId: string): boolean {
  try {
    return fs.existsSync(path.join(paths.subjectsDir(gameId), `${assertSafeId(subjectId, '主体 ID')}.md`));
  } catch {
    return false;
  }
}

export function getSubject(paths: WorkspacePaths, gameId: string, subjectId: string): SubjectRecord {
  const file = path.join(paths.subjectsDir(gameId), `${assertSafeId(subjectId, '主体 ID')}.md`);
  if (!fs.existsSync(file)) throw new Error(`主体不存在：${subjectId}`);
  return parseSubjectFile(subjectId, fs.readFileSync(file, 'utf-8'));
}

export function listSubjects(paths: WorkspacePaths, gameId: string): SubjectRecord[] {
  const dir = paths.subjectsDir(gameId);
  if (!fs.existsSync(dir)) return [];
  const records: SubjectRecord[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    records.push(parseSubjectFile(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
  }
  return records.sort((a, b) =>
    a.id === 'protagonist' ? -1 : b.id === 'protagonist' ? 1 : a.id.localeCompare(b.id),
  );
}

function parseSubjectFile(fallbackId: string, raw: string): SubjectRecord {
  const doc = parseMarkdownDocument(raw);
  const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
  const rawKind = typeof doc.frontmatter.kind === 'string' ? doc.frontmatter.kind.trim() : 'individual';
  const kind: SubjectKind = (SUBJECT_KINDS as readonly string[]).includes(rawKind)
    ? (rawKind as SubjectKind)
    : 'individual';
  const name =
    (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
  const knownFacts = (sectionOf(doc, ['已知信息', '已知事实']) || doc.preamble).trim();
  const heldItemsAndInfo = sectionOf(doc, ['相关线索与物品', '所持信息与器物']).trim();
  return {
    id,
    name,
    kind,
    knownFacts,
    ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}),
  };
}

export function upsertSubject(
  paths: WorkspacePaths,
  gameId: string,
  subject: SubjectRecord,
): SubjectRecord {
  const id = assertSafeId(subject.id, '主体 ID');
  const name = subject.name.trim();
  if (!name) throw new Error('主体名称不能为空');
  if (!(SUBJECT_KINDS as readonly string[]).includes(subject.kind)) {
    throw new Error(`非法主体类型：${String(subject.kind)}`);
  }
  const existing = hasSubject(paths, gameId, id) ? getSubject(paths, gameId, id) : undefined;
  const held = subject.heldItemsAndInfo?.trim() ?? existing?.heldItemsAndInfo ?? '';
  const sections: [string, string][] = [['已知信息', subject.knownFacts.trim()]];
  if (held) {
    sections.push(['相关线索与物品', held]);
  }
  writeFileAtomic(
    path.join(paths.subjectsDir(gameId), `${id}.md`),
    serializeMarkdownDocument({
      frontmatter: { id, name, kind: subject.kind },
      title: name,
      sections,
    }),
  );
  return getSubject(paths, gameId, id);
}

// ── Characters (`world/characters/*.md`) ─────────────────────────────────────

export function hasCharacter(paths: WorkspacePaths, gameId: string, charId: string): boolean {
  try {
    return fs.existsSync(path.join(paths.charactersDir(gameId), `${assertSafeId(charId, '人物 ID')}.md`));
  } catch {
    return false;
  }
}

export function listCharacters(paths: WorkspacePaths, gameId: string): CharacterCard[] {
  const dir = paths.charactersDir(gameId);
  if (!fs.existsSync(dir)) return [];
  const items: CharacterCard[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    items.push(parseCharacterCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export function getCharacter(paths: WorkspacePaths, gameId: string, charId: string): CharacterCard {
  const file = path.join(paths.charactersDir(gameId), `${assertSafeId(charId, '人物 ID')}.md`);
  if (!fs.existsSync(file)) throw new Error(`人物档案不存在：${charId}`);
  return parseCharacterCard(charId, fs.readFileSync(file, 'utf-8'));
}

function parseCharacterCard(fallbackId: string, raw: string): CharacterCard {
  const doc = parseMarkdownDocument(raw);
  const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
  const name = (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
  const gender = typeof doc.frontmatter.gender === 'string' ? doc.frontmatter.gender.trim() : '未知';
  const affiliations = asStringArray(doc.frontmatter.affiliations);
  return {
    id,
    type: 'character',
    name,
    gender,
    affiliations,
    content: doc.body,
  };
}

// ── Scenes (`world/scenes/*.md`) ─────────────────────────────────────────────

export function listScenes(paths: WorkspacePaths, gameId: string): SceneCard[] {
  const dir = paths.scenesDir(gameId);
  if (!fs.existsSync(dir)) return [];
  const subjects = new Map(listSubjects(paths, gameId).map((s) => [s.id, s]));
  const items: SceneCard[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    items.push(parseSceneCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8'), subjects));
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export function getScene(paths: WorkspacePaths, gameId: string, sceneId: string): SceneCard {
  const file = path.join(paths.scenesDir(gameId), `${assertSafeId(sceneId, '场景 ID')}.md`);
  if (!fs.existsSync(file)) throw new Error(`场景档案不存在：${sceneId}`);
  const subjects = new Map(listSubjects(paths, gameId).map((s) => [s.id, s]));
  return parseSceneCard(sceneId, fs.readFileSync(file, 'utf-8'), subjects);
}

function parseSceneCard(
  fallbackId: string,
  raw: string,
  subjects: ReadonlyMap<string, SubjectRecord>,
): SceneCard {
  const doc = parseMarkdownDocument(raw);
  const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
  const name = (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
  const spaceType = typeof doc.frontmatter.spaceType === 'string' ? doc.frontmatter.spaceType.trim() : '场所';
  const parentSceneId =
    typeof doc.frontmatter.parentSceneId === 'string' && doc.frontmatter.parentSceneId.trim()
      ? doc.frontmatter.parentSceneId.trim()
      : null;
  const ownerId = typeof doc.frontmatter.ownerId === 'string' ? doc.frontmatter.ownerId.trim() : '';
  const ownerName = subjects.get(ownerId)?.name ?? ownerId;
  const structure = sectionOf(doc, ['空间结构']).trim();
  const atmosphere = sectionOf(doc, ['氛围与细节', '氛围与风物']).trim();
  return {
    id,
    type: 'location',
    name,
    spaceType,
    parentSceneId,
    ownerId,
    ownerName,
    structure,
    atmosphere,
    content: doc.body,
  };
}

export function sceneRevision(paths: WorkspacePaths, gameId: string): number {
  const scenes = listScenes(paths, gameId);
  const hash = crypto.createHash('sha1');
  for (const s of scenes) {
    hash.update(`${s.id}:${s.ownerId}:${s.parentSceneId ?? ''}:${s.content.length};`);
  }
  return Number.parseInt(hash.digest('hex').slice(0, 8), 16);
}

// ── World Settings (`world/settings/*.md`) ───────────────────────────────────

export function listWorldSettings(paths: WorkspacePaths, gameId: string): WorldSettingCard[] {
  const dir = paths.settingsDir(gameId);
  if (!fs.existsSync(dir)) return [];
  const items: WorldSettingCard[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    items.push(parseWorldSettingCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export function upsertWorldSetting(
  paths: WorkspacePaths,
  gameId: string,
  input: { id?: string; title: string; ownerIds: string[]; content: string },
): WorldSettingCard {
  const title = input.title.trim();
  if (!title) throw new Error('世界设定标题不能为空');
  const ownerIds = [...new Set(input.ownerIds.map((id) => id.trim()).filter(Boolean))];
  if (ownerIds.length === 0) {
    throw new Error('世界设定条目必须绑定至少一个归属主体 (ownerIds)');
  }
  for (const ownerId of ownerIds) {
    if (!hasSubject(paths, gameId, ownerId)) {
      throw new Error(`世界设定的归属主体不存在：${ownerId}`);
    }
  }
  const id = assertSafeId(input.id ?? `setting-${crypto.randomUUID().slice(0, 8)}`, '设定 ID');
  writeFileAtomic(
    path.join(paths.settingsDir(gameId), `${id}.md`),
    serializeMarkdownDocument({
      frontmatter: { id, title, ownerIds },
      title,
      sections: [['设定说明', input.content.trim()]],
    }),
  );
  return parseWorldSettingCard(id, fs.readFileSync(path.join(paths.settingsDir(gameId), `${id}.md`), 'utf-8'));
}

function parseWorldSettingCard(fallbackId: string, raw: string): WorldSettingCard {
  const doc = parseMarkdownDocument(raw);
  const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
  const title = (typeof doc.frontmatter.title === 'string' && doc.frontmatter.title.trim()) || doc.title || id;
  const ownerIds = asStringArray(doc.frontmatter.ownerIds);
  return {
    id,
    type: 'world_setting',
    title,
    name: title,
    ownerIds,
    content: doc.body,
  };
}

export function listEntityCards(paths: WorkspacePaths, gameId: string): EntityCard[] {
  return [
    ...listCharacters(paths, gameId),
    ...listScenes(paths, gameId),
    ...listWorldSettings(paths, gameId),
  ];
}

// ── Subject -> Character Reference Transfer ─────────────────────────────────

export function transferSubjectReferences(
  paths: WorkspacePaths,
  gameId: string,
  fromSubjectId: string,
  toCharacterId: string,
): void {
  if (fromSubjectId === toCharacterId) {
    throw new Error('转移来源与目标不能相同');
  }
  if (!hasSubject(paths, gameId, fromSubjectId)) {
    throw new Error(`待转移的简单主体不存在：${fromSubjectId}`);
  }
  if (hasCharacter(paths, gameId, fromSubjectId)) {
    throw new Error(`完整人物不能作为简单主体转移来源：${fromSubjectId}`);
  }
  if (!hasCharacter(paths, gameId, toCharacterId) || !hasSubject(paths, gameId, toCharacterId)) {
    throw new Error(`转移目标必须是已有完整人物：${toCharacterId}`);
  }

  // 1. Transfer heldItemsAndInfo if source had any
  const fromSubj = getSubject(paths, gameId, fromSubjectId);
  const toSubj = getSubject(paths, gameId, toCharacterId);
  if (fromSubj.heldItemsAndInfo && !toSubj.heldItemsAndInfo?.includes(fromSubj.heldItemsAndInfo)) {
    upsertSubject(paths, gameId, {
      ...toSubj,
      heldItemsAndInfo: [toSubj.heldItemsAndInfo, fromSubj.heldItemsAndInfo].filter(Boolean).join('\n'),
    });
  }

  // 2. Rewrite EventLog ownerIds & participantIds across all chapters
  for (const chapter of listChapters(paths, gameId)) {
    let touched = false;
    const updatedEvents = chapter.events.map((evt) => {
      const nextOwners = [...new Set(evt.ownerIds.map((id) => (id === fromSubjectId ? toCharacterId : id)))];
      const nextParticipants = evt.participantIds
        ? [
            ...new Set(
              evt.participantIds
                .map((id) => (id === fromSubjectId ? toCharacterId : id))
                .filter((id) => !nextOwners.includes(id)),
            ),
          ]
        : undefined;
      if (
        nextOwners.join(',') !== evt.ownerIds.join(',') ||
        (nextParticipants ?? []).join(',') !== (evt.participantIds ?? []).join(',')
      ) {
        touched = true;
      }
      return {
        ...evt,
        ownerIds: nextOwners,
        ...(nextParticipants && nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
      };
    });
    if (touched) {
      saveChapterRecord(paths, gameId, {
        ...chapter,
        revision: chapter.revision + 1,
        events: updatedEvents,
      });
    }
  }

  // 3. Rewrite Scene ownerId references
  const scenesDir = paths.scenesDir(gameId);
  if (fs.existsSync(scenesDir)) {
    for (const entry of fs.readdirSync(scenesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const filePath = path.join(scenesDir, entry.name);
      const doc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
      if (doc.frontmatter.ownerId === fromSubjectId) {
        writeFileAtomic(
          filePath,
          serializeMarkdownDocument({
            frontmatter: { ...doc.frontmatter, ownerId: toCharacterId },
            title: doc.title,
            preamble: doc.preamble,
            sections: [...doc.sections.entries()],
          }),
        );
      }
    }
  }

  // 4. Rewrite WorldSetting ownerIds references
  const settingsDir = paths.settingsDir(gameId);
  if (fs.existsSync(settingsDir)) {
    for (const entry of fs.readdirSync(settingsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const filePath = path.join(settingsDir, entry.name);
      const doc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
      const owners = asStringArray(doc.frontmatter.ownerIds);
      if (owners.includes(fromSubjectId)) {
        const nextOwners = [...new Set(owners.map((id) => (id === fromSubjectId ? toCharacterId : id)))];
        writeFileAtomic(
          filePath,
          serializeMarkdownDocument({
            frontmatter: { ...doc.frontmatter, ownerIds: nextOwners },
            title: doc.title,
            preamble: doc.preamble,
            sections: [...doc.sections.entries()],
          }),
        );
      }
    }
  }

  // 5. Delete original simple subject file
  fs.rmSync(path.join(paths.subjectsDir(gameId), `${fromSubjectId}.md`), { force: true });
}
