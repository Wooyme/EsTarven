import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
export interface Subject {
  id: string;
  name: string;
  kind: string;
  knownFacts: string;
}
export interface EventTransfer {
  fromSubjectId: string;
  toCharacterId: string;
}
export interface EventLog {
  id: string;
  chapterId: string;
  text: string;
  ownerIds: string[];
  participantIds?: string[];
  sourceRanges: { startLine: number; endLine: number }[];
}
export interface Source {
  id: string;
  text: string;
  lineCount: number;
  messages: { role: string; startLine: number; endLine: number }[];
}
export class StoryStore {
  constructor(readonly root: string) {}
  file(game: string) {
    if (!game || path.basename(game) !== game || game === "..")
      throw Error("无效故事");
    return path.join(this.root, "games", game, "chapters.json");
  }
  read(game: string): any {
    const f = this.file(game);
    const data = fs.existsSync(f)
      ? JSON.parse(fs.readFileSync(f, "utf8"))
      : { version: 2, chapters: [], subjects: [] };
    data.subjects = (data.subjects || []).map(
      ({ id, name, kind, knownFacts }: Subject) => ({
        id,
        name,
        kind,
        knownFacts,
      }),
    );
    return data;
  }
  transaction(game: string, fn: (data: any) => void) {
    const d = this.read(game);
    d.subjects ??= [];
    fn(d);
    d.revision = (d.revision || 0) + 1;
    const f = this.file(game);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const t = f + "." + crypto.randomUUID();
    fs.writeFileSync(t, JSON.stringify(d, null, 2));
    fs.renameSync(t, f);
  }
  subjects(game: string): Subject[] {
    return this.read(game).subjects || [];
  }
  requireSubject(subjects: Subject[], id: string): Subject {
    const subject = subjects.find((s) => s.id === id);
    if (!subject) throw Error("主体不存在");
    return subject;
  }

