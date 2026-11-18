import fs from 'node:fs';
import path from 'node:path';
import {
  SUBJECT_KINDS,
  type ArchiveEventTransfer,
  type ArchiveSettingChange,
  type ChapterRecord,
  type EventLogRecord,
  type SubjectKind,
  type SubjectRecord,
} from '../../ui/remote.ts';
import { listChapters, readChapter, readChapterSource, saveChapterRecord } from './chapters.ts';
import {
  asStringArray,
  assertConciseEventLogText,
  formatEventsSection,
  parseEventsSection,
  parseMarkdownDocument,
  sectionOf,
  serializeMarkdownDocument,
  writeFileAtomic,
} from './markdown.ts';
import { assertSafeId, type WorkspacePaths } from './paths.ts';
import type { ArchiveDraftState } from './types.ts';
import {
  hasCharacter,
  hasSubject,
  listSubjects,
  transferSubjectReferences,
  upsertSubject,
  upsertWorldSetting,
  writeWorldMd,
} from './world.ts';

export function writeArchiveDraft(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  draft: ArchiveDraftState,
): string {
  const dir = paths.chapterDraftDir(gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ARCHIVE_DRAFT.md');
  const customTitle = draft.title?.trim();
  writeFileAtomic(
    file,
    serializeMarkdownDocument({
      frontmatter: {
        sourceId: draft.sourceId,
        ...(customTitle ? { chapterTitle: customTitle } : {}),
        subjects: draft.subjects,
        eventTransfers: draft.eventTransfers,
        ...(draft.nextCharacterIds !== undefined ? { nextCharacterIds: draft.nextCharacterIds } : {}),
      },
      title: customTitle || '章节归档草稿',
      sections: [
        ['事件记录', formatEventsSection(draft.events)],
        ['接续状态', draft.continuation.trim()],
      ],
    }),
  );
  const changesDir = path.join(dir, 'changes');
  fs.rmSync(changesDir, { recursive: true, force: true });
  if (draft.changes.length > 0) {
    fs.mkdirSync(changesDir, { recursive: true });
    draft.changes.forEach((change, idx) => {
      const sections: [string, string][] =
        change.type === 'location'
          ? [
              ['空间结构', change.structure?.trim() ?? ''],
              ['氛围与细节', change.atmosphere?.trim() ?? ''],
            ]
          : [['设定内容', change.content?.trim() ?? '']];
      writeFileAtomic(
        path.join(changesDir, `${String(idx + 1).padStart(2, '0')}-${change.type}-${change.id}.md`),
        serializeMarkdownDocument({
          frontmatter: {
            type: change.type,
            id: change.id,
            ...(change.title ? { title: change.title } : {}),
            ...(change.ownerIds ? { ownerIds: change.ownerIds } : {}),
          },
          title: change.title || change.id,
          sections,
        }),
      );
    });
  }
  return file;
}

function readDraftSettingChanges(
  paths: WorkspacePaths,
  gameId: string,
  draftDir: string,
): ArchiveSettingChange[] {
  const changes: ArchiveSettingChange[] = [];
  const changesDir = path.join(draftDir, 'changes');
  if (!fs.existsSync(changesDir)) return changes;
  for (const entry of fs.readdirSync(changesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const cDoc = parseMarkdownDocument(fs.readFileSync(path.join(changesDir, entry.name), 'utf-8'));
    const type = String(cDoc.frontmatter.type ?? '').trim() as ArchiveSettingChange['type'];
    const id = String(cDoc.frontmatter.id ?? '').trim();
    if (!['world', 'character', 'location', 'world_setting'].includes(type) || !id) {
      throw new Error(`设定变更文件 ${entry.name} 缺少合法的 type 或 id`);
    }
    if (type === 'location') {
      const structure = sectionOf(cDoc, ['空间结构']).trim();
      const atmosphere = sectionOf(cDoc, ['氛围与细节', '氛围与风物']).trim();
      if (!structure || !atmosphere) {
        throw new Error(`场景设定变更 ${id} 必须同时包含「## 空间结构」与「## 氛围与细节」`);
      }
      if (!fs.existsSync(path.join(paths.scenesDir(gameId), `${id}.md`))) {
        throw new Error(`待更新的场景不存在：${id}`);
      }
      changes.push({ type, id, structure, atmosphere });
    } else {
      const content = (sectionOf(cDoc, ['设定内容', '设定说明']) || cDoc.body).trim();
      if (!content) throw new Error(`设定变更 ${id} 内容不能为空`);
      if (type === 'world' && id !== 'world') throw new Error('世界总览变更的 id 必须为 world');
      if (type === 'character' && !hasCharacter(paths, gameId, id)) {
        throw new Error(`待更新的人物不存在：${id}`);
      }
      const title = typeof cDoc.frontmatter.title === 'string' ? cDoc.frontmatter.title.trim() : cDoc.title || id;
      const ownerIds = asStringArray(cDoc.frontmatter.ownerIds);
      changes.push({ type, id, title, ...(ownerIds.length > 0 ? { ownerIds } : {}), content });
    }
  }
  return changes;
}

/**
 * Read an in-progress `ARCHIVE_DRAFT.md` (allowing empty `events` or `continuation` while tools assemble it).
 * Returns `null` when `ARCHIVE_DRAFT.md` does not exist yet or belongs to an older `sourceId`.
 */
export function readArchiveDraftState(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ArchiveDraftState | null {
  const chapter = readChapter(paths, gameId, chapterId);
  const draftDir = paths.chapterDraftDir(gameId, chapterId);
  const file = path.join(draftDir, 'ARCHIVE_DRAFT.md');
  if (!fs.existsSync(file)) return null;
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  const sourceId = typeof doc.frontmatter.sourceId === 'string' ? doc.frontmatter.sourceId.trim() : '';
  if (!sourceId || sourceId !== chapter.sourceId) return null;

  const fmTitle = typeof doc.frontmatter.chapterTitle === 'string' ? doc.frontmatter.chapterTitle.trim() : '';
  const h1Title = doc.title && doc.title !== '章节归档草稿' ? doc.title.trim() : '';
  const title = fmTitle || h1Title || undefined;

  const rawSubjects = Array.isArray(doc.frontmatter.subjects) ? doc.frontmatter.subjects : [];
  const subjects: SubjectRecord[] = [];
  for (const item of rawSubjects) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? '').trim();
    const name = String(rec.name ?? '').trim();
    const kind = String(rec.kind ?? 'individual').trim() as SubjectKind;
    const knownFacts = String(rec.knownFacts ?? '').trim();
    const heldItemsAndInfo = typeof rec.heldItemsAndInfo === 'string' ? rec.heldItemsAndInfo.trim() : '';
    if (!id || !name || !(SUBJECT_KINDS as readonly string[]).includes(kind) || !knownFacts) continue;
    subjects.push({ id, name, kind, knownFacts, ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}) });
  }

  const rawTransfers = Array.isArray(doc.frontmatter.eventTransfers) ? doc.frontmatter.eventTransfers : [];
  const eventTransfers: ArchiveEventTransfer[] = [];
  for (const item of rawTransfers) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const fromSubjectId = String(rec.fromSubjectId ?? '').trim();
    const toCharacterId = String(rec.toCharacterId ?? '').trim();
    if (fromSubjectId && toCharacterId && fromSubjectId !== toCharacterId) {
      eventTransfers.push({ fromSubjectId, toCharacterId });
    }
  }

  const hasNextCharacterIds = Array.isArray(doc.frontmatter.nextCharacterIds);
  const nextCharacterIds = asStringArray(doc.frontmatter.nextCharacterIds);
  const events = parseEventsSection(sectionOf(doc, ['事件记录']), chapterId);
  const continuation = sectionOf(doc, ['接续状态']).trim();
  let changes: ArchiveSettingChange[] = [];
  try {
    changes = readDraftSettingChanges(paths, gameId, draftDir);
  } catch {
    changes = [];
  }

  return {
    sourceId,
    ...(title ? { title } : {}),
    continuation,
    events,
    subjects,
    eventTransfers,
    changes,
    ...(hasNextCharacterIds || nextCharacterIds.length > 0 ? { nextCharacterIds } : {}),
  };
}

