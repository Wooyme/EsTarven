import fs from 'node:fs';
import type { EventLog } from './story-store.ts';
import path from 'node:path';
import crypto from 'node:crypto';
export type ChapterKind = 'mainline' | 'episode';
export interface Chapter {
  sourceId?: string; events?: EventLog[]; continuation?: string;
  id: string; kind: ChapterKind; number: number; title: string;
  status: 'playing' | 'review' | 'archived'; sessionId?: string; summarySessionId?: string;
  opening?: string; characterIds: string[]; locationId?: string;
  changes?: Array<{ id: string; type: 'world' | 'character' | 'location'; content: string; structure?: string; atmosphere?: string }>;
  feedback?: Record<string, any>;
  draft?: string; archive?: string; revision: number;
}
interface Ledger { version: 1; chapters: Chapter[] }
/** A single atomic publication point: readers never observe a partially published archive. */
export class ChapterStore {
  constructor(private root: string) {}
  private file(gameId: string) {
    if (!gameId || path.basename(gameId) !== gameId || gameId === '..') throw new Error('无效故事编号');
    return path.join(this.root, 'games', gameId, 'chapters.json');
  }
  exists(gameId: string) { return fs.existsSync(this.file(gameId)); }
  initialize(gameId: string) {
    if (!this.exists(gameId)) { this.save(gameId, []); return; }
    const raw = (JSON.parse(fs.readFileSync(this.file(gameId), 'utf8')) as Ledger).chapters;
    if (!raw.some(c => c.archive !== undefined)) return;
    for (const c of raw) if (c.status === 'archived' && c.archive !== undefined) {
      const file = this.archiveFile(gameId, c.id);
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = file + '.' + crypto.randomUUID();
        fs.writeFileSync(temp, c.archive); fs.renameSync(temp, file);
      }
    }
    this.save(gameId, raw);
  }
  list(gameId: string): Chapter[] {
    if (!this.exists(gameId)) throw new Error('此故事使用旧存档格式，请开启新篇');
    return (JSON.parse(fs.readFileSync(this.file(gameId), 'utf8')) as Ledger).chapters.map(c => {
      if (c.status === 'archived') {
        const file = this.archiveFile(gameId, c.id);
        if (fs.existsSync(file)) c.archive = fs.readFileSync(file, 'utf8');
      }
      return c;
    });
  }
  private save(gameId: string, chapters: Chapter[]) {
    const file = this.file(gameId), temp = file + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, JSON.stringify({ ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {}), revision:(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).revision||0:0)+1, version: 2, chapters: chapters.map(({ archive, ...index }) => index) }, null, 2));
    fs.renameSync(temp, file);
  }
  get(gameId: string, id: string) {
    const chapter = this.list(gameId).find(c => c.id === id);
    if (!chapter) throw new Error('章节不存在');
    return chapter;
  }
  update(gameId: string, id: string, change: (c: Chapter) => void) {
    const chapters = this.list(gameId), chapter = chapters.find(c => c.id === id);
    if (!chapter) throw new Error('章节不存在');
    change(chapter); chapter.revision++; this.save(gameId, chapters); return chapter;
  }
  create(gameId: string, input: { kind: ChapterKind; title?: string; opening?: string; characterIds?: string[]; locationId?: string }, cards: { id: string; type: string }[]) {
    if (!['mainline', 'episode'].includes(input.kind)) throw new Error('请选择章节类型');
    const chapters = this.list(gameId);
    if (chapters.some(c => c.kind === input.kind && c.status !== 'archived')) throw new Error('请先存档同类型的上一章');
    const characterIds = [...new Set(input.characterIds || [])];
    if (input.kind === 'episode') {
      if (!input.locationId || !cards.some(c => c.id === input.locationId && c.type === 'location')) throw new Error('请选择一个已有地点');
      if (!characterIds.length || characterIds.some(id => !cards.some(c => c.id === id && c.type === 'character'))) throw new Error('请选择已有参与人物');
    }
    const number = chapters.filter(c => c.kind === input.kind).length + 1;
    const chapter: Chapter = { id: crypto.randomUUID(), kind: input.kind, number,
      title: input.title?.trim() || `${input.kind === 'episode' ? '单元剧' : '主线'} ${number}`,
      opening: input.opening || '', characterIds, locationId: input.locationId, status: 'playing', revision: 0 };
    chapters.push(chapter); this.save(gameId, chapters); return chapter;
  }
  bind(gameId: string, id: string, sessionId: string) {
    return this.update(gameId, id, c => {
      if (c.sessionId && c.sessionId !== sessionId) throw new Error('章节已有会话');
      if (this.list(gameId).some(other => other.id !== id && other.sessionId === sessionId)) throw new Error('会话已绑定其他章节');
      c.sessionId = sessionId;
    });
  }
  publish(gameId: string, id: string, revision: number, text: string, changes: Chapter['changes'] = []) {
    const current = this.get(gameId, id);
    if (current.status === 'archived' && current.archive === text) return current;
    return this.update(gameId, id, c => {
      if (c.status === 'archived' || c.revision !== revision || !text.trim()) throw new Error('章节已变化，请刷新后确认');
      if (c.kind === 'episode' && changes.length) throw new Error('单元剧只发布总结');
      const dir = path.join(path.dirname(this.file(gameId)), 'chapters', id);
      fs.mkdirSync(dir, { recursive: true });
      const archive = path.join(dir, 'ARCHIVE.md');
      fs.writeFileSync(archive + '.tmp', text);
      fs.renameSync(archive + '.tmp', archive);
      c.changes = changes;
      c.archive = text; delete c.draft; c.status = 'archived';
    });
  }
  private archiveFile(gameId: string, id: string) {
    if (!id || path.basename(id) !== id || id === '..') throw new Error('无效章节编号');
    return path.join(path.dirname(this.file(gameId)), 'chapters', id, 'ARCHIVE.md');
  }
  editArchive(gameId: string, id: string, revision: number, expectedText: string, text: string) {
    const current = this.get(gameId, id);
    if (current.status !== 'archived' || current.revision !== revision || current.archive !== expectedText)
      throw new Error('总结已变化，请重新读取后保存');
    if (!text.trim()) throw new Error('总结不能为空');
    const file = this.archiveFile(gameId, id), temp = file + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, text); fs.renameSync(temp, file);
    return this.update(gameId, id, c => { c.archive = text; });
  }
  archives(gameId: string, offset = 0) {
    const all = this.list(gameId).filter(c => c.status === 'archived');
    const start = Math.max(0, Math.floor(offset));
    return { total: all.length, items: all.slice(start, start + 20).map(({ id, title, kind, revision }) => ({ id, title, kind, revision })), next: start + 20 < all.length ? start + 20 : null };
  }
}