  /** One-time reference rewrite. No aliases or identity mappings are stored. */
  transferEvents(
    data: any,
    transfers: EventTransfer[],
    characterIds: string[],
    currentChapterId?: string,
  ) {
    if (!Array.isArray(transfers)) throw Error("事件转移必须为数组");
    const replacements = new Map<string, string>();
    for (const t of transfers) {
      if (
        t.fromSubjectId === "protagonist" ||
        characterIds.includes(t.fromSubjectId)
      )
        throw Error("只能转移简单主体的事件");
      if (
        t.fromSubjectId === t.toCharacterId ||
        replacements.has(t.fromSubjectId) ||
        !characterIds.includes(t.toCharacterId)
      )
        throw Error("无效事件转移目标");
      this.requireSubject(data.subjects, t.fromSubjectId);
      this.requireSubject(data.subjects, t.toCharacterId);
      replacements.set(t.fromSubjectId, t.toCharacterId);
    }
    for (const chapter of data.chapters) {
      let changed = false;
      for (const event of chapter.events || []) {
        for (const field of ["ownerIds", "participantIds"]) {
          const ids = event[field];
          if (!ids) continue;
          if (ids.some((id: string) => replacements.has(id))) {
            event[field] = [
              ...new Set(ids.map((id: string) => replacements.get(id) || id)),
            ];
            changed = true;
          }
        }
      }
      if (changed && chapter.id !== currentChapterId) chapter.revision++;
    }
    for (const scene of data.scenes?.scenes || []) {
      const target = replacements.get(scene.ownerId);
      if (target) {
        scene.ownerId = target;
        scene.owner = this.requireSubject(data.subjects, target).name;
      }
    }
    data.subjects = data.subjects.filter(
      (s: Subject) => !replacements.has(s.id),
    );
  }
  applySubjects(subjects: Subject[], updates: Subject[]) {
    for (const x of updates) {
      if (
        !x.id ||
        !x.name?.trim() ||
        !x.kind?.trim() ||
        typeof x.knownFacts !== "string" ||
        Object.keys(x).some(
          (k) => !["id", "name", "kind", "knownFacts"].includes(k),
        )
      )
        throw Error("主体资料不完整");
      const old = subjects.find((s: any) => s.id === x.id);
      if (old) Object.assign(old, x);
      else subjects.push({ ...x });
    }
  }
  upsert(game: string, s: Subject) {
    this.transaction(game, (d) => this.applySubjects(d.subjects, [s]));
  }
  source(game: string, chapter: string, id: string): Source {
    for (const v of [chapter, id])
      if (!v || path.basename(v) !== v || v === "..") throw Error("无效原文");
    const dir = path.join(path.dirname(this.file(game)), "chapters", chapter);
    const meta = JSON.parse(
      fs.readFileSync(path.join(dir, id + ".json"), "utf8"),
    );
    const text = fs.readFileSync(path.join(dir, id + ".txt"), "utf8");
    if (crypto.createHash("sha256").update(text).digest("hex") !== id)
      throw Error("原文已变化");
    return { ...meta, text, id };
  }
  snapshot(
    game: string,
    chapter: string,
    messages: { role: string; text: string }[],
  ): Source {
    if (path.basename(chapter) !== chapter || chapter === "..")
      throw Error("无效章节");
    let text = "";
    const map: Source["messages"] = [];
    for (const m of messages) {
      if (!m.text) continue;
      if (text) text += "\n\n";
      const startLine = text.split("\n").length;
      const body = m.text.replace(/\r\n?/g, "\n");
      text += body;
      map.push({
        role: m.role,
        startLine,
        endLine: startLine + body.split("\n").length - 1,
      });
    }
    const id = crypto.createHash("sha256").update(text).digest("hex");
    const result = {
      id,
      text,
      lineCount: text ? text.split("\n").length : 0,
      messages: map,
    };
    const dir = path.join(path.dirname(this.file(game)), "chapters", chapter);
    fs.mkdirSync(dir, { recursive: true });
    for (const [ext, value] of [
      ["txt", text],
      ["json", JSON.stringify({ lineCount: result.lineCount, messages: map })],
    ]) {
      const f = path.join(dir, id + "." + ext);
      if (!fs.existsSync(f)) fs.writeFileSync(f, value, { flag: "wx" });
    }
    return result;
  }
  validateEvents(
    events: EventLog[],
    subjects: Subject[],
    chapter: string,
    source: Source,
  ) {
    if (!Array.isArray(events)) throw Error("事件必须为数组");
    const ids = new Set();
    for (const e of events) {
      if (
        !e.id ||
        ids.has(e.id) ||
        e.chapterId !== chapter ||
        !e.text?.trim() ||
        !Array.isArray(e.ownerIds) ||
        !e.ownerIds.length ||
        !Array.isArray(e.sourceRanges) ||
        !e.sourceRanges.length
      )
        throw Error("无效事件");
      ids.add(e.id);
      for (const id of [...e.ownerIds, ...(e.participantIds || [])])
        this.requireSubject(subjects, id);
      for (const r of e.sourceRanges)
        if (
          !Number.isInteger(r.startLine) ||
          !Number.isInteger(r.endLine) ||
          r.startLine < 1 ||
          r.endLine < r.startLine ||
          r.endLine > source.lineCount
        )
          throw Error("原文行号越界");
    }
  }
  events(game: string, owner?: string, chapter?: string) {
    return this.read(game)
      .chapters.filter(
        (c: any) => c.status === "archived" && (!chapter || c.id === chapter),
      )
      .flatMap((c: any) => c.events || [])
      .filter((e: EventLog) => !owner || e.ownerIds.includes(owner));
  }
  publish(
    game: string,
    chapter: string,
    revision: number,
    draft: any,
    characterIds: string[] = [],
  ) {
    const source = this.source(game, chapter, draft.sourceId);
    this.transaction(game, (d) => {
      const c = d.chapters.find((c: any) => c.id === chapter);
      if (
        draft.storyRevision !== undefined &&
        draft.storyRevision !== (d.revision || 0)
      )
        throw Error("主体或章节已变化，请重新整理");
      if (!c || c.revision !== revision) throw Error("章节已变化");
      if (c.sourceId !== source.id) throw Error("原文版本已变化");
      if (
        c.kind === "episode" &&
        ((draft.subjects || []).length ||
          (draft.changes || []).length ||
          (draft.eventTransfers || []).length)
      )
        throw Error("单元剧不能修改主体或设定");
      if ((draft.subjects || []).some((s: any) => s.id === "protagonist"))
        throw Error("玩家资料请直接编辑");
      this.applySubjects(d.subjects, draft.subjects || []);
      c.events = structuredClone(draft.events);
      this.transferEvents(d, draft.eventTransfers || [], characterIds, chapter);
      this.validateEvents(c.events, d.subjects, chapter, source);
      if (c.kind === "episode") {
        const allowed = new Set([
          "protagonist",
          ...d.subjects
            .filter((s: any) => c.characterIds.includes(s.id))
            .map((s: any) => s.id),
          d.scenes?.scenes?.find((s: any) => s.id === c.locationId)?.ownerId,
        ]);
        if (
          c.events.some((e: any) =>
            [...e.ownerIds, ...(e.participantIds || [])].some(
              (id) => !allowed.has(id),
            ),
          )
        )
          throw Error("事件主体不在单元剧范围");
      }
      Object.assign(c, {
        events: c.events,
        continuation: draft.continuation || "",
        changes: draft.changes || [],
        status: "archived",
        revision: c.revision + 1,
      });
    });
  }
  edit(
    game: string,
    chapter: string,
    revision: number,
    events: EventLog[],
    continuation: string,
  ) {
    const c = this.read(game).chapters.find((c: any) => c.id === chapter);
    if (c?.status !== "archived") throw Error("章节未归档");
    this.publish(game, chapter, revision, {
      sourceId: c.sourceId,
      events,
      continuation,
      changes: c.changes,
    });
  }
}