export function parseArchiveDraft(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  options?: { enforceConciseLength?: boolean },
): ArchiveDraftState {
  const chapter = readChapter(paths, gameId, chapterId);
  const draftDir = paths.chapterDraftDir(gameId, chapterId);
  const file = path.join(draftDir, 'ARCHIVE_DRAFT.md');
  if (!fs.existsSync(file)) {
    throw new Error(
      '尚未生成章节归档草稿 ARCHIVE_DRAFT.md，请先调用 record_archive_event 登记事件并调用 update_archive_overview 填写接续状态',
    );
  }
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  const sourceId = typeof doc.frontmatter.sourceId === 'string' ? doc.frontmatter.sourceId.trim() : '';
  if (!sourceId || sourceId !== chapter.sourceId) {
    throw new Error(`ARCHIVE_DRAFT.md 的 sourceId (${sourceId || '空'}) 与当前章节原文 (${chapter.sourceId}) 不匹配`);
  }
  const source = readChapterSource(paths, gameId, chapterId, sourceId);

  const fmTitle = typeof doc.frontmatter.chapterTitle === 'string' ? doc.frontmatter.chapterTitle.trim() : '';
  const h1Title = doc.title && doc.title !== '章节归档草稿' ? doc.title.trim() : '';
  const title = fmTitle || h1Title || undefined;

  const rawSubjects = Array.isArray(doc.frontmatter.subjects) ? doc.frontmatter.subjects : [];
  const subjects: SubjectRecord[] = rawSubjects.map((item) => {
    const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const id = assertSafeId(String(rec.id ?? ''), '主体 ID');
    if (id === 'protagonist') throw new Error('章节整理不能修改玩家自身角色资料 (protagonist)');
    const name = String(rec.name ?? '').trim();
    const kind = String(rec.kind ?? 'individual').trim() as SubjectKind;
    const knownFacts = String(rec.knownFacts ?? '').trim();
    const heldItemsAndInfo = typeof rec.heldItemsAndInfo === 'string' ? rec.heldItemsAndInfo.trim() : '';
    if (!name || !knownFacts) {
      throw new Error(`主体变更项 ${id} 缺少有效的 name 或 knownFacts`);
    }
    if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`主体变更项 ${id} 的 kind (${kind}) 无效，允许值为：${SUBJECT_KINDS.join(' / ')}`);
    }
    return { id, name, kind, knownFacts, ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}) };
  });

  const rawTransfers = Array.isArray(doc.frontmatter.eventTransfers) ? doc.frontmatter.eventTransfers : [];
  const seenFrom = new Set<string>();
  const eventTransfers: ArchiveEventTransfer[] = rawTransfers.map((item) => {
    const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const fromSubjectId = String(rec.fromSubjectId ?? '').trim();
    const toCharacterId = String(rec.toCharacterId ?? '').trim();
    if (!fromSubjectId || !toCharacterId || fromSubjectId === toCharacterId) {
      throw new Error('eventTransfers 必须包含不同的 fromSubjectId 与 toCharacterId');
    }
    if (seenFrom.has(fromSubjectId)) {
      throw new Error(`重复的事件转移来源：${fromSubjectId}`);
    }
    seenFrom.add(fromSubjectId);
    if (
      !hasSubject(paths, gameId, fromSubjectId) ||
      hasCharacter(paths, gameId, fromSubjectId) ||
      fromSubjectId === 'protagonist'
    ) {
      throw new Error(`事件转移来源必须是已有简单主体：${fromSubjectId}`);
    }
    if (!hasCharacter(paths, gameId, toCharacterId)) {
      throw new Error(`事件转移目标必须是已有完整人物：${toCharacterId}`);
    }
    return { fromSubjectId, toCharacterId };
  });

  const changes = readDraftSettingChanges(paths, gameId, draftDir);
  const hasNextCharacterIds = Array.isArray(doc.frontmatter.nextCharacterIds);
  const nextCharacterIds = [...new Set(asStringArray(doc.frontmatter.nextCharacterIds))];

  if (
    chapter.kind === 'episode' &&
    (subjects.length > 0 || eventTransfers.length > 0 || changes.length > 0 || nextCharacterIds.length > 0)
  ) {
    throw new Error('单元剧不能新增或修改主体、转移事迹、发布设定变更或设置下一章人物建议');
  }

  for (const cid of nextCharacterIds) {
    if (cid === 'protagonist' || !hasCharacter(paths, gameId, cid)) {
      throw new Error(
        `下一章建议人物必须是已建档的完整人物（主体不算人物，且不含主角 protagonist）：${cid}`,
      );
    }
  }

  // Build effective subject ID set after proposed additions & transfers
  const effectiveSubjectIds = new Set(listSubjects(paths, gameId).map((s) => s.id));
  for (const s of subjects) effectiveSubjectIds.add(s.id);
  for (const t of eventTransfers) effectiveSubjectIds.delete(t.fromSubjectId);

  const events = parseEventsSection(sectionOf(doc, ['事件记录']), chapterId).map((evt) => {
    const mappedOwners = [
      ...new Set(
        evt.ownerIds.map((id) => eventTransfers.find((t) => t.fromSubjectId === id)?.toCharacterId ?? id),
      ),
    ];
    const mappedParticipants = evt.participantIds
      ? [
          ...new Set(
            evt.participantIds
              .map((id) => eventTransfers.find((t) => t.fromSubjectId === id)?.toCharacterId ?? id)
              .filter((id) => !mappedOwners.includes(id)),
          ),
        ]
      : undefined;
    return {
      ...evt,
      ownerIds: mappedOwners,
      ...(mappedParticipants && mappedParticipants.length > 0 ? { participantIds: mappedParticipants } : {}),
    };
  });

  validateEventsAgainstSource(events, effectiveSubjectIds, source.lineCount, {
    enforceConciseLength: options?.enforceConciseLength,
    sourceText: source.text,
  });
  const continuation = sectionOf(doc, ['接续状态']).trim();
  if (!continuation) {
    throw new Error('章节归档草稿缺少「接续状态」，请调用 update_archive_overview 填写本章收尾时的即时处境');
  }

  return {
    sourceId,
    ...(title ? { title } : {}),
    continuation,
    events,
    subjects,
    eventTransfers,
    changes,
    ...(hasNextCharacterIds || nextCharacterIds.length > 0 ? { nextCharacterIds } : {}),
  };
}

