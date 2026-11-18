import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ChapterKind,
  ChapterRecord,
  ChapterWishPublic,
  SceneCard,
  ScenePositionState,
  TurnCheckpoint,
} from '../../ui/remote.ts';
import { readChapterFlow } from './flow.ts';
import {
  asStringArray,
  formatEventsSection,
  formatSceneTrail,
  parseEventsSection,
  parseMarkdownDocument,
  parseSceneTrail,
  sectionOf,
  serializeMarkdownDocument,
  writeFileAtomic,
} from './markdown.ts';
import { assertSafeId, type WorkspacePaths } from './paths.ts';
import type { ChapterSourceSnapshot, SceneTrailEntry, TranscriptTurnInput } from './types.ts';
import { getScene, hasCharacter, listScenes, sceneRevision } from './world.ts';

export function listChapters(paths: WorkspacePaths, gameId: string): ChapterRecord[] {
  const dir = paths.chaptersDir(gameId);
  if (!fs.existsSync(dir)) return [];
  const chapters: ChapterRecord[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const chapterFile = path.join(dir, entry.name, 'CHAPTER.md');
    if (!fs.existsSync(chapterFile)) continue;
    chapters.push(readChapter(paths, gameId, entry.name));
  }
  return chapters.sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
}

export function readChapter(paths: WorkspacePaths, gameId: string, chapterId: string): ChapterRecord {
  const file = path.join(paths.chapterDir(gameId, chapterId), 'CHAPTER.md');
  if (!fs.existsSync(file)) throw new Error(`未找到章节：${chapterId}`);
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  const fm = doc.frontmatter;
  const id = typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : chapterId;
  const number = typeof fm.number === 'number' ? fm.number : 1;
  const kind: ChapterKind = fm.kind === 'episode' ? 'episode' : 'mainline';
  const status = fm.status === 'archived' ? 'archived' : 'playing';
  const revision = typeof fm.revision === 'number' && fm.revision >= 1 ? fm.revision : 1;
  const sessionId = typeof fm.sessionId === 'string' && fm.sessionId ? fm.sessionId : undefined;
  const summarySessionId =
    typeof fm.summarySessionId === 'string' && fm.summarySessionId ? fm.summarySessionId : undefined;
  const trail = parseSceneTrail(sectionOf(doc, ['空间轨迹']));
  const currentSceneId =
    trail.length > 0
      ? trail.at(-1)!.sceneId
      : typeof fm.currentSceneId === 'string' && fm.currentSceneId
        ? fm.currentSceneId
        : null;
  const characterIds = asStringArray(fm.characterIds);
  const hasNextCharacterIds = Array.isArray(fm.nextCharacterIds);
  const nextCharacterIds = asStringArray(fm.nextCharacterIds);
  const locationId = typeof fm.locationId === 'string' && fm.locationId ? fm.locationId : null;
  const sourceId = typeof fm.sourceId === 'string' && fm.sourceId ? fm.sourceId : undefined;
  const opening = sectionOf(doc, ['开篇情境']).trim();
  const continuation = sectionOf(doc, ['接续状态']).trim();
  const events = parseEventsSection(sectionOf(doc, ['事件记录']), id);
  const flow = readChapterFlow(paths, gameId, id);
  const activeWish: ChapterWishPublic | undefined = flow
    ? {
        wishId: flow.wishId,
        wish: flow.wish,
        status: flow.status,
        createdAt: flow.createdAt,
      }
    : undefined;

  return {
    id,
    number,
    kind,
    title: doc.title || (kind === 'episode' ? `单元剧 ${number}` : `第 ${number} 章`),
    status,
    revision,
    ...(sessionId ? { sessionId } : {}),
    ...(typeof fm.wishAssistantSessionId === 'string' ? { wishAssistantSessionId: fm.wishAssistantSessionId } : {}),
    ...(summarySessionId ? { summarySessionId } : {}),
    currentSceneId,
    characterIds,
    ...(hasNextCharacterIds || nextCharacterIds.length > 0 ? { nextCharacterIds } : {}),
    locationId,
    ...(opening ? { opening } : {}),
    ...(sourceId ? { sourceId } : {}),
    continuation,
    events,
    ...(activeWish ? { activeWish } : {}),
  };
}

