import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
async function createCodex(state: any) {
  let plugin: any;
  const slots = new Map<string, any>();
  const values: any[] = [];
  const effects: Array<() => void> = [];
  let cursor = 0;


  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({
      type,
      props,
      children,
    }),
    useState: (v: any) => {
      const i = cursor++;
      if (!(i in values))
        values[i] =
          v && typeof v === "object" && "activeModal" in v
            ? { ...v, state }
            : v;
      return [
        values[i],
        (next: any) =>
          (values[i] = typeof next === "function" ? next(values[i]) : next),
      ];
    },
    useEffect(fn: () => void, deps: any[]) {
      if (deps?.length === 1 && deps[0]?.state === state) effects.push(fn);
    },
    useRef: (v: any) => ({ current: v }),
  };
  vm.runInNewContext(
    fs.readFileSync("plugins/dsh-tarven-plugin/src/client.js", "utf8"),
    {
      window: {
        __ModuleLoader__: {
          load: (entry: any) =>
            (plugin = entry.factory((n: string) =>
              n === "react"
                ? react
                : n === "dsh-tarven-plugin/remote"
                  ? { default: {} }
                  : {},
            )),
        },
      },
      setInterval: () => 1,
      clearInterval() {},
    },
  );
  const ctx: any = {
    inject: async (_: any, fn: any) => fn(ctx),
    effect() {},
    remote: { $mount: async () => {} },
    uiSession: { registerPendingInteraction: () => () => () => {} },
    uiConversation: { events: { register() {} } },
    contextMenus: { register() {} },
    slots: {
      inject: (_: any, fn: any) => fn(),
      register: (s: any, c: any) => slots.set(s.id || s.key || s.name, c),
    },
  };
  await plugin.apply(ctx);
  const render = () => {
    cursor = 0;
    const tree = slots.get("tarven-codex")();
    effects.splice(0).forEach(fn => fn());
    return tree;
  };
  function find(n: any, p: any): any {
    if (!n || typeof n !== "object") return;
    if (p(n)) return n;
    for (const c of (n.children || []).flat(Infinity)) {
      const r = find(c, p);
      if (r) return r;
    }
  }
  const renderTimeline = () => {
    cursor = 0;
    const tree = slots.get("tarven-timeline")();
    values.length = 0;
    return tree;
  };
  return { render, find, renderTimeline };
}

const simpleSubjectState = {
    game: { gameId: "g", title: "测试", coCreation: { confirmed: true } },
    cards: [],
    subjects: [
      {
        id: "simple-subject",
        name: "城镇门口一个胖胖的男人",
        kind: "unknown",
        knownFacts: "在城镇门口卖水果，身材胖胖的",
      },
      {
        id: "friend",
        name: "同伴",
        kind: "individual",
        knownFacts: "",
      },
    ],
    eventLogs: [
      {
        id: "e",
        chapterId: "c",
        text: "两人一起挑选水果",
        ownerIds: ["simple-subject", "friend"],
        sourceRanges: [{ startLine: 3, endLine: 7 }],
      },
    ],
  };

test("codex shows shared events beneath a simple subject", async () => {
  const { render, find } = await createCodex(simpleSubjectState);
  const tree = render();
  assert.match(JSON.stringify(tree), /城镇门口一个胖胖的男人/);
  assert.match(JSON.stringify(tree), /在城镇门口卖水果，身材胖胖的/);
  assert.ok(find(tree, (n: any) => n.type === "details"));
  assert.match(JSON.stringify(tree), /两人一起挑选水果/);
  assert.match(JSON.stringify(tree), /3:7/);
});


test("codex separates the player and locations while preserving profiles and simple owners", async () => {
  const card = (id: string, name: string, type = "character") => ({
    id, name, type, content: name + "的完整档案", summary: "完整档案",
  });
  const subject = (id: string, name: string, kind: string) => ({
    id, name, kind, knownFacts: name + "的简要资料",
  });
  const state = {
    ...simpleSubjectState,
    cards: [
      card("old-character", "旧人物"),
      card("friend", "同伴"),
      card("town", "三钟镇", "location"),
    ],
    subjects: [
      ...simpleSubjectState.subjects,
      subject("protagonist", "乔伊", "individual"),
      // Reproduce the scene consultant's separate owner ID in existing data.
      subject("town-owner", "三钟镇", "location"),
      subject("town", "三钟镇", "unknown"),
      subject("world", "世界设定", "world_fact"),
      // Owning a location does not disqualify a person or collective.
      subject("residents", "镇民", "collective"),
    ],
  };
  const { render, find } = await createCodex(state);
  const text = JSON.stringify(render());
  assert.match(text, /登场人物 \(4\)/);
  for (const name of ["旧人物", "同伴", "城镇门口一个胖胖的男人", "镇民"])
    assert.match(text, new RegExp(name));
  for (const name of ["乔伊", "三钟镇", "世界设定"])
    assert.ok(!text.includes(name));

  const tab = find(render(), (n: any) => n.type === "button" && n.children.includes("场景风物 (1)"));
  tab.props.onClick();
  assert.match(JSON.stringify(render()), /三钟镇/);
});

test("codex keeps existing character cards when no subject registry is available", async () => {
  const { render } = await createCodex({
    game: simpleSubjectState.game,
    cards: [{ id: "old-character", name: "旧人物", type: "character", content: "已有档案" }],
  });
  const text = JSON.stringify(render());
  assert.match(text, /登场人物 \(1\)/);
  assert.match(text, /已有档案/);
  assert.match(text, /人物档案/);
});

test("clicking the player in an archived event opens my character", async () => {
  const profile = { name: "乔伊", description: "旅行者", revision: 1 };
  const { render, find, renderTimeline } = await createCodex({
    ...simpleSubjectState,
    playerCharacter: profile,
    chapters: [{ id: "c", status: "archived", title: "开篇" }],
    subjects: [{ id: "protagonist", name: profile.name, kind: "individual", knownFacts: profile.description }],
    eventLogs: [{ ...simpleSubjectState.eventLogs[0], ownerIds: ["protagonist"] }],
  });
  const playerLink = find(renderTimeline(), (n: any) => n.type === "button" && n.children.includes(profile.name));
  assert.ok(playerLink);
  playerLink.props.onClick();
  render();
  const editor = find(render(), (n: any) => n.type?.name === "PlayerCharacterEditor");
  assert.ok(editor);
  assert.equal(editor.props.profile, profile);
});