export function validateEventsAgainstSource(
  events: readonly EventLogRecord[],
  validSubjectIds: ReadonlySet<string>,
  lineCount: number,
  options?: { enforceConciseLength?: boolean; sourceText?: string },
): void {
  if (events.length === 0) {
    throw new Error('章节事件记录不能为空');
  }
  const seenIds = new Set<string>();
  for (const evt of events) {
    if (!evt.id.trim() || seenIds.has(evt.id)) {
      throw new Error(`事件 ID 无效或重复：${evt.id}`);
    }
    seenIds.add(evt.id);
    if (!evt.text.trim()) {
      throw new Error(`事件 ${evt.id} 正文不能为空`);
    }
    if (evt.ownerIds.length === 0) {
      throw new Error(`事件 ${evt.id} 必须指定至少一个归属主体 (owners)`);
    }
    for (const ownerId of evt.ownerIds) {
      if (!validSubjectIds.has(ownerId)) {
        throw new Error(`事件 ${evt.id} 引用了不存在的归属主体：${ownerId}`);
      }
    }
    for (const pid of evt.participantIds ?? []) {
      if (!validSubjectIds.has(pid)) {
        throw new Error(`事件 ${evt.id} 引用了不存在的参与主体：${pid}`);
      }
    }
    if (evt.sourceRanges.length === 0) {
      throw new Error(`事件 ${evt.id} 必须标注原文行号范围 (lines)`);
    }
    for (const range of evt.sourceRanges) {
      if (
        !Number.isInteger(range.startLine) ||
        !Number.isInteger(range.endLine) ||
        range.startLine < 1 ||
        range.endLine < range.startLine ||
        range.endLine > lineCount
      ) {
        throw new Error(
          `事件 ${evt.id} 的原文行号范围 ${range.startLine}:${range.endLine} 超出有效范围 (1..${lineCount})`,
        );
      }
    }
    if (options?.enforceConciseLength && options.sourceText !== undefined) {
      assertConciseEventLogText(evt.id, evt.text, options.sourceText, evt.sourceRanges);
    }
  }
}