export function readSceneTrail(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): SceneTrailEntry[] {
  const file = path.join(paths.chapterDir(gameId, chapterId), 'CHAPTER.md');
  if (!fs.existsSync(file)) return [];
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  return parseSceneTrail(sectionOf(doc, ['空间轨迹']));
}

export function saveChapterRecord(
  paths: WorkspacePaths,
  gameId: string,
  chapter: ChapterRecord,
  explicitTrail?: SceneTrailEntry[],
): ChapterRecord {
  const trail = explicitTrail ?? readSceneTrail(paths, gameId, chapter.id);
  const currentSceneId = trail.length > 0 ? trail.at(-1)!.sceneId : (chapter.currentSceneId ?? null);
  const dir = paths.chapterDir(gameId, chapter.id);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(
    path.join(dir, 'CHAPTER.md'),
    serializeMarkdownDocument({
      frontmatter: {
        id: chapter.id,
        number: chapter.number,
        kind: chapter.kind,
        status: chapter.status,
        revision: chapter.revision,
        sessionId: chapter.sessionId ?? null,
        wishAssistantSessionId: chapter.wishAssistantSessionId ?? null,
        summarySessionId: chapter.summarySessionId ?? null,
        currentSceneId,
        characterIds: chapter.characterIds,
        ...(chapter.nextCharacterIds !== undefined ? { nextCharacterIds: chapter.nextCharacterIds } : {}),
        locationId: chapter.locationId ?? null,
        sourceId: chapter.sourceId ?? null,
      },
      title: chapter.title,
      sections: [
        ['开篇情境', chapter.opening ?? ''],
        ['空间轨迹', formatSceneTrail(trail)],
        ['事件记录', formatEventsSection(chapter.events)],
        ['接续状态', chapter.continuation ?? ''],
      ],
    }),
  );
  return readChapter(paths, gameId, chapter.id);
}

