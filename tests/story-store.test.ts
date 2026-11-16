import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StoryStore, type Subject } from "../src/tarven/story-store.ts";
import { ChapterStore } from "../src/tarven/chapters.ts";
import { SceneStore } from "../src/tarven/scenes.ts";
import { chapterTranscript } from "../plugins/dsh-tarven-plugin/src/chapter-session.ts";
const subject = (id: string): Subject => ({
  id,
  name: id,
  kind: "unknown",
  knownFacts: "",
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tarven-events-"));
  fs.mkdirSync(path.join(root, "games/g"), { recursive: true });
  const chapters = new ChapterStore(root);
  chapters.initialize("g");
  const chapter = chapters.create("g", { kind: "mainline" }, []);
  const store = new StoryStore(root);
  const source = store.snapshot("g", chapter.id, [
    { role: "user", text: "出发\r\n寻找信件" },
    { role: "assistant", text: "你与同伴发现封蜡。" },
  ]);
  chapters.update("g", chapter.id, (c) => {
    c.sourceId = source.id;
  });
  const event = {
    id: "event",
    chapterId: chapter.id,
    text: "两人发现封蜡",
    ownerIds: ["a", "b"],
    sourceRanges: [{ startLine: 1, endLine: 4 }],
  };
  return {
    root,
    chapters,
    chapter,
    store,
    source,
    event,
    clean: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
test("snapshot preserves fixed lines, roles and content integrity", () => {
  const f = fixture();
  try {
    assert.equal(f.source.text, "出发\n寻找信件\n\n你与同伴发现封蜡。");
    assert.equal(f.source.lineCount, 4);
    assert.deepEqual(
      f.source.messages.map((m) => [m.startLine, m.endLine]),
      [
        [1, 2],
        [4, 4],
      ],
    );
    assert.deepEqual(f.store.source("g", f.chapter.id, f.source.id), f.source);
    fs.appendFileSync(
      path.join(f.root, "games/g/chapters", f.chapter.id, f.source.id + ".txt"),
      "changed",
    );
    assert.throws(() => f.store.source("g", f.chapter.id, f.source.id), /变化/);
  } finally {
    f.clean();
  }
});
test("publication is atomic and edits reject stale revisions", () => {
  const f = fixture();
  try {
    const revision = f.chapters.get("g", f.chapter.id).revision;
    const draft = {
      sourceId: f.source.id,
      events: [f.event],
      subjects: [subject("a"), subject("b")],
    };
    assert.throws(
      () =>
        f.store.publish("g", f.chapter.id, revision, {
          ...draft,
          events: [{ ...f.event, ownerIds: ["missing"] }],
        }),
      /主体不存在/,
    );
    assert.equal(f.store.subjects("g").length, 0);
    assert.equal(f.store.events("g").length, 0);
    f.store.publish("g", f.chapter.id, revision, draft);
    assert.equal(f.store.events("g", "a").length, 1);
    assert.equal(f.store.events("g", "b").length, 1);
    const c = f.chapters.get("g", f.chapter.id);
    f.store.edit(
      "g",
      c.id,
      c.revision,
      [{ ...f.event, text: "修改后的事迹" }],
      "继续寻找",
    );
    assert.throws(
      () => f.store.edit("g", c.id, c.revision, [f.event], ""),
      /变化/,
    );
    assert.equal(f.store.source("g", c.id, f.source.id).text, f.source.text);
  } finally {
    f.clean();
  }
});
test("bad ranges and stale source reject the entire draft", () => {
  const f = fixture();
  try {
    const revision = f.chapters.get("g", f.chapter.id).revision;
    assert.throws(
      () =>
        f.store.publish("g", f.chapter.id, revision, {
          sourceId: f.source.id,
          subjects: [subject("a"), subject("b")],
          events: [
            { ...f.event, sourceRanges: [{ startLine: 0, endLine: 4 }] },
          ],
        }),
      /越界/,
    );
    assert.equal(f.store.subjects("g").length, 0);
    f.store.upsert("g", subject("existing"));
    assert.throws(
      () =>
        f.store.publish("g", f.chapter.id, revision, {
          storyRevision: 0,
          sourceId: f.source.id,
          events: [],
        }),
      /变化/,
    );
  } finally {
    f.clean();
  }
});
test("scene rejection leaves no proposed owner; accepted scene and owner publish together", () => {
  const f = fixture();
  try {
    const scenes = new SceneStore(f.root);
    const scene = {
      id: "room",
      name: "房间",
      spaceType: "房间",
      parentSceneId: null,
      owner: "门口的男人",
      ownerId: "simple-subject",
      structure: "墙",
      atmosphere: "静",
    };
    assert.throws(
      () =>
        scenes.create(
          "g",
          scene,
          "chapter",
          9,
          undefined,
          subject("simple-subject"),
        ),
      /变化/,
    );
    assert.equal(f.store.subjects("g").length, 0);
    scenes.create(
      "g",
      scene,
      "chapter",
      0,
      undefined,
      subject("simple-subject"),
    );
    assert.equal(scenes.get("g", "room").ownerId, "simple-subject");
    assert.equal(f.store.subjects("g").length, 1);
  } finally {
    f.clean();
  }
});
test("transcript excludes injected context, tools, intermediate text and incomplete responses", () => {
  let seq = 0;
  const user = (kind: string, text: string) => ({
    seq: seq++,
    surfaceOp: "append",
    type: "user/message",
    data: { source: { kind }, content: [{ type: "text", text }] },
  });
  const assistant = (turn: number, text: string) => ({
    seq: seq++,
    surfaceOp: "append",
    type: "assistant/message",
    data: {
      turn,
      message: {
        content: [
          { type: "text", text },
          { type: "reasoning", text: "hidden" },
        ],
      },
    },
  });
  const log = [
    user("user", "玩家"),
    user("tarven-context", "注入"),
    assistant(1, "工具前"),
    { seq: seq++, type: "tool/result", data: {} },
    assistant(1, "正文"),
    {
      seq: seq++,
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    },
    assistant(2, "中断"),
  ];
  assert.deepEqual(chapterTranscript(log), [
    { role: "user", text: "玩家" },
    { role: "assistant", text: "正文" },
  ]);
  log.push({
    seq: seq++,
    type: "user/message",
    data: { source: { kind: "tarven-rewind", fromSeq: 0 } },
  } as any);
  assert.deepEqual(chapterTranscript(log), []);
});

test("a simple subject remains usable across chapters without a character profile", () => {
  const f = fixture();
  try {
    const person: Subject = {
      id: "vendor",
      name: "城镇门口一个胖胖的男人",
      kind: "individual",
      knownFacts: "在城镇门口卖水果",
    };
    const event = {
      ...f.event,
      text: "门口的男人帮同伴挑选了水果",
      ownerIds: ["vendor"],
    };
    f.store.publish(
      "g",
      f.chapter.id,
      f.chapters.get("g", f.chapter.id).revision,
      { sourceId: f.source.id, subjects: [person], events: [event] },
    );
    const next = f.chapters.create("g", { kind: "mainline" }, []);
    assert.ok(next.id);
    const restored = new StoryStore(f.root);
    assert.deepEqual(restored.subjects("g"), [person]);
    assert.equal(restored.events("g", "vendor")[0].text, event.text);
    assert.equal("characterId" in restored.subjects("g")[0], false);
    assert.equal("status" in restored.subjects("g")[0], false);
  } finally {
    f.clean();
  }
});

test("superseded identity state is ignored without deleting subjects or chapter data", () => {
  const f = fixture();
  try {
    const file = f.store.file("g");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.subjects = [
      {
        ...subject("vendor"),
        status: "unresolved",
        knownFacts: "在城镇门口卖水果",
      },
    ];
    fs.writeFileSync(file, JSON.stringify(data));
    const restored = f.store.subjects("g");
    assert.equal("status" in restored[0], false);
    assert.equal(restored[0].knownFacts, "在城镇门口卖水果");
    assert.equal(f.chapters.get("g", f.chapter.id).sourceId, f.source.id);
    f.store.upsert("g", { ...restored[0], knownFacts: "仍在城镇门口卖水果" });
    assert.equal(
      "status" in JSON.parse(fs.readFileSync(file, "utf8")).subjects[0],
      false,
    );
  } finally {
    f.clean();
  }
});

test("confirmed transfer rewrites all chapter and scene references and removes the simple subject", () => {
  const f = fixture();
  try {
    f.store.publish(
      "g",
      f.chapter.id,
      f.chapters.get("g", f.chapter.id).revision,
      {
        sourceId: f.source.id,
        subjects: [subject("a"), subject("b")],
        events: [{ ...f.event, participantIds: ["a", "b"] }],
      },
    );
    const previous = f.chapters.get("g", f.chapter.id);
    const scenes = new SceneStore(f.root);
    scenes.create("g", {
      id: "shop",
      name: "小店",
      spaceType: "店铺",
      parentSceneId: null,
      owner: "a",
      ownerId: "a",
      structure: "柜台",
      atmosphere: "明亮",
    });
    const next = f.chapters.create("g", { kind: "mainline" }, []);
    const source = f.store.snapshot("g", next.id, [
      { role: "assistant", text: "门口的男人正是店主。" },
    ]);
    f.chapters.update("g", next.id, (c) => {
      c.sourceId = source.id;
    });
    const event = {
      id: "next-event",
      chapterId: next.id,
      text: "店主说明了身份",
      ownerIds: ["a", "b"],
      participantIds: ["a"],
      sourceRanges: [{ startLine: 1, endLine: 1 }],
    };
    const draft = {
      sourceId: source.id,
      events: [event],
      eventTransfers: [{ fromSubjectId: "a", toCharacterId: "b" }],
    };
    const version = f.chapters.get("g", next.id).revision;
    const before = fs.readFileSync(f.store.file("g"), "utf8");
    assert.throws(
      () => f.store.publish("g", next.id, version, draft, []),
      /转移目标/,
    );
    assert.equal(fs.readFileSync(f.store.file("g"), "utf8"), before);
    f.store.publish("g", next.id, version, draft, ["b"]);
    assert.deepEqual(
      f.store.subjects("g").map((s) => s.id),
      ["b"],
    );
    assert.deepEqual(f.store.events("g", "a"), []);
    assert.equal(f.store.events("g", "b").length, 2);
    for (const e of f.store.events("g")) {
      assert.deepEqual(e.ownerIds, ["b"]);
      assert.deepEqual(e.participantIds, ["b"]);
    }
    const raw = JSON.parse(fs.readFileSync(f.store.file("g"), "utf8"));
    assert.deepEqual(raw.chapters[0].events[0].ownerIds, ["b"]);
    assert.equal(raw.chapters[0].events[0].text, f.event.text);
    assert.deepEqual(
      raw.chapters[0].events[0].sourceRanges,
      f.event.sourceRanges,
    );
    assert.equal(raw.chapters[1].eventTransfers, undefined);
    assert.deepEqual(Object.keys(raw.subjects[0]).sort(), [
      "id",
      "kind",
      "knownFacts",
      "name",
    ]);
    assert.equal(scenes.get("g", "shop").ownerId, "b");
    assert.throws(
      () =>
        f.store.edit("g", previous.id, previous.revision, previous.events!, ""),
      /变化/,
    );
    assert.equal(
      f.store.source("g", previous.id, f.source.id).text,
      f.source.text,
    );
    assert.throws(
      () => f.store.requireSubject(f.store.subjects("g"), "a"),
      /不存在/,
    );
  } finally {
    f.clean();
  }
});

test("transfer batches reject character sources, duplicate sources and invalid targets atomically", () => {
  const f = fixture();
  try {
    const data = {
      subjects: [subject("a"), subject("b"), subject("c")],
      chapters: [],
    };
    for (const transfers of [
      [{ fromSubjectId: "a", toCharacterId: "a" }],
      [{ fromSubjectId: "b", toCharacterId: "c" }],
      [
        { fromSubjectId: "a", toCharacterId: "b" },
        { fromSubjectId: "a", toCharacterId: "c" },
      ],
      [
        { fromSubjectId: "a", toCharacterId: "b" },
        { fromSubjectId: "missing", toCharacterId: "c" },
      ],
    ]) {
      const copy = structuredClone(data);
      assert.throws(() => f.store.transferEvents(copy, transfers, ["b", "c"]));
      assert.deepEqual(copy, data);
    }
  } finally {
    f.clean();
  }
});