export function publishChapterArchive(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  expectedRevision?: number,
): ChapterRecord {
  const chapter = readChapter(paths, gameId, chapterId);
  if (chapter.status === 'archived') return chapter;
  if (expectedRevision !== undefined && chapter.revision !== expectedRevision) {
    throw new Error('章节状态已变化，请刷新后确认');
  }
  const draft = parseArchiveDraft(paths, gameId, chapterId);

  // 1. Upsert simple/updated subjects
  for (const subj of draft.subjects) {
    upsertSubject(paths, gameId, subj);
  }

  // 2. Apply event transfers across existing chapters & entities
  for (const transfer of draft.eventTransfers) {
    transferSubjectReferences(paths, gameId, transfer.fromSubjectId, transfer.toCharacterId);
  }

  // 3. Apply setting changes directly to Markdown files
  for (const change of draft.changes) {
    if (change.type === 'world') {
      writeWorldMd(paths, gameId, change.content!);
    } else if (change.type === 'character') {
      const filePath = path.join(paths.charactersDir(gameId), `${change.id}.md`);
      const existingDoc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
      const nextDoc = parseMarkdownDocument(change.content!);
      writeFileAtomic(
        filePath,
        serializeMarkdownDocument({
          frontmatter: existingDoc.frontmatter,
          title: nextDoc.title || existingDoc.title,
          preamble: nextDoc.preamble,
          sections: [...nextDoc.sections.entries()],
        }),
      );
    } else if (change.type === 'location') {
      const filePath = path.join(paths.scenesDir(gameId), `${change.id}.md`);
      const existingDoc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
      writeFileAtomic(
        filePath,
        serializeMarkdownDocument({
          frontmatter: existingDoc.frontmatter,
          title: existingDoc.title,
          sections: [
            ['空间结构', change.structure!],
            ['氛围与细节', change.atmosphere!],
          ],
        }),
      );
    } else if (change.type === 'world_setting') {
      const existingFile = path.join(paths.settingsDir(gameId), `${change.id}.md`);
      const existingOwners = fs.existsSync(existingFile)
        ? asStringArray(parseMarkdownDocument(fs.readFileSync(existingFile, 'utf-8')).frontmatter.ownerIds)
        : [];
      upsertWorldSetting(paths, gameId, {
        id: change.id,
        title: change.title || change.id,
        ownerIds: change.ownerIds && change.ownerIds.length > 0 ? change.ownerIds : existingOwners,
        content: change.content!,
      });
    }
  }

  // 4. Commit archived CHAPTER.md (reload latest revision in case transfers bumped it)
  const latest = readChapter(paths, gameId, chapterId);
  const archived = saveChapterRecord(paths, gameId, {
    ...latest,
    ...(draft.title?.trim() ? { title: draft.title.trim() } : {}),
    status: 'archived',
    revision: latest.revision + 1,
    summarySessionId: undefined,
    continuation: draft.continuation,
    events: draft.events,
    ...(chapter.kind === 'mainline' ? { nextCharacterIds: draft.nextCharacterIds ?? [] } : {}),
  });
  fs.rmSync(paths.chapterDraftDir(gameId, chapterId), { recursive: true, force: true });
  return archived;
}