export function createChapter(
  paths: WorkspacePaths,
  gameId: string,
  input: {
    kind: ChapterKind;
    title?: string;
    characterIds?: string[];
    locationId?: string;
    opening?: string;
  },
): ChapterRecord {
  const existing = listChapters(paths, gameId);
  if (existing.some((c) => c.kind === input.kind && c.status !== 'archived')) {
    throw new Error(
      input.kind === 'mainline' ? '已有进行中的主线章节，请先结束并归档' : '已有进行中的单元剧，请先结束并归档',
    );
  }

  let characterIds: string[] = [];
  let locationId: string | null = null;
  let initialSceneId: string | null = null;

  if (input.kind === 'episode') {
    characterIds = [...new Set((input.characterIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (characterIds.length === 0) throw new Error('单元剧必须至少选择一位已有人物');
    for (const cid of characterIds) {
      if (cid === 'protagonist' || !hasCharacter(paths, gameId, cid)) {
        throw new Error(`单元剧所选人物不存在：${cid}`);
      }
    }
    if (
      !input.locationId?.trim() ||
      !fs.existsSync(path.join(paths.scenesDir(gameId), `${input.locationId.trim()}.md`))
    ) {
      throw new Error('单元剧必须选择一个已有地点');
    }
    locationId = input.locationId.trim();
    initialSceneId = locationId;
  } else {
    characterIds = [...new Set((input.characterIds ?? []).map((id) => id.trim()).filter(Boolean))];
    for (const cid of characterIds) {
      if (cid === 'protagonist' || !hasCharacter(paths, gameId, cid)) {
        throw new Error(`主线章节所选人物不存在或不是已建档人物（主体不算人物）：${cid}`);
      }
    }
    const lastMainline = existing.filter((c) => c.kind === 'mainline' && c.status === 'archived').at(-1);
    initialSceneId = lastMainline?.currentSceneId ?? null;
  }

  const sameKindCount = existing.filter((c) => c.kind === input.kind).length;
  const number = existing.length + 1;
  const id = `ch-${String(number).padStart(2, '0')}-${crypto.randomUUID().slice(0, 6)}`;
  const title =
    input.title?.trim() ||
    (input.kind === 'episode' ? `单元剧 ${sameKindCount + 1}` : `第 ${sameKindCount + 1} 章`);

  const trail: SceneTrailEntry[] = initialSceneId ? [{ seq: 0, sceneId: initialSceneId }] : [];
  return saveChapterRecord(
    paths,
    gameId,
    {
      id,
      number,
      kind: input.kind,
      title,
      status: 'playing',
      revision: 1,
      currentSceneId: initialSceneId,
      characterIds,
      locationId,
      ...(input.opening?.trim() ? { opening: input.opening.trim() } : {}),
      continuation: '',
      events: [],
    },
    trail,
  );
}

export function updateChapter(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  mutator: (chapter: ChapterRecord) => ChapterRecord | void,
): ChapterRecord {
  const current = readChapter(paths, gameId, chapterId);
  const copy = structuredClone(current);
  const returned = mutator(copy);
  return saveChapterRecord(paths, gameId, returned ?? copy);
}

export function bindChapterSession(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  sessionId: string,
): ChapterRecord {
  return updateChapter(paths, gameId, chapterId, (chapter) => {
    if (chapter.sessionId && chapter.sessionId !== sessionId) {
      throw new Error('该章节已绑定其他会话');
    }
    chapter.sessionId = sessionId;
  });
}

export function enterScene(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  sceneId: string,
  operationSeq = 0,
): ScenePositionState {
  const chapter = readChapter(paths, gameId, chapterId);
  if (chapter.status !== 'playing') throw new Error('已归档章节不能移动场景');
  if (chapter.kind === 'episode' && chapter.locationId !== sceneId) {
    throw new Error('单元剧只能在所选固定地点内进行');
  }
  getScene(paths, gameId, sceneId); // Ensure exists
  const trail = readSceneTrail(paths, gameId, chapterId);
  trail.push({ seq: operationSeq, sceneId });
  saveChapterRecord(paths, gameId, { ...chapter, currentSceneId: sceneId }, trail);
  return getScenePosition(paths, gameId, chapterId);
}

export function rewindScenePosition(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  fromSeq: number,
): ScenePositionState {
  const chapter = readChapter(paths, gameId, chapterId);
  const trail = readSceneTrail(paths, gameId, chapterId).filter((entry) => entry.seq < fromSeq);
  const currentSceneId =
    trail.length > 0 ? trail.at(-1)!.sceneId : chapter.kind === 'episode' ? (chapter.locationId ?? null) : null;
  saveChapterRecord(paths, gameId, { ...chapter, currentSceneId }, trail);
  return getScenePosition(paths, gameId, chapterId);
}

export function getScenePosition(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ScenePositionState {
  const chapter = readChapter(paths, gameId, chapterId);
  const allScenes = listScenes(paths, gameId);
  const byId = new Map(allScenes.map((s) => [s.id, s]));
  const currentScene = chapter.currentSceneId ? (byId.get(chapter.currentSceneId) ?? null) : null;
  const pathChain: SceneCard[] = [];
  const seen = new Set<string>();
  let cursor = currentScene;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    pathChain.unshift(cursor);
    cursor = cursor.parentSceneId ? (byId.get(cursor.parentSceneId) ?? null) : null;
  }
  const children = currentScene ? allScenes.filter((s) => s.parentSceneId === currentScene.id) : [];
  const siblings = currentScene
    ? allScenes.filter((s) => s.parentSceneId === currentScene.parentSceneId && s.id !== currentScene.id)
    : [];
  return {
    currentSceneId: currentScene?.id ?? null,
    currentScene,
    path: pathChain,
    children,
    siblings,
    revision: sceneRevision(paths, gameId),
  };
}

// ── Chapter Transcript Snapshot ─────────────────────────────────────────────

export function snapshotChapterTranscript(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  turns: readonly TranscriptTurnInput[],
): ChapterSourceSnapshot {
  const filtered = turns.map((t) => ({ ...t, text: t.text.replace(/\r\n/g, '\n').trim() })).filter((t) => t.text);
  if (filtered.length === 0) {
    return { id: '', text: '', lineCount: 0, ranges: [] };
  }
  const blocks: string[] = [];
  const ranges: ChapterSourceSnapshot['ranges'] = [];
  let currentLine = 1;
  for (let i = 0; i < filtered.length; i++) {
    const turn = filtered[i]!;
    const speaker = turn.role === 'user' ? '【玩家】' : '【叙述】';
    const block = `${speaker}\n${turn.text}`;
    const blockLines = block.split('\n').length;
    const startLine = currentLine;
    const endLine = currentLine + blockLines - 1;
    ranges.push({
      role: turn.role,
      ...(turn.messageId ? { messageId: turn.messageId } : {}),
      ...(turn.seq !== undefined ? { seq: turn.seq } : {}),
      startLine,
      endLine,
    });
    blocks.push(block);
    currentLine = endLine + 2; // 1 blank line separator between blocks
  }
  const text = blocks.join('\n\n');
  const id = crypto.createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16);
  const dir = paths.chapterDir(gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, `source-${id}.txt`), text);
  writeFileAtomic(
    path.join(dir, `source-${id}.jsonl`),
    ranges.map((r) => JSON.stringify(r)).join('\n'),
  );
  return {
    id,
    text,
    lineCount: text.split('\n').length,
    ranges,
  };
}

export function readChapterSource(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  sourceId?: string,
): { id: string; text: string; lineCount: number; ranges: ChapterSourceSnapshot['ranges'] } {
  const chapter = readChapter(paths, gameId, chapterId);
  const resolvedId = sourceId ?? chapter.sourceId;
  if (!resolvedId) throw new Error('该章节尚未生成原文快照');
  const txtPath = path.join(paths.chapterDir(gameId, chapterId), `source-${assertSafeId(resolvedId, '原文 ID')}.txt`);
  if (!fs.existsSync(txtPath)) throw new Error('原文快照文件不存在');
  const text = fs.readFileSync(txtPath, 'utf-8').replace(/\r\n/g, '\n').replace(/\n$/, '');
  const actualHash = crypto.createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16);
  if (actualHash !== resolvedId) {
    throw new Error('原文快照校验失败：内容与 sourceId 不一致');
  }
  const rangesPath = path.join(paths.chapterDir(gameId, chapterId), `source-${resolvedId}.jsonl`);
  const ranges: ChapterSourceSnapshot['ranges'] = fs.existsSync(rangesPath)
    ? fs
        .readFileSync(rangesPath, 'utf-8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  return {
    id: resolvedId,
    text,
    lineCount: text ? text.split('\n').length : 0,
    ranges,
  };
}

// ── Turn Checkpoints (`chapters/<chapterId>/turns.jsonl`) ───────────────────

export function appendTurnCheckpoint(
  paths: WorkspacePaths,
  gameId: string,
  checkpoint: TurnCheckpoint,
): void {
  const dir = paths.chapterDir(gameId, checkpoint.chapterId);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'turns.jsonl'), `${JSON.stringify(checkpoint)}\n`, 'utf-8');
}

export function listTurnCheckpoints(
  paths: WorkspacePaths,
  gameId: string,
  chapterId?: string,
): TurnCheckpoint[] {
  const chapters = chapterId
    ? [chapterId]
    : listChapters(paths, gameId).map((c) => c.id);
  const result: TurnCheckpoint[] = [];
  for (const cid of chapters) {
    const file = path.join(paths.chapterDir(gameId, cid), 'turns.jsonl');
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      result.push(JSON.parse(line) as TurnCheckpoint);
    }
  }
  return result;
}