export function editArchivedChapter(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  input: { revision: number; events: EventLogRecord[]; continuation: string },
): ChapterRecord {
  const chapter = readChapter(paths, gameId, chapterId);
  if (chapter.status !== 'archived') throw new Error('只能编辑已归档章节的事件');
  if (chapter.revision !== input.revision) {
    throw new Error('章节记录已更新，请刷新后重试');
  }
  const source = readChapterSource(paths, gameId, chapterId);
  const validSubjectIds = new Set(listSubjects(paths, gameId).map((s) => s.id));
  const normalizedEvents = input.events.map((evt, idx) => ({
    id: evt.id?.trim() || `evt-${idx + 1}`,
    chapterId,
    text: evt.text.trim(),
    ownerIds: [...new Set(evt.ownerIds.map((id) => id.trim()).filter(Boolean))],
    ...(evt.participantIds && evt.participantIds.length > 0
      ? { participantIds: [...new Set(evt.participantIds.map((id) => id.trim()).filter(Boolean))] }
      : {}),
    sourceRanges: evt.sourceRanges,
  }));
  validateEventsAgainstSource(normalizedEvents, validSubjectIds, source.lineCount);
  return saveChapterRecord(paths, gameId, {
    ...chapter,
    revision: chapter.revision + 1,
    continuation: input.continuation.trim(),
    events: normalizedEvents,
  });
}

export function listArchivedEvents(
  paths: WorkspacePaths,
  gameId: string,
  filter: { subjectId?: string; chapterId?: string } = {},
): EventLogRecord[] {
  const chapters = listChapters(paths, gameId).filter(
    (c) => c.status === 'archived' && (!filter.chapterId || c.id === filter.chapterId),
  );
  const all = chapters.flatMap((c) => c.events);
  if (!filter.subjectId) return all;
  return all.filter(
    (e) => e.ownerIds.includes(filter.subjectId!) || (e.participantIds ?? []).includes(filter.subjectId!),
  );
}
