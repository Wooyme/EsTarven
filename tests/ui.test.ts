import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { Context, Service } from '@deepseek-ai/cordis';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Config } from '../src/agents/base.ts';
import { resolveDshProfile, setupDshProfile } from '../src/agents/profile.ts';
import { cleanNarrativeMarkdown, SafeMarkdown } from '../src/ui/markdown.tsx';
import {
  MODEL_ROLES,
  TARVEN_RPC_METHODS,
  type ConsultationReviewRow,
  type DashboardState,
  type TarvenRpcMap,
  type TarvenRpcMethod,
} from '../src/ui/remote.ts';
import { STYLE_ID } from '../src/ui/styles.ts';

// ── Lightweight Stateful React + Primitives Harness for Compiled Client Bundle ──

interface VNode {
  type: any;
  props: Record<string, any>;
  key?: any;
}

interface RenderedTree {
  root: () => VNode | null;
  text: () => string;
  findAll: (pred: (node: VNode) => boolean) => VNode[];
  findByTestId: (testId: string) => VNode | undefined;
  findButton: (labelSubstring: string) => VNode | undefined;
  rerender: () => void;
  unmount: () => void;
}

function createReactTestHarness() {
  interface InstanceState {
    hooks: any[];
    cleanups: (undefined | (() => void))[];
    pendingEffects: (() => void)[];
  }

  let activeInstance: InstanceState | null = null;
  let hookCursor = 0;
  let scheduleRerender: (() => void) | null = null;

  const isVNode = (v: unknown): v is VNode =>
    typeof v === 'object' && v !== null && '__vnode' in (v as any);

  const makeVNode = (type: any, props: any, key?: any): VNode => {
    const normalizedProps = { ...(props ?? {}) };
    if (key !== undefined && normalizedProps.key === undefined) {
      normalizedProps.key = key;
    }
    return Object.defineProperty(
      { type, props: normalizedProps, key },
      '__vnode',
      { value: true, enumerable: false },
    );
  };

  const ReactMock = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return makeVNode(type, {
        ...(props ?? {}),
        ...(children.length === 0
          ? {}
          : { children: children.length === 1 ? children[0] : children }),
      });
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = activeInstance!;
      const idx = hookCursor++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const rerender = scheduleRerender;
      const setState = (updater: T | ((prev: T) => T)) => {
        const prev = inst.hooks[idx] as T;
        const nextVal = typeof updater === 'function' ? (updater as (p: T) => T)(prev) : updater;
        if (!Object.is(prev, nextVal)) {
          inst.hooks[idx] = nextVal;
          rerender?.();
        }
      };
      return [inst.hooks[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const inst = activeInstance!;
      const idx = hookCursor++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = { current: initial };
      }
      return inst.hooks[idx];
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const prev = inst.hooks[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        inst.hooks[idx] = { value: factory(), deps };
      }
      return inst.hooks[idx].value;
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const prev = inst.hooks[idx] as { deps?: readonly unknown[] } | undefined;
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        inst.hooks[idx] = { deps };
        inst.pendingEffects.push(() => {
          inst.cleanups[idx]?.();
          const cleanup = effect();
          inst.cleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    },
  };

  const JsxRuntimeMock = {
    Fragment: ReactMock.Fragment,
    jsx: makeVNode,
    jsxs: makeVNode,
    jsxDEV: makeVNode,
  };

  const IconStub = (name: string) =>
    function IconComponent(props: Record<string, unknown>) {
      return makeVNode('span', { 'data-icon': name, ...props });
    };

  const PrimitivesMock = {
    Tooltip: ({ children, label }: any) => makeVNode('span', { 'data-tooltip': label, children }),
    ICON_REGULAR_STROKE: 1,
    Checkbox: ({ label, checked, disabled, onChange }: any) =>
      makeVNode('input', {
        type: 'checkbox',
        'aria-label': label,
        checked,
        disabled,
        onChange: (event: any) => onChange(event.target.checked),
      }),
    Button: ({ children, icon, variant, size, ...rest }: any) =>
      makeVNode('button', { 'data-variant': variant ?? 'ghost', 'data-size': size ?? 'md', ...rest }, undefined) &&
      makeVNode(
        'button',
        { 'data-variant': variant ?? 'ghost', 'data-size': size ?? 'md', ...rest, children: [icon, children] },
      ),
    Modal: ({ open, title, description, children, footer, onClose, closeLabel }: any) =>
      open
        ? makeVNode('div', {
            role: 'dialog',
            'aria-label': title,
            children: [
              makeVNode('h2', { children: title }),
              makeVNode('button', { 'aria-label': closeLabel ?? '关闭', onClick: onClose, children: '×' }),
              description ? makeVNode('p', { children: description }) : null,
              children,
              footer,
            ],
          })
        : null,
    Menu: ({ open, anchor, items = [], selectedId, onSelect, onClose }: any) =>
      makeVNode('div', {
        'data-menu-open': String(Boolean(open)),
        children: [
          anchor,
          open
            ? makeVNode('div', {
                role: 'menu',
                children: items.map((entry: any) =>
                  'type' in entry
                    ? makeVNode('div', { key: entry.id, 'data-menu-entry': entry.type, children: entry.text ?? '' })
                    : makeVNode('button', {
                        key: entry.id,
                        role: 'menuitem',
                        'data-selected': String(entry.id === selectedId),
                        disabled: entry.disabled,
                        onClick: () => onSelect?.(entry.id),
                        children: entry.label,
                      }),
                ),
              })
            : null,
          open ? makeVNode('button', { 'data-menu-close': 'true', onClick: onClose, children: '关闭菜单' }) : null,
        ],
      }),
    SettingsForm: ({ labels, state, onSave, onDiscard, children }: any) => {
      ReactMock.useEffect(() => () => onDiscard?.(), []);
      if (!state.available) {
        return makeVNode('p', { role: 'status', children: labels.unavailable });
      }
      return makeVNode('div', {
        'data-settings-form': 'true',
        children: [
          !state.writable ? makeVNode('p', { role: 'status', children: labels.readOnly }) : null,
          children,
          state.failed ? makeVNode('p', { role: 'status', children: labels.saveFailed }) : null,
          makeVNode('button', {
            'data-testid': 'settings-save-btn',
            disabled: !state.dirty || state.invalid || state.saving,
            onClick: onSave,
            children: state.saving ? labels.saving : labels.save,
          }),
        ],
      });
    },
    Toast: ({ children }: any) => makeVNode('div', { role: 'status', children }),
    IconSparkleRegular: IconStub('sparkle'),
    IconRefreshOutlineRegular: IconStub('refresh'),
    IconUserOutlineRegular: IconStub('user'),
    IconGlobeOutlineRegular: IconStub('globe'),
    IconLikeOutlineRegular: IconStub('like'),
    IconChevronRightOutlineRegular: IconStub('chevron-right'),
    IconListPenOutlineRegular: IconStub('list-pen'),
    IconPlanOutlineRegular: IconStub('plan'),
    IconEditOutlineRegular: IconStub('edit'),
  };

  function mount(Component: (props: any) => any, initialProps: Record<string, any> = {}): RenderedTree {
    const instances = new Map<string, InstanceState>();
    let currentTree: VNode | null = null;
    let rendering = false;
    let queued = false;

    const expand = (node: any, path: string): any => {
      if (node === null || node === undefined || typeof node === 'boolean') return null;
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) {
        return node.map((child, idx) => expand(child, `${path}.${idx}`)).filter((c) => c !== null);
      }
      if (!isVNode(node)) return null;
      if (node.type === ReactMock.Fragment) {
        return expand(node.props.children, `${path}.frag`);
      }
      if (typeof node.type === 'function') {
        const keyPart = node.key !== undefined ? String(node.key) : (node.type.name || 'fn');
        const instKey = `${path}:${keyPart}`;
        let inst = instances.get(instKey);
        if (!inst) {
          inst = { hooks: [], cleanups: [], pendingEffects: [] };
          instances.set(instKey, inst);
        }
        const prevInst = activeInstance;
        const prevCursor = hookCursor;
        activeInstance = inst;
        hookCursor = 0;
        let renderedOut: any;
        try {
          renderedOut = node.type(node.props);
        } finally {
          activeInstance = prevInst;
          hookCursor = prevCursor;
        }
        return expand(renderedOut, instKey);
      }
      const nextProps = { ...node.props };
      if ('children' in nextProps) {
        nextProps.children = expand(nextProps.children, `${path}/${String(node.type)}`);
      }
      return makeVNode(node.type, nextProps, node.key);
    };

    const flushEffects = () => {
      for (const inst of instances.values()) {
        const effects = inst.pendingEffects.splice(0, inst.pendingEffects.length);
        for (const run of effects) run();
      }
    };

    const doRender = () => {
      if (rendering) {
        queued = true;
        return;
      }
      rendering = true;
      try {
        do {
          queued = false;
          scheduleRerender = doRender;
          const out = expand(makeVNode(Component, initialProps), 'root');
          currentTree = Array.isArray(out) ? makeVNode('div', { children: out }) : out;
          flushEffects();
        } while (queued);
      } finally {
        rendering = false;
      }
    };

    doRender();

    const walkText = (n: any): string => {
      if (n === null || n === undefined || typeof n === 'boolean') return '';
      if (typeof n === 'string' || typeof n === 'number') return String(n);
      if (Array.isArray(n)) return n.map(walkText).join('');
      if (isVNode(n)) return walkText(n.props.children);
      return '';
    };

    const walkNodes = (n: any, pred: (v: VNode) => boolean, acc: VNode[] = []): VNode[] => {
      if (!n) return acc;
      if (Array.isArray(n)) {
        for (const item of n) walkNodes(item, pred, acc);
        return acc;
      }
      if (isVNode(n)) {
        if (pred(n)) acc.push(n);
        walkNodes(n.props.children, pred, acc);
      }
      return acc;
    };

    return {
      root: () => currentTree,
      text: () => walkText(currentTree),
      findAll: (pred) => walkNodes(currentTree, pred),
      findByTestId: (testId) => walkNodes(currentTree, (n) => n.props['data-testid'] === testId)[0],
      findButton: (label) =>
        walkNodes(currentTree, (n) => n.type === 'button' &&
          String(n.props['aria-label'] ?? walkText(n)).includes(label))[0],
      rerender: doRender,
      unmount: () => {
        for (const inst of instances.values()) {
          for (const cleanup of inst.cleanups) cleanup?.();
        }
        instances.clear();
      },
    };
  }

  return { ReactMock, JsxRuntimeMock, PrimitivesMock, mount };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

let cachedBundleCode: string | null = null;
async function compileClientBundleInMemory(): Promise<string> {
  if (cachedBundleCode) return cachedBundleCode;
  const result = await build({
    entryPoints: ['src/ui/index.tsx'],
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    jsx: 'automatic',
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/cordis',
      'zod',
      '@tanstack/react-virtual',
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-dockkit',
    ],
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: {
      js: 'window.__ModuleLoader__.load({ id: "dsh-tarven-plugin", factory: (require) => { var module = { exports: {} }; var exports = module.exports;',
    },
    footer: {
      js: 'return module.exports; } });',
    },
  });
  cachedBundleCode = result.outputFiles[0]!.text;
  return cachedBundleCode;
}

function makeSampleDashboard(overrides: Partial<DashboardState> = {}): DashboardState {
  return {
    game: {
      gameId: 'g-1',
      title: '海雾旧书店',
      createdAt: '2026-11-16T10:00:00.000Z',
      workspaceId: 'ws-1',
      phase: 'playing',
      coCreationSessionId: 'sess-cocreate',
      coCreationConfirmed: true,
      readyToStart: true,
      openingSummary: '雨停后的清晨，旧书店推门营业。',
    },
    games: [
      {
        gameId: 'g-1',
        title: '海雾旧书店',
        createdAt: '2026-11-16T10:00:00.000Z',
        workspaceId: 'ws-1',
        phase: 'playing',
      },
    ],
    cards: [
      {
        id: 'char-arthur',
        type: 'character',
        name: '阿瑟',
        gender: '男',
        affiliations: [],
        content:
          '---\nid: char-arthur\n---\n# 阿瑟\n\n## 身份与背景\n\n街角修表匠，参考 PROFILE.md 与 hash: 1234567890abcdef 置信度: 0.92。\n\n## 外貌与穿搭\n\n深棕卷发。\n\n## 性格与处事\n\n沉静细致。',
      },
      {
        id: 'scene-shop',
        type: 'location',
        name: '海雾书店一楼',
        spaceType: '室内',
        parentSceneId: null,
        ownerId: 'protagonist',
        ownerName: '林深',
        structure: '高挑木书架与靠窗茶桌。',
        atmosphere: '旧纸张与红茶香气。',
        content: '# 海雾书店一楼\n\n## 空间结构\n\n高挑木书架与靠窗茶桌。\n\n## 氛围与细节\n\n旧纸张与红茶香气。',
      },
      {
        id: 'scene-attic',
        type: 'location',
        name: '书店阁楼',
        spaceType: '室内',
        parentSceneId: 'scene-shop',
        ownerId: 'protagonist',
        ownerName: '林深',
        structure: '斜顶储藏间。',
        atmosphere: '雨声清晰。',
        content: '# 书店阁楼\n\n## 空间结构\n\n斜顶储藏间。\n\n## 氛围与细节\n\n雨声清晰。',
      },
      {
        id: 'set-1',
        type: 'world_setting',
        title: '雾港早市惯例',
        name: '雾港早市惯例',
        ownerIds: ['subj-baker'],
        content: '# 雾港早市惯例\n\n每日清晨六点码头敲钟开市。',
      },
    ],
    worldFiles: {
      worldMd: '# 海雾旧书店\n\n终年笼罩海雾的港口小镇。',
      directionMd: '# 本篇故事基调\n\n- 日常慢节奏，细腻人物互动',
    },
    playerCharacter: {
      name: '林深',
      description: '接手祖父旧书店的青年。',
      revision: 2,
    },
    summaries: {
      character: '# 当前偏好摘要\n\n- 喜欢手艺人角色（CharacterObserver 置信度 88% MEMORY.md）',
      plot: '# 当前偏好摘要\n\n- 喜欢平实自然的日常交锋',
      world: '',
      scene: '# 当前偏好摘要\n\n- 喜欢雨天室内暖光氛围',
      writing: '',
    },
    profileMd: '# 阅读偏好画像\n\n综合偏好摘要。',
    checkpoints: [
      {
        turnId: 'turn-1',
        chapterId: 'ch-1',
        sessionId: 'sess-play',
        nativeTurn: 'sess-play:1',
        sessionSeq: 4,
        assistantMessageId: 'msg-older',
      },
      {
        turnId: 'turn-2',
        chapterId: 'ch-1',
        sessionId: 'sess-play',
        nativeTurn: 'sess-play:2',
        sessionSeq: 8,
        assistantMessageId: 'msg-latest',
      },
    ],
    feedbackFailures: [],
    subjects: [
      { id: 'protagonist', name: '林深', kind: 'individual', knownFacts: '书店店主' },
      { id: 'char-arthur', name: '阿瑟', kind: 'individual', knownFacts: '修表匠' },
      { id: 'subj-baker', name: '面包房婶婶', kind: 'individual', knownFacts: '常送热麦包来的邻居' },
    ],
    eventLogs: [
      {
        id: 'evt-01',
        chapterId: 'ch-0',
        text: '阿瑟冒雨送还修好的银壳怀表。',
        ownerIds: ['char-arthur', 'protagonist'],
        sourceRanges: [{ startLine: 2, endLine: 3 }],
      },
    ],
    sceneState: {
      currentSceneId: 'scene-attic',
      currentScene: null,
      path: [],
      children: [],
      siblings: [],
      revision: 1,
    },
    chapters: [
      {
        id: 'ch-0',
        number: 1,
        kind: 'mainline',
        title: '第 1 章 初来雾港',
        status: 'archived',
        revision: 3,
        sessionId: 'sess-ch0',
        currentSceneId: 'scene-shop',
        characterIds: [],
        locationId: null,
        continuation: '怀表修好放在柜台，雨势渐小。',
        events: [
          {
            id: 'evt-01',
            chapterId: 'ch-0',
            text: '阿瑟冒雨送还修好的银壳怀表。',
            ownerIds: ['char-arthur', 'protagonist'],
            sourceRanges: [{ startLine: 2, endLine: 3 }],
          },
        ],
      },
      {
        id: 'ch-1',
        number: 2,
        kind: 'mainline',
        title: '第 2 章 阁楼旧信',
        status: 'playing',
        revision: 1,
        sessionId: 'sess-play',
        currentSceneId: 'scene-attic',
        characterIds: [],
        locationId: null,
        continuation: '',
        events: [],
      },
    ],
    chapter: {
      id: 'ch-1',
      number: 2,
      kind: 'mainline',
      title: '第 2 章 阁楼旧信',
      status: 'playing',
      revision: 1,
      sessionId: 'sess-play',
      currentSceneId: 'scene-attic',
      characterIds: [],
      locationId: null,
      continuation: '',
      events: [],
    },
    ...overrides,
  };
}

async function bootUiPlugin(options: {
  rpcHandlers?: Partial<{
    [K in TarvenRpcMethod]: (input: TarvenRpcMap[K]['input']) => TarvenRpcMap[K]['output'] | Promise<TarvenRpcMap[K]['output']>;
  }>;
  modelCatalog?: () => Promise<any>;
  configSnapshot?: any;
  configForm?: any;
} = {}) {
  const code = await compileClientBundleInMemory();
  const harness = createReactTestHarness();
  const zodReal = await import('zod');

  const loaderBox: {
    reg: { id: string; factory: (req: (id: string) => unknown) => any } | null;
  } = { reg: null };
  const styleElements = new Map<string, { id: string; textContent: string; remove: () => void }>();

  const fakeWindow: any = {
    __ModuleLoader__: {
      load(reg: any) {
        loaderBox.reg = reg;
      },
    },
  };
  const fakeDocument: any = {
    getElementById: (id: string) => styleElements.get(id) ?? null,
    createElement: (_tag: string) => {
      const el = {
        id: '',
        textContent: '',
        remove() {
          styleElements.delete(el.id);
        },
      };
      return el;
    },
    head: {
      appendChild(el: any) {
        styleElements.set(el.id, el);
      },
    },
  };

  const sandbox = vm.createContext({
    window: fakeWindow,
    document: fakeDocument,
    localStorage: {
      store: new Map<string, string>(),
      setItem(k: string, v: string) {
        this.store.set(k, v);
      },
      getItem(k: string) {
        return this.store.get(k) ?? null;
      },
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 999 as any,
    clearInterval: () => {},
    structuredClone,
    URL,
    console,
  });

  vm.runInContext(code, sandbox);
  assert.ok(loaderBox.reg, 'bundle must call window.__ModuleLoader__.load');
  assert.equal(loaderBox.reg.id, 'dsh-tarven-plugin');

  const pluginModule = loaderBox.reg.factory((specifier: string) => {
    if (specifier === 'react') return harness.ReactMock;
    if (specifier === 'react/jsx-runtime') return harness.JsxRuntimeMock;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return harness.PrimitivesMock;
    if (specifier === 'zod') return zodReal;
    throw new Error(`Unexpected external require in client bundle: ${specifier}`);
  });

  const registeredSlots = new Map<string, { options: any; component: any }[]>();
  const registeredMenus: any[] = [];
  const effects: (() => void)[] = [];
  const rpcCalls: { method: string; input: any }[] = [];
  const createdSessions: string[] = [];
  const sentPrompts: { sessionId: string; text: string }[] = [];
  const openedSessions: string[] = [];
  const selectedPanels: (string | null)[] = [];
  const publishedInteractions = new Map<string, any>();
  const configMutations: { ops: any[]; expectedRevision?: number }[] = [];

  let mountedRemoteDescriptor: any = null;
  const tarvenRpcProxy: Record<string, any> = {};
  const defaultDash = makeSampleDashboard();

  const defaultHandlers: Record<string, (input: any) => any> = {
    gamesList: () => defaultDash.games,
    workspaceGames: () => [{ workspaceId: 'ws-1', gameId: 'g-1' }],
    gamesDelete: () => ({ deleted: true, sessionIds: [] }),
    workspaceState: () => defaultDash,
    state: () => defaultDash,
    bind: () => ({ ok: true }),
    gamesCoCreateStart: (input) => ({
      game: {
        gameId: 'g-new',
        title: input?.inheritFromGameId ? '继承新篇' : '全新篇章',
        createdAt: '2026-11-16T12:00:00.000Z',
        workspaceId: 'ws-new',
        phase: 'co_creation',
        coCreationConfirmed: false,
        readyToStart: false,
        openingSummary: '',
      },
    }),
    gamesConfirmCoCreation: () => ({
      game: defaultDash.game!,
      chapter: { ...defaultDash.chapters[1]!, sessionId: undefined },
    }),
    chaptersCreate: (input) => ({
      chapter: {
        id: 'ch-created',
        number: 3,
        kind: input.kind,
        title: input.kind === 'episode' ? '单元剧 1' : '第 3 章',
        status: 'playing',
        revision: 1,
        characterIds: input.characterIds ?? [],
        locationId: input.locationId ?? null,
        continuation: '',
        events: [],
      },
    }),
    chaptersEnd: () => ({
      parentSessionId: 'sess-play',
      childSessionId: 'sess-summary',
      mode: 'continuable',
    }),
    chaptersConfirm: () => ({ ...defaultDash.chapters[1]!, status: 'archived' }),
    chaptersCancel: () => ({ sessionId: 'sess-play' }),
    sessionEdit: (input) => ({ draft: input.action === 'undo' ? '推开阁楼木窗看看外面' : '' }),
    archivesEdit: (input) => ({
      ...defaultDash.chapters[0]!,
      revision: input.revision + 1,
      events: input.events,
      continuation: input.continuation,
    }),
    archivesSource: () => ({
      id: 'abcd1234abcd1234',
      text: '【玩家】\n你好阿瑟\n【叙述】\n阿瑟递来修好的银壳怀表。',
      lineCount: 4,
    }),
    consultationsState: () => [],
    consultationsDecide: (input) => ({
      id: input.id,
      gameId: 'g-1',
      sessionId: input.dshSessionId,
      callId: 'call-1',
      tool: 'design_character',
      version: input.version,
      status: input.action === 'accept' ? 'accepted' : 'rejected',
      output: null,
      history: [],
    }),
    playerCharacterUpdate: (input) => ({
      name: input.name,
      description: input.description,
      revision: input.revision + 1,
    }),
    feedback: () => ({ accepted: true, feedbackEventId: 'evt-fb-1' }),
    preferenceCorrection: () => ({ ok: true, feedbackEventId: 'evt-pref-1' }),
    flowWishSubmit: (input) => ({
      wishId: 'wish-mock-1',
      wish: input.wish,
      status: 'active',
      createdAt: '2026-11-17T10:00:00.000Z',
    }),
  };

  for (const method of Object.keys(defaultHandlers)) {
    tarvenRpcProxy[method] = async (input: any) => {
      rpcCalls.push({ method, input });
      const custom = (options.rpcHandlers as any)?.[method];
      const value = await (custom ?? defaultHandlers[method])(input);
      return { ok: true, value };
    };
  }

  let sessionCounter = 0;
  let registeredViewDefinitions: any[] = [];
  const makeRemoteFor = (injected: ReadonlySet<string>) => {
    const obj: any = {
      async $mount(desc: any) {
        mountedRemoteDescriptor = desc;
      },
    };
    Object.defineProperty(obj, 'tarven', {
      enumerable: true,
      get() {
        if (!injected.has('remote.tarven')) {
          throw new Error('cannot get property "remote.tarven" without inject');
        }
        return tarvenRpcProxy;
      },
    });
    Object.defineProperty(obj, 'session', {
      enumerable: true,
      get() {
        if (!injected.has('remote.session')) {
          throw new Error('cannot get property "remote.session" without inject');
        }
        return {
          async modelCatalog() {
            const val = options.modelCatalog
              ? await options.modelCatalog()
              : {
                  groups: [
                    {
                      id: 'deepseek-official',
                      name: 'DeepSeek 官方',
                      models: [
                        { id: 'deepseek-chat', name: 'DeepSeek V3' },
                        { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
                      ],
                    },
                  ],
                  failures: [],
                };
            return { ok: true, value: val };
          },
        };
      },
    });
    return obj;
  };

  const baseInjected = new Set(pluginModule.inject as string[]);
  const ctx: any = {
    effect(fn: () => () => void) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return cleanup;
    },
    remote: makeRemoteFor(baseInjected),
    slots: {
      inject(_slotName: string, fn: () => any) {
        return fn();
      },
      register(opts: any, component: any) {
        const arr = registeredSlots.get(opts.name) ?? [];
        arr.push({ options: opts, component });
        registeredSlots.set(opts.name, arr);
        return () => {};
      },
    },
    uiSession: {
      registerPendingInteraction(_precedence: any) {
        return (interaction: any, _delegate: () => Promise<void>) => {
          publishedInteractions.set(interaction.sessionId, interaction);
          return () => {
            if (publishedInteractions.get(interaction.sessionId)?.key === interaction.key) {
              publishedInteractions.delete(interaction.sessionId);
            }
          };
        };
      },
    },
    uiConversation: {
      events: { register: () => () => {} },
      views: {
        register(def: any) {
          registeredViewDefinitions.push(def);
          return () => {};
        },
      },
      binding: () => ({ activate: () => {} }),
    },
    layout: {
      selectPanel(panelId: string | null) {
        selectedPanels.push(panelId);
      },
    },
    sessions: {
      async create() {
        const id = `sess-created-${++sessionCounter}`;
        createdSessions.push(id);
        return id;
      },
      binding(sessionId: string) {
        return {
          session: {
            async rename(title: string) {
              return { ok: true, value: { title, seq: 1 } };
            },
            async prompt(blocks: { type: 'text'; text: string }[]) {
              sentPrompts.push({ sessionId, text: blocks.map((b) => b.text).join('\n') });
              return { ok: true, value: {} };
            },
          },
        };
      },
    },
    workspaces: {},
    uiWorkspace: {
      openSession(id: string) {
        openedSessions.push(id);
      },
    },
    contextMenus: {
      register(spec: any) {
        registeredMenus.push(spec);
        return () => {};
      },
    },
    inject(deps: string[], cb: (subCtx: any) => void) {
      const merged = new Set([...baseInjected, ...deps]);
      const subCtx: any = {
        ...ctx,
        remote: makeRemoteFor(merged),
      };
      if (merged.has('configForms')) {
        subCtx.configForms = {
          get(_pkg: string) {
            if (options.configForm) return options.configForm;
            return {
              getSnapshot: () =>
                options.configSnapshot ?? {
                  status: 'ready',
                  writable: true,
                  revision: 7,
                  user: { models: { story: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
                  value: {},
                },
              subscribe: () => () => {},
              async mutate(ops: any[], expectedRevision?: number) {
                configMutations.push({ ops, expectedRevision });
                return true;
              },
            };
          },
        };
      }
      cb(subCtx);
    },
    get() {
      return undefined;
    },
  };

  await pluginModule.apply(ctx);
  await flushAsync();

  return {
    harness,
    styleElements,
    mountedRemoteDescriptor,
    registeredViewDefinitions,
    registeredSlots,
    registeredMenus,
    rpcCalls,
    createdSessions,
    sentPrompts,
    openedSessions,
    selectedPanels,
    publishedInteractions,
    configMutations,
    disposeAll: () => {
      for (const fn of effects) fn();
    },
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('cleanNarrativeMarkdown & SafeMarkdown strip internal filenames, hashes, IDs, confidence scores, and Observer terms', () => {
  const dirty = `---
id: char-123456
confidence: 0.91
---
# 角色小传

参见 PROFILE.md、HYPOTHESES.md、MEMORY.md、SUMMARY.md、WORLD.md、PROPOSAL.md 与 ARCHIVE_DRAFT.md。
来源文件 source-deadbeef1234.txt，记录 events.jsonl，hash: aabbccddeeff0011，置信度：95%。
由 CharacterObserver 与 Observer 调度记录 evt-998877：她平时在码头卖鲜花。`;

  const cleaned = cleanNarrativeMarkdown(dirty);
  for (const forbidden of [
    'PROFILE.md',
    'HYPOTHESES.md',
    'MEMORY.md',
    'SUMMARY.md',
    'WORLD.md',
    'PROPOSAL.md',
    'ARCHIVE_DRAFT.md',
    'source-deadbeef1234.txt',
    'events.jsonl',
    'aabbccddeeff0011',
    '95%',
    '0.91',
    'CharacterObserver',
    'Observer 调度',
    'evt-998877',
    'char-123456',
  ]) {
    assert.equal(cleaned.includes(forbidden), false, `should strip ${forbidden}`);
  }
  assert.match(cleaned, /她平时在码头卖鲜花/);

  const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { text: dirty }));
  assert.match(html, /<h1>角色小传<\/h1>/);
  assert.match(html, /她平时在码头卖鲜花/);
  assert.equal(html.includes('PROFILE.md'), false);
});

test('Client bundle compiles cleanly and registers all native DSH slots, workspace menus, and styles', async () => {
  const env = await bootUiPlugin();
  try {
    assert.ok(env.mountedRemoteDescriptor);
    assert.ok(env.styleElements.has(STYLE_ID));

    const resolveLabel = (label: unknown) => (typeof label === 'function' ? label() : label);
    const peerViews = env.registeredSlots.get('conversation.view') ?? [];
    assert.deepEqual(
      peerViews.map((v) => ({ id: v.options.id, label: resolveLabel(v.options.label) })),
      [
        { id: 'tarven-codex', label: '设定集' },
        { id: 'tarven-timeline', label: '故事脉络' },
        { id: 'tarven-preferences', label: '阅读偏好' },
      ],
    );

    const sidebarEntries = env.registeredSlots.get('sidebar.panellist') ?? [];
    assert.equal(sidebarEntries[0]?.options.id, 'tarven-new-story');
    assert.equal(resolveLabel(sidebarEntries[0]?.options.label), '开启新篇');

    assert.equal(env.registeredViewDefinitions.length, 1);
    const viewDef = env.registeredViewDefinitions[0]!;
    assert.equal(viewDef.target, 'tarven-shell-active');
    assert.equal(viewDef.isActive(true), true);
    const viewBuilder = viewDef.create();
    assert.deepEqual(Array.from(viewBuilder.empty), []);
    assert.deepEqual(Array.from(viewBuilder.replace({ nodes: [], timeline: { turnOrder: [], turns: new Map() } })), []);
    assert.deepEqual(Array.from(viewBuilder.apply({ upserts: [], timeline: { turnOrder: [], turns: new Map() } })), []);

    const mainPanels = (env.registeredSlots.get('main') ?? []).map((m) => m.options.key);
    assert.deepEqual(mainPanels, ['tarven-new-story', 'tarven-chapter-setup']);

    assert.equal(env.registeredSlots.get('conversation.input.dock')?.[0]?.options.id, 'tarven-dock');
    assert.equal(
      env.registeredSlots.get('conversation.chat.assistant-actions')?.[0]?.options.id,
      'tarven-assistant-actions',
    );
    assert.deepEqual(
      (env.registeredSlots.get('tool.call.toolview') ?? []).map((t) => t.options.key),
      ['design_character', 'consult_scene'],
    );
    assert.equal(env.registeredSlots.get('conversation.composer')?.length, 1);
    assert.equal(
      env.registeredSlots.get('plugins.bundle.config')?.[0]?.options.key,
      'dsh-tarven-plugin',
    );
    assert.equal(
      env.registeredSlots.get('plugins.row.config')?.[0]?.options.key,
      'dsh-tarven-plugin#dsh-tarven-plugin',
    );

    // Tarven actions are scoped to the Workspace owning the save.
    const wsMenu = env.registeredMenus.find((m) => m.id === 'tarven.chapters');
    assert.ok(wsMenu);
    assert.equal(wsMenu.resolve({ workspaceId: 'non-tarven-ws' }).length, 0);
    const actions = wsMenu.resolve({ workspaceId: 'ws-1' });
    assert.deepEqual(
      JSON.parse(JSON.stringify(actions.map((a: any) => a.label))),
      ['开启新主线章节', '开启新单元剧', '删除存档'],
    );
  } finally {
    env.disposeAll();
  }
});

test('删除存档 confirms the captured workspace, handles failure and disables duplicate confirmation', async () => {
  const result = Promise.withResolvers<{ deleted: true; sessionIds: string[] }>();
  let attempts = 0;
  const env = await bootUiPlugin({
    rpcHandlers: {
      gamesDelete: () => {
        if (attempts++ === 0) throw new Error('存档删除未完成，请重试');
        return result.promise;
      },
    },
  });
  try {
    const menu = env.registeredMenus.find(item => item.id === 'tarven.chapters')!;
    const overlay = env.registeredSlots.get('shell.overlay')!
      .find(item => item.options.id === 'tarven-delete-save')!;
    const tree = env.harness.mount(overlay.component, {});
    const action = menu.resolve({ workspaceId: 'ws-1', displayTitle: '雾港' }).at(-1);
    assert.equal(action.label, '删除存档');
    assert.equal(action.danger, true);
    action.run();
    assert.match(tree.text(), /永久删除「雾港」的全部会话和存档文件/);
    tree.findButton('取消')!.props.onClick();
    assert.equal(attempts, 0);

    action.run();
    tree.findButton('删除存档')!.props.onClick();
    await flushAsync();
    assert.match(tree.text(), /存档删除未完成，请重试/);
    const confirm = tree.findButton('删除存档')!.props.onClick;
    confirm();
    confirm();
    assert.equal(attempts, 2);
    assert.equal(tree.findButton('取消')!.props.disabled, true);
    result.resolve({ deleted: true, sessionIds: ['sess-play'] });
    await flushAsync();
    assert.equal(tree.findAll(node => node.props.role === 'dialog').length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(env.rpcCalls.filter(call => call.method === 'gamesDelete'))), [
      { method: 'gamesDelete', input: { workspaceId: 'ws-1', gameId: 'g-1' } },
      { method: 'gamesDelete', input: { workspaceId: 'ws-1', gameId: 'g-1' } },
    ]);
  } finally {
    env.disposeAll();
  }
});

test('CodexView enforces Decision A5 (pure browsing + preference feedback, no manual upsert) and Optional Inputs', async () => {
  const env = await bootUiPlugin();
  try {
    const codexSlot = env.registeredSlots
      .get('conversation.view')!
      .find((v) => v.options.id === 'tarven-codex')!;
    const tree = env.harness.mount(codexSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    tree.rerender();

    // Decision A5: NO manual creation buttons anywhere
    const fullText = tree.text();
    assert.equal(fullText.includes('补充人物'), false);
    assert.equal(fullText.includes('补充场景'), false);

    // Leaked metadata inside character card content is sanitized
    assert.match(fullText, /阿瑟/);
    assert.match(fullText, /面包房婶婶/);
    assert.equal(fullText.includes('PROFILE.md'), false);
    assert.equal(fullText.includes('1234567890abcdef'), false);

    // Deed source line ranges shown in collapsible <details>
    assert.match(fullText, /事迹（1）/);
    assert.match(fullText, /2:3/);

    // Submit character preference using Optional Input + frequency chip
    tree.findButton('多些对手戏与出场')!.props.onClick();
    const optInput = tree.findByTestId('tarven-codex-optional-input')!;
    assert.ok(optInput, 'character preference box must have optional input');
    optInput.props.onChange({ target: { value: '希望能多聊修表手艺细节' } });
    tree.findButton('提交偏好')!.props.onClick();
    await flushAsync();

    const charFeedback = env.rpcCalls.find(
      (c) => c.method === 'feedback' && c.input.uiEntry === 'character_card',
    );
    assert.ok(charFeedback);
    assert.equal(charFeedback!.input.target.id, 'char-arthur');
    assert.equal(charFeedback!.input.continueSeeingRating, 'more');
    assert.equal(charFeedback!.input.freeText, '希望能多聊修表手艺细节');

    // Switch to 场景风物 sub-tab: verify active badge `· 当前所在`, path navigation, and optional input
    tree.findButton('场景风物')!.props.onClick();
    const locText = tree.text();
    assert.match(locText, /书店阁楼 · 当前所在/);
    assert.equal(locText.includes('补充场景'), false);
    const sceneOpt = tree.findByTestId('tarven-codex-optional-input')!;
    assert.ok(sceneOpt);
    sceneOpt.props.onChange({ target: { value: '阁楼雨声氛围很好' } });
    tree.findButton('希望深入探索')!.props.onClick();
    tree.findButton('提交偏好')!.props.onClick();
    await flushAsync();
    const sceneFeedback = env.rpcCalls.find(
      (c) => c.method === 'feedback' && c.input.uiEntry === 'location_card',
    );
    assert.equal(sceneFeedback?.input.exploreMore, true);
    assert.equal(sceneFeedback?.input.freeText, '阁楼雨声氛围很好');

    // Switch to 我的角色 sub-tab: edit & save via playerCharacterUpdate with optimistic revision
    tree.findButton('我的角色')!.props.onClick();
    tree.findButton('编辑资料')!.props.onClick();
    const inputs = tree.findAll((n) => n.type === 'input');
    inputs[0]!.props.onChange({ target: { value: '林深' } });
    const textareas = tree.findAll((n) => n.type === 'textarea');
    textareas[0]!.props.onChange({ target: { value: '擅长整理古籍与冲泡红茶的书店主。' } });
    tree.findButton('保存角色资料')!.props.onClick();
    await flushAsync();
    const playerUpdate = env.rpcCalls.find((c) => c.method === 'playerCharacterUpdate');
    assert.ok(playerUpdate);
    assert.equal(playerUpdate!.input.revision, 2);
    assert.equal(playerUpdate!.input.description, '擅长整理古籍与冲泡红茶的书店主。');

    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('TimelineView supports Owner -> Codex jump, inline source line highlighting, and inline event editing', async () => {
  const env = await bootUiPlugin();
  try {
    const timelineSlot = env.registeredSlots
      .get('conversation.view')!
      .find((v) => v.options.id === 'tarven-timeline')!;
    const openedViews: { view: string; focus: string }[] = [];
    const tree = env.harness.mount(timelineSlot.component, {
      sessionId: 'sess-play',
      openView: (view: string, focus: string) => openedViews.push({ view, focus }),
    });
    await flushAsync();
    tree.rerender();

    assert.match(tree.text(), /第 1 章 初来雾港/);
    assert.match(tree.text(), /阿瑟冒雨送还修好的银壳怀表/);

    // Click owner badge `阿瑟` -> jumps to `tarven-codex` character detail
    tree.findButton('阿瑟')!.props.onClick();
    assert.deepEqual(openedViews.at(-1), { view: 'tarven-codex', focus: 'character:char-arthur' });

    // Click owner badge `林深` (protagonist) -> jumps to `tarven-codex` `player` sub-tab
    tree.findButton('林深')!.props.onClick();
    assert.deepEqual(openedViews.at(-1), { view: 'tarven-codex', focus: 'player:' });

    // Click `查看原文` -> inline workspace viewer (NO Modal) highlighting lines 2..3
    tree.findButton('查看原文')!.props.onClick();
    await flushAsync();
    tree.rerender();
    assert.equal(tree.findAll((n) => n.props.role === 'dialog').length, 0, 'must not open a Modal');
    const sourceViewer = tree.findByTestId('tarven-source-viewer');
    assert.ok(sourceViewer);
    const highlightedLines = tree.findAll((n) => n.props['data-highlighted'] === 'true');
    assert.equal(highlightedLines.length, 2);

    // Inline event editing -> `archivesEdit` with optimistic `revision: 3`
    tree.findButton('编辑事件')!.props.onClick();
    const textareas = tree.findAll((n) => n.type === 'textarea');
    textareas[0]!.props.onChange({ target: { value: '阿瑟冒雨送来修好的怀表并留下一封信。' } });
    tree.findButton('保存事件')!.props.onClick();
    await flushAsync();
    const editCall = env.rpcCalls.find((c) => c.method === 'archivesEdit');
    assert.ok(editCall);
    assert.equal(editCall!.input.revision, 3);
    assert.equal(editCall!.input.events[0].text, '阿瑟冒雨送来修好的怀表并留下一封信。');

    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('PreferencesView updates current-game DIRECTION.md and long-term domain preferences without leaking filenames', async () => {
  const env = await bootUiPlugin();
  try {
    const prefSlot = env.registeredSlots
      .get('conversation.view')!
      .find((v) => v.options.id === 'tarven-preferences')!;
    const tree = env.harness.mount(prefSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    tree.rerender();

    assert.match(tree.text(), /日常慢节奏/);
    const dirArea = tree.findAll((n) => n.type === 'textarea')[0]!;
    dirArea.props.onChange({ target: { value: '少写宏大冲突，多写街坊对话' } });
    tree.findButton('追加基调')!.props.onClick();
    await flushAsync();

    const currentCall = env.rpcCalls.find(
      (c) => c.method === 'preferenceCorrection' && c.input.scope === 'current_game',
    );
    assert.equal(currentCall?.input.action, 'append');
    assert.equal(currentCall?.input.directive, '少写宏大冲突，多写街坊对话');

    // Switch to long-term preferences tab: check sanitization & submission
    tree.findButton('阅读偏好')!.props.onClick();
    const ltText = tree.text();
    assert.match(ltText, /喜欢手艺人角色/);
    assert.equal(ltText.includes('MEMORY.md'), false);
    assert.equal(ltText.includes('CharacterObserver'), false);
    assert.equal(ltText.includes('88%'), false);

    const ltArea = tree.findAll((n) => n.type === 'textarea')[0]!;
    ltArea.props.onChange({ target: { value: '人物对话宜留白含蓄' } });
    tree.findButton('提交偏好修正')!.props.onClick();
    await flushAsync();

    const ltCall = env.rpcCalls.find(
      (c) => c.method === 'preferenceCorrection' && c.input.scope === 'long_term',
    );
    assert.ok(ltCall);
    assert.equal(ltCall!.input.directive, '人物对话宜留白含蓄');

    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('PreferencesView opens to long-term reading preferences during co-creation', async () => {
  const dashboard = makeSampleDashboard();
  const env = await bootUiPlugin({
    rpcHandlers: {
      state: () => ({
        ...dashboard,
        game: {
          ...dashboard.game!,
          phase: 'co_creation',
          coCreationConfirmed: false,
        },
        worldFiles: { worldMd: '# 未命名篇章\n', directionMd: '# 本篇故事基调\n' },
      }),
    },
  });
  try {
    const prefSlot = env.registeredSlots
      .get('conversation.view')!
      .find((v) => v.options.id === 'tarven-preferences')!;
    const tree = env.harness.mount(prefSlot.component, { sessionId: 'sess-cocreate' });
    await flushAsync();
    tree.rerender();

    assert.match(tree.text(), /喜欢手艺人角色/);
    tree.findButton('本篇故事基调')!.props.onClick();
    assert.ok(tree.findButton('追加基调'));
    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('PreferencesView renders default anti-AI-slop writing preset cleanly without internal jargon', async () => {
  const { DEFAULT_PROFILE_MD, DEFAULT_WRITING_SUMMARY_MD } = await import('../src/agents/workspace.ts');
  const dashboard = makeSampleDashboard();
  const env = await bootUiPlugin({
    rpcHandlers: {
      state: () => ({
        ...dashboard,
        summaries: {
          character: '# 当前偏好摘要\n',
          plot: '# 当前偏好摘要\n',
          world: '# 当前偏好摘要\n',
          scene: '# 当前偏好摘要\n',
          writing: DEFAULT_WRITING_SUMMARY_MD,
        },
        profileMd: DEFAULT_PROFILE_MD,
      }),
    },
  });
  try {
    const prefSlot = env.registeredSlots
      .get('conversation.view')!
      .find((v) => v.options.id === 'tarven-preferences')!;
    const tree = env.harness.mount(prefSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    tree.rerender();

    tree.findButton('阅读偏好')!.props.onClick();
    const ltText = tree.text();
    assert.match(ltText, /文笔偏好/);
    assert.match(ltText, /句式自然平实/);
    assert.match(ltText, /模板化情绪贴标签/);
    assert.match(ltText, /段尾总结升华/);
    assert.equal(ltText.includes('SUMMARY.md'), false);
    assert.equal(ltText.includes('PROFILE.md'), false);
    assert.equal(ltText.includes('当前偏好摘要'), false);
    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('NewStoryPanel starts immediately with no modal when there are no old games', async () => {
  const emptyEnv = await bootUiPlugin({
    rpcHandlers: { gamesList: () => [] },
  });
  try {
    const newStoryMain = emptyEnv.registeredSlots
      .get('main')!
      .find((m) => m.options.key === 'tarven-new-story')!;
    const tree = emptyEnv.harness.mount(newStoryMain.component, {});
    await flushAsync();
    tree.rerender();

    assert.equal(tree.findAll((n) => n.props.role === 'dialog').length, 0, 'no modal when 0 games');
    const startCall = emptyEnv.rpcCalls.find((c) => c.method === 'gamesCoCreateStart');
    assert.ok(startCall);
    assert.deepEqual(JSON.parse(JSON.stringify(startCall!.input)), {});
    assert.equal(emptyEnv.sentPrompts.at(-1)?.text, '开启新篇');
    tree.unmount();
  } finally {
    emptyEnv.disposeAll();
  }
});

test('NewStoryPanel can inherit reading preferences, opening setup, or both from the selected story', async () => {
  for (const choice of [
    { selectSource: false, preferences: false, setup: false, expected: {} },
    { selectSource: true, preferences: true, setup: false, expected: { inheritFromGameId: 'g-1' } },
    { selectSource: true, preferences: false, setup: true, expected: { inheritSetupFromGameId: 'g-1' } },
    { selectSource: true, preferences: true, setup: true, expected: { inheritFromGameId: 'g-1', inheritSetupFromGameId: 'g-1' } },
  ]) {
    const env = await bootUiPlugin();
    try {
      const newStoryMain = env.registeredSlots
        .get('main')!
        .find((m) => m.options.key === 'tarven-new-story')!;
      const tree = env.harness.mount(newStoryMain.component, {});
      await flushAsync();
      tree.rerender();

      assert.ok(tree.findAll((n) => n.props.role === 'dialog')[0]);
      if (choice.selectSource) {
        tree.findByTestId('tarven-inherit-select')!.props.onChange({ target: { value: 'g-1' } });
        const [preferences, setup] = tree.findAll((n) => n.props.type === 'checkbox');
        assert.equal(preferences!.props.checked, true);
        assert.equal(setup!.props.checked, false);
        preferences!.props.onChange({ target: { checked: choice.preferences } });
        setup!.props.onChange({ target: { checked: choice.setup } });
      }
      tree.findButton('开启新篇')!.props.onClick();
      await flushAsync();

      const startCall = env.rpcCalls.find((c) => c.method === 'gamesCoCreateStart');
      assert.deepEqual(JSON.parse(JSON.stringify(startCall?.input)), choice.expected);
      assert.equal(env.sentPrompts.at(-1)?.text, '开启新篇');
      tree.unmount();
    } finally {
      env.disposeAll();
    }
  }
});

test('ConsultationCard hides private fields and ConsultationComposer submits accept/retry/reject with optional preference', async () => {
  const pendingRow: ConsultationReviewRow = {
    id: 'rev-1',
    gameId: 'g-1',
    sessionId: 'sess-play',
    callId: 'call-char-1',
    tool: 'design_character',
    version: 1,
    status: 'pending',
    output: {
      name: '莉赛尔',
      gender: '女',
      ageRange: '二十出头',
      personality: '条理分明，说话干脆',
      appearance: '浅麻色短发，眼角带一点晒斑',
      usualAttire: '浆洗发白的麻布衬衫配深蓝工装背带裤',
      dailyIdentity: '港务局年轻记录员',
      content: '',
      // Ensure any extra leaked property on wire is never rendered
      ...({ candidateKeywords: ['PRIVATE_KW'], rationale: 'SECRET_RATIONALE' } as any),
    },
    history: [],
  };

  const env = await bootUiPlugin({
    rpcHandlers: {
      consultationsState: () => [pendingRow],
    },
  });
  try {
    const cardSlot = env.registeredSlots
      .get('tool.call.toolview')!
      .find((t) => t.options.key === 'design_character')!;
    const cardTree = env.harness.mount(cardSlot.component, {
      sessionId: 'sess-play',
      block: { callId: 'call-char-1', name: 'design_character', phase: 'start' },
    });
    await flushAsync();
    cardTree.rerender();

    const cardText = cardTree.text();
    assert.match(cardText, /莉赛尔/);
    assert.match(cardText, /二十出头/);
    assert.match(cardText, /港务局年轻记录员/);
    assert.match(cardText, /深蓝工装背带裤/);
    assert.equal(cardText.includes('PRIVATE_KW'), false);
    assert.equal(cardText.includes('SECRET_RATIONALE'), false);

    // Pending review interaction was published to uiSession
    const pendingInteraction = env.publishedInteractions.get('sess-play');
    assert.equal(pendingInteraction?.kind, 'tarven-review');

    const composerSlot = env.registeredSlots.get('conversation.composer')![0]!;
    const matched = composerSlot.options.select({ pendingInteraction });
    assert.ok(matched);

    const compTree = env.harness.mount(composerSlot.component, {
      sessionId: 'sess-play',
      matched,
    });
    const prefInput = compTree.findByTestId('tarven-consultation-optional-input')!;
    prefInput.props.onChange({ target: { value: '外套颜色换成深海蓝' } });
    compTree.findButton('重试')!.props.onClick();
    await flushAsync();

    const decideCall = env.rpcCalls.find((c) => c.method === 'consultationsDecide');
    assert.ok(decideCall);
    assert.equal(decideCall!.input.action, 'retry');
    assert.equal(decideCall!.input.preference, '外套颜色换成深海蓝');

    cardTree.unmount();
    compTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('MessageActions, DockBar & ChapterSetupView cover turn feedback modals, undo draft restore, regenerate, and episode launch', async () => {
  const env = await bootUiPlugin();
  try {
    // 1. DockBar has no checklists or quick replies, and triggers `chaptersEnd`
    const dockSlot = env.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    dockTree.rerender();
    assert.match(dockTree.text(), /《第 2 章 阁楼旧信》 · 第 2 幕/);
    assert.equal(dockTree.text().includes('待聊'), false);
    dockTree.findButton('结束章节')!.props.onClick();
    await flushAsync();
    assert.ok(env.rpcCalls.some((c) => c.method === 'chaptersEnd'));
    assert.ok(env.openedSessions.includes('sess-summary'));

    // 2. MessageActions on older turn: ONLY 情节感受 & 文笔感受 (NO undo/regenerate)
    const actionsSlot = env.registeredSlots.get('conversation.chat.assistant-actions')![0]!;
    const olderTree = env.harness.mount(actionsSlot.component, {
      sessionId: 'sess-play',
      messageId: 'msg-older',
    });
    assert.ok(olderTree.findButton('情节感受'));
    assert.ok(olderTree.findButton('文笔感受'));
    for (const label of ['情节感受', '文笔感受']) {
      const button = olderTree.findButton(label)!;
      assert.equal(button.props['aria-label'], label);
      assert.equal(button.props.className, 'tv-message-action');
      assert.equal(olderTree.text().includes(label), false, 'closed actions have no visible labels');
    }
    assert.equal(olderTree.findButton('撤回上一次操作'), undefined);
    assert.equal(olderTree.findButton('按反馈重新生成'), undefined);

    // Open plot feedback modal & submit with optional input
    olderTree.findButton('情节感受')!.props.onClick();
    olderTree.findButton('很吸引我')!.props.onClick();
    olderTree.findByTestId('tarven-plot-optional-input')!.props.onChange({
      target: { value: '阁楼发现旧信的节奏刚好' },
    });
    olderTree.findButton('提交感受')!.props.onClick();
    await flushAsync();
    const plotFb = env.rpcCalls.find(
      (c) => c.method === 'feedback' && c.input.uiEntry === 'message_plot',
    );
    assert.equal(plotFb?.input.freeText, '阁楼发现旧信的节奏刚好');
    olderTree.unmount();

    // 3. MessageActions on latest turn: undo restores composer draft, regenerate sends domain + reason
    let restoredDraft = '';
    const latestTree = env.harness.mount(actionsSlot.component, {
      sessionId: 'sess-play',
      messageId: 'msg-latest',
      inputActions: { setDraft: (txt: string) => { restoredDraft = txt; } },
    });
    assert.equal(latestTree.findAll(n => n.props.className === 'tv-message-action').length, 4);
    assert.equal(latestTree.findAll(n => n.props['data-tooltip']).length, 4);
    latestTree.findButton('撤回上一次操作')!.props.onClick();
    await flushAsync();
    assert.equal(restoredDraft, '推开阁楼木窗看看外面');

    latestTree.findButton('按反馈重新生成')!.props.onClick();
    latestTree.findAll((n) => n.type === 'select')[0]!.props.onChange({
      target: { value: 'writing' },
    });
    latestTree.findByTestId('tarven-regenerate-optional-input')!.props.onChange({
      target: { value: '描写更精炼一些' },
    });
    latestTree.findButton('确认重新生成')!.props.onClick();
    await flushAsync();
    const regenCall = env.rpcCalls.find(
      (c) => c.method === 'sessionEdit' && c.input.action === 'regenerate',
    );
    assert.equal(regenCall?.input.domain, 'writing');
    assert.equal(regenCall?.input.reason, '描写更精炼一些');
    latestTree.unmount();

    // 4. Episode (`单元剧`) setup flow via workspace context menu -> `tarven-chapter-setup`
    const wsMenu = env.registeredMenus.find((m) => m.id === 'tarven.chapters')!;
    const episodeMenuAction = wsMenu
      .resolve({ workspaceId: 'ws-1' })
      .find((a: any) => a.id === 'tarven.new-episode')!;
    episodeMenuAction.run();
    assert.equal(env.selectedPanels.at(-1), 'tarven-chapter-setup');

    const setupSlot = env.registeredSlots
      .get('main')!
      .find((m) => m.options.key === 'tarven-chapter-setup')!;
    const setupTree = env.harness.mount(setupSlot.component, {});
    await flushAsync();
    setupTree.rerender();

    setupTree.findButton('阿瑟')!.props.onClick();
    setupTree.findAll((n) => n.type === 'textarea')[0]!.props.onChange({
      target: { value: '傍晚收摊前喝茶闲聊' },
    });
    setupTree.findButton('开启单元剧')!.props.onClick();
    await flushAsync();
    const epCall = env.rpcCalls.find(
      (c) => c.method === 'chaptersCreate' && c.input.kind === 'episode',
    );
    assert.ok(epCall);
    assert.deepEqual(JSON.parse(JSON.stringify(epCall!.input.characterIds)), ['char-arthur']);
    assert.equal(epCall!.input.locationId, 'scene-shop');
    assert.equal(epCall!.input.opening, '傍晚收摊前喝茶闲聊');

    dockTree.unmount();
    setupTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('Archived mainline DockBar & ChapterSetupView support selecting next-chapter characters with Archive default recommendations (excluding simple subjects)', async () => {
  const archivedDashboard = (): DashboardState => {
    const base = makeSampleDashboard();
    const archivedCh1 = {
      ...base.chapters[0]!,
      status: 'archived' as const,
      nextCharacterIds: ['char-arthur'],
    };
    return {
      ...base,
      cards: [
        ...base.cards,
        {
          id: 'char-mira',
          type: 'character' as const,
          name: '米拉',
          gender: '女',
          affiliations: [],
          content: '# 米拉\n\n草药铺学徒。',
        },
      ],
      chapters: [archivedCh1],
      chapter: archivedCh1,
    };
  };

  const env = await bootUiPlugin({
    rpcHandlers: {
      state: () => archivedDashboard(),
      workspaceState: () => archivedDashboard(),
    },
  });

  try {
    // 1. Mount DockBar on archived mainline chapter (`sess-ch0`) -> click `开启新主线章节`
    const dockSlot = env.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-ch0' });
    await flushAsync();
    dockTree.rerender();

    assert.match(dockTree.text(), /《第 1 章 初来雾港》 · 已归档/);
    const openNextBtn = dockTree.findButton('开启新主线章节')!;
    assert.ok(openNextBtn);
    openNextBtn.props.onClick();
    await flushAsync();
    assert.equal(env.selectedPanels.at(-1), 'tarven-chapter-setup');

    // 2. Mount `TarvenChapterSetupView` in `mainline` mode
    const setupSlot = env.registeredSlots
      .get('main')!
      .find((m) => m.options.key === 'tarven-chapter-setup')!;
    const setupTree = env.harness.mount(setupSlot.component, {});
    await flushAsync();
    setupTree.rerender();

    const setupText = setupTree.text();
    assert.match(setupText, /开启新主线章节 · 《海雾旧书店》/);
    // Full characters `阿瑟（推荐）` and `米拉` are shown; simple subject `面包房婶婶` and protagonist `林深` are NOT shown
    assert.match(setupText, /阿瑟（推荐）/);
    assert.match(setupText, /米拉/);
    assert.equal(setupText.includes('面包房婶婶'), false, 'simple subject must not appear as selectable character');
    assert.equal(setupText.includes('林深'), false, 'protagonist must not appear as selectable character');

    // `阿瑟` is pre-selected by default from `nextCharacterIds`, while `米拉` is unselected
    const arthurChip = setupTree.findButton('阿瑟（推荐）')!;
    const miraChip = setupTree.findButton('米拉')!;
    assert.equal(arthurChip.props['aria-pressed'], true);
    assert.equal(miraChip.props['aria-pressed'], false);

    // 3. Player can also select `米拉` (or deselect all for 0-character solo mode) and launch next mainline chapter
    miraChip.props.onClick();
    setupTree.rerender();
    assert.equal(setupTree.findButton('米拉')!.props['aria-pressed'], true);

    setupTree.findAll((n) => n.type === 'textarea')[0]!.props.onChange({
      target: { value: '清晨推开书店木门迎客' },
    });
    setupTree.findButton('开启新主线章节')!.props.onClick();
    await flushAsync();

    const mainlineCreate = env.rpcCalls.find(
      (c) => c.method === 'chaptersCreate' && c.input.kind === 'mainline',
    );
    assert.ok(mainlineCreate);
    assert.deepEqual(JSON.parse(JSON.stringify(mainlineCreate!.input.characterIds)), [
      'char-arthur',
      'char-mira',
    ]);
    assert.equal(mainlineCreate!.input.opening, '清晨推开书店木门迎客');

    dockTree.unmount();
    setupTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('ModelSettings renders all model roles, refreshes catalog, and saves staged set/unset ops with expectedRevision', async () => {
  const env = await bootUiPlugin();
  try {
    const bundleConfigSlot = env.registeredSlots.get('plugins.bundle.config')![0]!;

    // Summary mode
    const summaryTree = env.harness.mount(bundleConfigSlot.component, { view: 'summary' });
    assert.match(summaryTree.text(), /共创、叙事、整理/);
    summaryTree.unmount();

    // Page mode
    const pageTree = env.harness.mount(bundleConfigSlot.component, { view: 'page' });
    await flushAsync();
    pageTree.rerender();

    const pageText = pageTree.text();
    assert.match(pageText, /SFW·AI助手/);
    assert.match(pageText, /全年龄：SFW·AI助手、SFW·搭子。成人向：NSFW·AI助手、NSFW·成熟姐姐。/);
    assert.equal(MODEL_ROLES.direction, '剧情走向设计师');
    assert.equal(MODEL_ROLES.decision, '决策判定模型');
    assert.equal('wishAssistant' in MODEL_ROLES, false);
    assert.equal((TARVEN_RPC_METHODS as readonly string[]).includes('wishAssistantOpen'), false);
    assert.equal((TARVEN_RPC_METHODS as readonly string[]).includes('wishAssistantConfirm'), false);
    assert.equal((TARVEN_RPC_METHODS as readonly string[]).includes('flowWishSubmit'), true);

    const rows = pageTree.findAll((n) => Boolean(n.props['data-role']));
    assert.equal(rows.length, Object.keys(MODEL_ROLES).length);
    assert.ok(rows.some((row) => row.props['data-role'] === 'direction'));
    assert.ok(rows.some((row) => row.props['data-role'] === 'decision'));
    assert.equal(rows.some((row) => row.props['data-role'] === 'wishAssistant'), false);
    assert.match(pageText, /剧情走向设计师/);
    assert.match(pageText, /决策判定模型/);
    assert.doesNotMatch(pageText, /CHAPTER_DIRECTION\.md|CHANNEL_STATE\.json|ARC_LEDGER\.md|FLOW\.md|PROFILE\.md/);

    // Open `coCreation` role dropdown and pick `deepseek-reasoner`
    const coCreationRow = rows.find((r) => r.props['data-role'] === 'coCreation')!;
    const triggerBtn = env.harness
      .mount(() => coCreationRow, {})
      .findAll((n) => n.type === 'button')[0]!;
    triggerBtn.props.onClick();
    pageTree.rerender();

    const r1Item = pageTree.findButton('DeepSeek R1')!;
    r1Item.props.onClick();

    // Open `story` role dropdown (currently overridden) and reset to `沿用默认`
    const storyRow = pageTree.findAll((n) => n.props['data-role'] === 'story')[0]!;
    const storyTrigger = env.harness
      .mount(() => storyRow, {})
      .findAll((n) => n.type === 'button')[0]!;
    storyTrigger.props.onClick();
    pageTree.rerender();

    const inheritItems = pageTree.findAll(
      (n) => n.props.role === 'menuitem' && String(n.props.children).includes('沿用默认'),
    );
    inheritItems[0]!.props.onClick();

    // Save settings
    const saveBtn = pageTree.findByTestId('settings-save-btn')!;
    assert.equal(saveBtn.props.disabled, false);
    saveBtn.props.onClick();
    await flushAsync();

    assert.equal(env.configMutations.length, 1);
    assert.equal(env.configMutations[0]!.expectedRevision, 7);
    assert.deepEqual(JSON.parse(JSON.stringify(env.configMutations[0]!.ops)), [
      {
        op: 'set',
        path: ['models', 'coCreation'],
        value: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      },
      {
        op: 'unset',
        path: ['models', 'story'],
      },
    ]);

    pageTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('ModelSettings shows the story preset above the model list and saves the chosen value', async () => {
  const env = await bootUiPlugin({
    configSnapshot: {
      status: 'ready',
      writable: true,
      revision: 4,
      user: { storyPreset: 'NSFW·成熟姐姐', models: {} },
      value: {},
    },
  });
  try {
    const slot = env.registeredSlots.get('plugins.bundle.config')![0]!;
    const summary = env.harness.mount(slot.component, { view: 'summary' });
    assert.match(summary.text(), /叙述预设也在此页选择/);
    summary.unmount();

    const page = env.harness.mount(slot.component, { view: 'page' });
    await flushAsync();
    page.rerender();

    assert.match(page.text(), /叙述预设/);
    assert.match(page.text(), /成人向：NSFW·AI助手、NSFW·成熟姐姐/);
    const presetRow = page.findByTestId('tarven-story-preset')!;
    const trigger = env.harness.mount(() => presetRow, {}).findAll((node) => node.type === 'button')[0]!;
    assert.equal([trigger.props.children].flat().join(''), 'NSFW·成熟姐姐');
    trigger.props.onClick();
    page.rerender();

    const nsfwAiHelper = page.findAll(
      (node) => node.props.role === 'menuitem' && node.props.children === 'NSFW·AI助手',
    )[0]!;
    nsfwAiHelper.props.onClick();
    page.rerender();

    const save = page.findByTestId('settings-save-btn')!;
    assert.equal(save.props.disabled, false);
    save.props.onClick();
    await flushAsync();

    assert.equal(env.configMutations.length, 1);
    assert.equal(env.configMutations[0]!.expectedRevision, 4);
    assert.deepEqual(JSON.parse(JSON.stringify(env.configMutations[0]!.ops)), [
      { op: 'set', path: ['storyPreset'], value: 'NSFW·AI助手' },
    ]);
    page.unmount();
  } finally {
    env.disposeAll();
  }
});

test('Regression: Client bundle activates cleanly inside real @deepseek-ai/cordis Context with isolated remote.tarven Service', async () => {
  const code = await compileClientBundleInMemory();
  const harness = createReactTestHarness();
  const zodReal = await import('zod');

  const loaderBox: {
    reg: { id: string; factory: (req: (id: string) => unknown) => any } | null;
  } = { reg: null };
  const sandbox = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(reg: any) {
          loaderBox.reg = reg;
        },
      },
    },
    document: {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', remove() {} }),
      head: { appendChild() {} },
    },
    localStorage: {
      setItem() {},
      getItem: () => null,
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1 as any,
    clearInterval: () => {},
    structuredClone,
    URL,
    console,
  });

  vm.runInContext(code, sandbox);
  assert.ok(loaderBox.reg, 'client bundle must register with __ModuleLoader__.load');

  const pluginModule = loaderBox.reg.factory((specifier: string) => {
    if (specifier === 'react') return harness.ReactMock;
    if (specifier === 'react/jsx-runtime') return harness.JsxRuntimeMock;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return harness.PrimitivesMock;
    if (specifier === 'zod') return zodReal;
    throw new Error(`Unexpected external require: ${specifier}`);
  });

  const root = new Context();
  const registeredSlotKeys: string[] = [];

  // Provide real Cordis services matching DSH WebUI client runtime, including `remote.$mount`
  // installing `remote.tarven` as a separate traced Cordis Service via `ctx.mixin('remote', ['tarven'])`.
  class MockRemoteService extends Service {
    constructor(ownerCtx: Context) {
      super(ownerCtx, 'remote');
    }
    async $mount(contribution: any) {
      const methods: Record<string, () => Promise<any>> = {};
      for (const desc of contribution.descriptors ?? []) {
        methods[desc.method] = async () => ({ ok: true, value: [] });
      }
      const subFiber = this.ctx.plugin((nsCtx: Context) => {
        nsCtx.provide('remote.tarven', methods);
      });
      await subFiber;
      return async () => {
        await subFiber.dispose();
      };
    }
  }

  await root.plugin((pCtx: Context) => {
    new MockRemoteService(pCtx);
    pCtx.provide('remote.session', {
      modelCatalog: async () => ({ ok: true, value: { groups: [], failures: [] } }),
    });
    pCtx.provide('uiSession', {
      registerPendingInteraction: () => () => () => {},
    });
    pCtx.provide('slots', {
      inject: (_name: string, fn: () => any) => fn(),
      register: (opts: any) => {
        registeredSlotKeys.push(`${opts.name}:${opts.id ?? opts.key ?? 'chain'}`);
        return () => {};
      },
    });
    pCtx.provide('uiConversation', {
      events: { register: () => () => {} },
      views: { register: () => () => {} },
      binding: () => ({ activate: () => {} }),
    });
    pCtx.provide('layout', { selectPanel: () => {} });
    pCtx.provide('sessions', { create: async () => 's-1', binding: () => undefined });
    pCtx.provide('workspaces', {});
    pCtx.provide('uiWorkspace', { openSession: () => {} });
    pCtx.provide('contextMenus', { register: () => () => {} });
    pCtx.provide('configForms', {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {} }),
        subscribe: () => () => {},
        mutate: async () => true,
      }),
    });
  });

  // Verify real Cordis throws if outer plugin tries `ctx.remote.tarven` without `inject: ['remote.tarven']`
  const fiber = root.plugin(pluginModule);
  await fiber;
  await flushAsync();

  assert.ok(registeredSlotKeys.includes('sidebar.panellist:tarven-new-story'));
  assert.ok(registeredSlotKeys.includes('conversation.view:tarven-codex'));
  assert.ok(registeredSlotKeys.includes('conversation.view:tarven-timeline'));
  assert.ok(registeredSlotKeys.includes('conversation.view:tarven-preferences'));
  assert.ok(registeredSlotKeys.includes('plugins.bundle.config:dsh-tarven-plugin'));

  await fiber.dispose();
  await root.fiber.dispose();

  // Also verify package.json dsh.client.inject lists only real DSH client packages (not static-only libraries)
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const clientInject: string[] = pkg.dsh?.client?.inject ?? [];
  assert.equal(clientInject.includes('@deepseek-ai/dsh-client-ui-slots'), false);
  assert.equal(clientInject.includes('@deepseek-ai/dsh-client-ui-primitives'), false);
  assert.equal(clientInject.includes('@deepseek-ai/dsh-api-gateway'), true);
  assert.equal(clientInject.includes('@deepseek-ai/dsh-client-ui-renderer'), true);
});

test('ConsultationComposer & store publish PendingReviewInteraction immediately on status: "generating", disable/gray-out all approval buttons before proposal arrives and during retry, and enable once "pending"', async () => {
  let currentRows: ConsultationReviewRow[] = [
    {
      id: 'rev-gen-1',
      gameId: 'g-1',
      sessionId: 'sess-play',
      callId: 'call-char-gen',
      tool: 'design_character',
      version: 1,
      status: 'generating',
      output: null,
      history: [],
    },
  ];
  let decideGate = Promise.withResolvers<ConsultationReviewRow>();

  const env = await bootUiPlugin({
    rpcHandlers: {
      consultationsState: () => currentRows,
      consultationsDecide: () => decideGate.promise,
    },
  });

  try {
    // Mount DockBar to trigger initial consultation sync for `sess-play`
    const dockSlot = env.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-play' });
    await flushAsync();

    // 1. Initial `status: 'generating'`: PendingReviewInteraction is published immediately!
    const initialInteraction = env.publishedInteractions.get('sess-play');
    assert.ok(initialInteraction, 'PendingReviewInteraction must be published during generating');
    assert.equal(initialInteraction.kind, 'tarven-review');
    assert.equal(initialInteraction.review.status, 'generating');

    // Mount ConsultationCard & ConsultationComposer while `status === 'generating'`
    const cardSlot = env.registeredSlots
      .get('tool.call.toolview')!
      .find((t) => t.options.key === 'design_character')!;
    const cardTree = env.harness.mount(cardSlot.component, {
      sessionId: 'sess-play',
      block: { callId: 'call-char-gen', name: 'design_character', phase: 'start' },
    });

    const composerSlot = env.registeredSlots.get('conversation.composer')![0]!;
    const compTree = env.harness.mount(composerSlot.component, {
      sessionId: 'sess-play',
      matched: composerSlot.options.select({ pendingInteraction: initialInteraction }),
    });
    await flushAsync();
    cardTree.rerender();
    compTree.rerender();

    assert.match(cardTree.text(), /正在生成候选设定/);
    assert.match(compTree.text(), /正在生成候选设定，请稍候/);
    assert.ok(compTree.findByTestId('tarven-consultation-generating-hint'));

    // All three approval buttons (`拒绝`, `重试`, `接受`) MUST be disabled and carry `.tv-approval-btn`
    for (const label of ['拒绝', '重试', '接受']) {
      const btn = compTree.findButton(label);
      assert.ok(btn, `expected approval button ${label}`);
      assert.equal(btn!.props.disabled, true, `${label} must be disabled while generating`);
      assert.match(String(btn!.props.className ?? ''), /tv-approval-btn/);
      // Clicking while disabled must NOT invoke consultationsDecide
      btn!.props.onClick?.();
    }
    assert.equal(env.rpcCalls.some((c) => c.method === 'consultationsDecide'), false);

    // Defensive check: even if status is `'pending'` while `output === null`, buttons remain disabled
    currentRows = [{ ...currentRows[0]!, status: 'pending', output: null }];
    cardTree.unmount();
    const cardTreeNullPending = env.harness.mount(cardSlot.component, {
      sessionId: 'sess-play',
      block: { callId: 'call-char-gen', name: 'design_character', phase: 'start' },
    });
    await flushAsync();
    compTree.rerender();
    for (const label of ['拒绝', '重试', '接受']) {
      assert.equal(compTree.findButton(label)!.props.disabled, true);
    }

    // 2. Designer finishes writing PROPOSAL.md -> transitions to `status: 'pending'` with payload
    const v1Output = {
      name: '温蒂',
      gender: '女',
      ageRange: '十九岁左右',
      personality: '细心温和',
      appearance: '微卷栗色长发，鼻梁架着细框眼镜',
      usualAttire: '粗织羊毛披肩配厚实帆布工装裙',
      dailyIdentity: '灯塔守望学徒',
      content: '',
    };
    currentRows = [{ ...currentRows[0]!, status: 'pending', output: v1Output }];
    cardTreeNullPending.unmount();
    const cardTreeReady = env.harness.mount(cardSlot.component, {
      sessionId: 'sess-play',
      block: { callId: 'call-char-gen', name: 'design_character', phase: 'start' },
    });
    await flushAsync();
    compTree.rerender();

    assert.equal(env.publishedInteractions.get('sess-play')?.review.status, 'pending');
    assert.equal(compTree.findByTestId('tarven-consultation-generating-hint'), undefined);
    for (const label of ['拒绝', '重试', '接受']) {
      assert.equal(compTree.findButton(label)!.props.disabled, false, `${label} must enable once pending`);
    }

    // 3. Player clicks `重试` with optional preference -> immediately transitions to `generating` & disables buttons
    const prefArea = compTree.findByTestId('tarven-consultation-optional-input')!;
    prefArea.props.onChange({ target: { value: '披肩改成深灰色' } });
    compTree.findButton('重试')!.props.onClick();
    compTree.rerender();

    assert.equal(env.publishedInteractions.get('sess-play')?.review.status, 'generating');
    assert.match(compTree.text(), /正在更新阅读偏好并重新生成候选设定，请稍候/);
    for (const label of ['拒绝', '重试', '接受']) {
      assert.equal(
        compTree.findButton(label)!.props.disabled,
        true,
        `${label} must disable immediately during retry`,
      );
    }

    // Complete retry -> v2 `pending` arrives and buttons re-enable
    const v2Row: ConsultationReviewRow = {
      id: 'rev-gen-1',
      gameId: 'g-1',
      sessionId: 'sess-play',
      callId: 'call-char-gen',
      tool: 'design_character',
      version: 2,
      status: 'pending',
      output: { ...v1Output, appearance: '深灰色粗织羊毛披肩与铜制防风提灯' },
      history: [{ version: 1, output: v1Output, preference: '披肩改成深灰色' }],
    };
    currentRows = [v2Row];
    decideGate.resolve(v2Row);
    await flushAsync();
    compTree.rerender();

    assert.match(compTree.text(), /第 2 版/);
    assert.equal(compTree.findByTestId('tarven-consultation-generating-hint'), undefined);
    for (const label of ['拒绝', '重试', '接受']) {
      assert.equal(compTree.findButton(label)!.props.disabled, false, `${label} must re-enable after v2 ready`);
    }

    dockTree.unmount();
    cardTreeReady.unmount();
    compTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('TarvenUiController prioritizes pending review over generating sibling and ConsultationComposer displays target name & queue badge for concurrent reviews', async () => {
  const rows: ConsultationReviewRow[] = [
    {
      id: 'rev-char-a',
      gameId: 'g-1',
      sessionId: 'sess-play',
      callId: 'call-char-a',
      tool: 'design_character',
      version: 1,
      status: 'generating',
      output: null,
      history: [],
    },
    {
      id: 'rev-char-b',
      gameId: 'g-1',
      sessionId: 'sess-play',
      callId: 'call-char-b',
      tool: 'design_character',
      version: 1,
      status: 'pending',
      output: {
        name: '赫拉',
        gender: '女',
        ageRange: '二十五六岁',
        personality: '- 冷静直接',
        appearance: '- 深棕长发',
        usualAttire: '- 暗红斗篷',
        dailyIdentity: '- 边境驿站书记员',
        content: '',
      } as any,
      history: [],
    },
  ];

  const env = await bootUiPlugin({
    rpcHandlers: {
      consultationsState: () => rows.map((r) => structuredClone(r)),
    },
  });
  try {
    const dockSlot = env.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    dockTree.rerender();

    // Pending review #2 (`rev-char-b`) must be published ahead of still-generating #1 (`rev-char-a`)
    const published = env.publishedInteractions.get('sess-play');
    assert.ok(published);
    assert.equal(published.review.id, 'rev-char-b');

    const composerSlot = env.registeredSlots.get('conversation.composer')![0]!;
    const compTree = env.harness.mount(composerSlot.component, {
      sessionId: 'sess-play',
      matched: composerSlot.options.select({ pendingInteraction: published }),
    });
    await flushAsync();
    compTree.rerender();

    assert.match(compTree.text(), /确认新登场人物设定：赫拉/);
    assert.match(compTree.text(), /待确认 2 项/);
    assert.equal(compTree.findButton('接受')!.props.disabled, false);

    dockTree.unmount();
    compTree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('DockBar & styles align .tarven-dock with DSH composer card width/radius and define unmistakable grayed-out approval button CSS', async () => {
  const env = await bootUiPlugin();
  try {
    const cssText = env.styleElements.get(STYLE_ID)?.textContent ?? '';
    // Fix #1: `.tarven-dock-container` + `.tarven-dock` match DSH composer width & clearance tokens
    assert.match(cssText, /\.tarven-dock-container\s*\{[\s\S]*?--dsh-composer-side-clearance/);
    assert.match(cssText, /\.tarven-dock,\s*\.tv-dock-bar\s*\{[\s\S]*?--dsh-composer-card-max-width/);
    assert.match(cssText, /\.tarven-dock,\s*\.tv-dock-bar\s*\{[\s\S]*?--dsw-radius-lg/);
    // Fix #2: unmistakable grayed-out disabled approval buttons
    assert.match(cssText, /\.tv-approval-btn:disabled\s*\{[\s\S]*?opacity:\s*0\.45/);
    assert.match(cssText, /\.tv-approval-btn:disabled\s*\{[\s\S]*?cursor:\s*not-allowed/);
    assert.match(cssText, /\.tv-approval-btn:disabled\s*\{[\s\S]*?--dsw-alias-button-primary-dimmed/);

    const dockSlot = env.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    dockTree.rerender();

    const quietDock = dockTree.findByTestId('tarven-quiet-dock');
    assert.ok(quietDock);
    assert.match(String(quietDock!.props.className ?? ''), /\btarven-dock\b/);
    assert.equal(dockTree.root()?.props.className, 'tarven-dock-container');
    dockTree.unmount();
  } finally {
    env.disposeAll();
  }

  // Archived episode with no errors renders `null` (no empty wrapper adding phantom gap in composerStack)
  const archivedEpDash = makeSampleDashboard({
    chapter: {
      id: 'ch-ep-done',
      number: 3,
      kind: 'episode',
      title: '单元剧 雨夜修表',
      status: 'archived',
      revision: 2,
      sessionId: 'sess-ep-done',
      characterIds: ['char-arthur'],
      locationId: 'scene-shop',
      continuation: '',
      events: [],
    },
  });
  const emptyDockEnv = await bootUiPlugin({
    rpcHandlers: { state: () => archivedEpDash },
  });
  try {
    const dockSlot = emptyDockEnv.registeredSlots.get('conversation.input.dock')![0]!;
    const dockTree = emptyDockEnv.harness.mount(dockSlot.component, { sessionId: 'sess-ep-done' });
    await flushAsync();
    dockTree.rerender();
    assert.equal(dockTree.root(), null);
    dockTree.unmount();
  } finally {
    emptyDockEnv.disposeAll();
  }
});

test('ModelSettings saves models through the real EsTarven settings form with legacy tone settings', async () => {
  cachedBundleCode = null;

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const req = createRequire(import.meta.url);
  const dshCliPkgPath = fs.realpathSync(req.resolve('@deepseek-ai/dsh/package.json'));
  const dshRepoRoot = path.resolve(path.dirname(dshCliPkgPath), '../..');

  const appBoot: any = await import(
    pathToFileURL(path.join(dshRepoRoot, 'packages/boot/app-boot/lib/index.js')).href
  );
  const { default: ConfigEditor } = await import(
    pathToFileURL(path.join(dshRepoRoot, 'packages/boot/config-editor/lib/index.js')).href
  );
  const { default: SettingsForms } = await import(
    pathToFileURL(path.join(dshRepoRoot, 'packages/settings/settings/lib/index.js')).href
  );

  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-model-save-e2e-')));
  const prevWsEnv = process.env.TARVEN_WORKSPACE_DIR;
  const prevCapsEnv = process.env.TARVEN_PERSONA_CAPS_DIR;

  const bootMinimalProfile = async (extraOverlays: any[] = []) => {
    const profilePaths = resolveDshProfile(repoRoot, {
      DSH_HOME: tmpHome,
      TARVEN_PROFILE: extraOverlays.length > 0 ? 'ShadowedProfile' : 'EsTarven',
    });
    setupDshProfile(profilePaths);

    process.env.TARVEN_WORKSPACE_DIR = profilePaths.workspaceDir;
    process.env.TARVEN_PERSONA_CAPS_DIR = profilePaths.personaCapsDirectory;

    fs.writeFileSync(path.join(tmpHome, 'package.json'), JSON.stringify({ name: 'test-dsh-install' }));

    // Minimal host base bundle providing `config-editor`, `settings`, and runtime patch targets,
    // composed with the real `cordis.patch.yml` parsed directly from `repoRoot` (including `!!js` tags).
    const realPluginPatches = appBoot.loadOverlayPatches('dsh', path.join(repoRoot, 'cordis.patch.yml'));
    const mappedPluginInserts = (realPluginPatches[0]?.insert ?? []).map((entry: any) => ({
      ...entry,
      name: entry.id === 'dsh-tarven-plugin' ? 'cordis:tarven' : 'cordis:noop',
    }));

    const baseBundleDir = path.join(profilePaths.profileDir, 'node_modules', 'test-dsh-base');
    fs.mkdirSync(baseBundleDir, { recursive: true });
    fs.writeFileSync(
      path.join(baseBundleDir, 'package.json'),
      JSON.stringify({
        name: 'test-dsh-base',
        version: '1.0.0',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );
    const realTarvenEntry = mappedPluginInserts.find((e: any) => e.id === 'dsh-tarven-plugin')!;
    const rawPatchYaml = fs.readFileSync(path.join(repoRoot, 'cordis.patch.yml'), 'utf-8');
    const tarvenBlockIdx = rawPatchYaml.indexOf('    - id: dsh-tarven-plugin');
    assert.ok(tarvenBlockIdx >= 0, 'cordis.patch.yml must declare dsh-tarven-plugin');
    const tarvenYamlSnippet = rawPatchYaml
      .slice(tarvenBlockIdx)
      .replace('name: dsh-tarven-plugin', 'name: cordis:tarven');
    assert.ok(realTarvenEntry.config?.workspaceDirectory, 'cordis.patch.yml must provide workspaceDirectory');
    assert.ok(realTarvenEntry.config?.personaCapsDirectory, 'cordis.patch.yml must provide personaCapsDirectory');

    fs.writeFileSync(
      path.join(baseBundleDir, 'cordis.patch.yml'),
      [
        '- insert:',
        '    - id: config-editor',
        '      name: cordis:editor',
        '    - id: settings',
        '      name: cordis:settings',
        '    - id: storage-json',
        '      name: cordis:noop',
        '    - id: session-persistence-jsonl',
        '      name: cordis:noop',
        '    - id: working-directory',
        '      name: cordis:noop',
        tarvenYamlSnippet,
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(profilePaths.profileDir, 'package.json'),
      JSON.stringify({
        name: `dsh-profile-${profilePaths.profileName}`,
        private: true,
        version: '1.0.0',
        type: 'module',
        dsh: { profile: { bundles: ['test-dsh-base'] } },
      }),
    );
    fs.writeFileSync(path.join(profilePaths.profileDir, 'cordis.yml'), '[]\n');
    if (extraOverlays.length === 0) {
      fs.writeFileSync(
        path.join(profilePaths.profileDir, 'cordis.patch.yml'),
        tarvenYamlSnippet.replace(/^ {4}/gm, '').trimEnd() +
          '\n    tones:\n      coCreation: gentle-older-sister\n      story: teahouse-storyteller\n    coCreationScene: qq-chat\n',
      );
    }

    const runtimeOverlays = [
      ...appBoot.loadOverlayPatches('dsh', profilePaths.runtimePatchPath),
      ...extraOverlays,
    ];
    const profileCtx = {
      name: profilePaths.profileName,
      startedBundles: ['test-dsh-base'],
      dir: profilePaths.profileDir,
      patchPath: path.join(profilePaths.profileDir, 'cordis.patch.yml'),
      installAnchor: path.join(tmpHome, 'package.json'),
      cwd: profilePaths.workspaceDir,
      home: tmpHome,
      overlays: runtimeOverlays,
      telemetryDisabledEnv: undefined,
    };

    let liveConfig: any;
    let mountCount = 0;
    const ctx = await appBoot.boot(
      'dsh',
      path.join(profilePaths.profileDir, 'cordis.yml'),
      appBoot.readProfilePatches('dsh', profileCtx),
      (hostCtx: any) => {
        hostCtx.provide('profileContext', profileCtx);
        hostCtx.provide('appReady', { onReady: (l: () => void) => (l(), () => {}) });
        Object.assign(hostCtx.loader.builtins, {
          editor: ConfigEditor,
          settings: SettingsForms,
          noop: { apply() {} },
          tarven: {
            Config,
            name: 'dsh-tarven-plugin',
            apply(_c: any, cfg: any) {
              mountCount += 1;
              liveConfig = cfg;
            },
          },
        });
      },
    );

    return { ctx, profilePaths, getLiveConfig: () => liveConfig, getMountCount: () => mountCount };
  };

  try {
    // 1. Reproduce exact pre-fix failure when `--patch` overlay shadows `dsh-tarven-plugin`
    const shadowed = await bootMinimalProfile([
      {
        id: 'dsh-tarven-plugin',
        config: {
          workspaceDirectory: path.join(tmpHome, 'ws'),
          personaCapsDirectory: path.join(tmpHome, 'caps'),
        },
      },
    ]);
    try {
      await assert.rejects(
        () =>
          shadowed.ctx.settings.mutate(
            'dsh-tarven-plugin',
            [{ op: 'set', path: ['models', 'story'], value: { provider: 'deepseek-official', model: 'deepseek-chat' } }],
            0,
          ),
        /overridden by a home patch or command-line overlay/,
      );
    } finally {
      await shadowed.ctx.fiber.dispose();
    }

    // 2. Verify fixed `setupDshProfile` + bundle `cordis.patch.yml` + `ModelSettings` UI end-to-end
    const live = await bootMinimalProfile();
    try {
      assert.equal(live.getLiveConfig().workspaceDirectory, live.profilePaths.workspaceDir);
      assert.equal(live.getLiveConfig().personaCapsDirectory, live.profilePaths.personaCapsDirectory);
      assert.equal(live.getMountCount(), 1);

      const listeners = new Set<() => void>();
      let lastMutatePromise: Promise<boolean> = Promise.resolve(true);
      let lastMutationError: unknown;
      const readDescriptor = () =>
        live.ctx.settings
          .describe({ redactSecrets: true })
          .find((d: any) => d.ns === 'dsh-tarven-plugin')!;

      const realBackedForm = {
        getSnapshot() {
          const d = readDescriptor();
          return {
            status: 'ready' as const,
            writable: live.ctx.settings.writable,
            revision: d.revision,
            value: d.value,
            base: d.base,
            user: d.user,
          };
        },
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        mutate(ops: any[], expectedRevision?: number) {
          const p = (async () => {
            try {
              // The real RPC decodes the browser's operations into host objects.
              const hostOps = JSON.parse(JSON.stringify(ops));
              await live.ctx.settings.mutate('dsh-tarven-plugin', hostOps, expectedRevision);
              for (const l of listeners) l();
              return true;
            } catch (error) {
              // Mirrors `ConfigFormController.recover`: refresh descriptor on rejection and return false
              lastMutationError = error;
              readDescriptor();
              for (const l of listeners) l();
              return false;
            }
          })();
          lastMutatePromise = p;
          return p;
        },
      };

      const env = await bootUiPlugin({ configForm: realBackedForm });
      try {
        const bundleConfigSlot = env.registeredSlots.get('plugins.bundle.config')![0]!;
        const pageTree = env.harness.mount(bundleConfigSlot.component, { view: 'page' });
        await flushAsync();
        pageTree.rerender();

        assert.deepEqual(readDescriptor().user, {});
        assert.equal(pageTree.findByTestId('tarven-tone-settings'), undefined);
        assert.equal(pageTree.findByTestId('tarven-scene-settings'), undefined);

        const coCreationRow = pageTree.findAll((n) => n.props['data-role'] === 'coCreation')[0]!;
        const modelButton = env.harness.mount(() => coCreationRow, {}).findAll((n) => n.type === 'button')[0]!;
        modelButton.props.onClick();
        pageTree.rerender();
        pageTree.findButton('DeepSeek R1')!.props.onClick();
        pageTree.rerender();

        pageTree.findByTestId('settings-save-btn')!.props.onClick();
        await lastMutatePromise;
        await flushAsync();
        pageTree.rerender();

        const expectedModel = { provider: 'deepseek-official', model: 'deepseek-reasoner' };
        assert.ifError(lastMutationError);
        assert.doesNotMatch(pageTree.text(), /保存配置失败/);
        assert.equal(readDescriptor().revision, 1);
        assert.deepEqual(live.getLiveConfig().models.get().coCreation, expectedModel);
        assert.equal(live.getMountCount(), 1, 'volatile edits must update live without remounting');

        const persistedYaml = fs.readFileSync(
          path.join(live.profilePaths.profileDir, 'cordis.patch.yml'),
          'utf-8',
        );
        assert.match(persistedYaml, /deepseek-reasoner/);
        assert.match(persistedYaml, /!!js/);

        const updatedModelRow = pageTree.findAll((n) => n.props['data-role'] === 'coCreation')[0]!;
        env.harness.mount(() => updatedModelRow, {}).findAll((n) => n.type === 'button')[0]!.props.onClick();
        pageTree.rerender();
        pageTree.findAll(
          (node) => node.props.role === 'menuitem' && node.props.children === '沿用默认',
        )[0]!.props.onClick();
        pageTree.rerender();
        pageTree.findByTestId('settings-save-btn')!.props.onClick();
        await lastMutatePromise;
        await flushAsync();
        pageTree.rerender();

        assert.ifError(lastMutationError);
        assert.doesNotMatch(pageTree.text(), /保存配置失败/);
        assert.equal(readDescriptor().revision, 2);
        assert.equal(live.getLiveConfig().models.get().coCreation?.provider, undefined);
        assert.equal(live.getLiveConfig().models.get().coCreation?.model, undefined);
        assert.equal(live.getLiveConfig().workspaceDirectory, live.profilePaths.workspaceDir);
        assert.equal(live.getMountCount(), 1);

        pageTree.unmount();
      } finally {
        env.disposeAll();
      }
    } finally {
      await live.ctx.fiber.dispose();
    }
  } finally {
    if (prevWsEnv === undefined) delete process.env.TARVEN_WORKSPACE_DIR;
    else process.env.TARVEN_WORKSPACE_DIR = prevWsEnv;
    if (prevCapsEnv === undefined) delete process.env.TARVEN_PERSONA_CAPS_DIR;
    else process.env.TARVEN_PERSONA_CAPS_DIR = prevCapsEnv;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('ModelSettings refreshes stagedRevision after reverted edits or failed save recovery so retry succeeds', async () => {
  let currentRevision = 5;
  let rejectNext = false;
  const seenRevisions: (number | undefined)[] = [];
  const listeners = new Set<() => void>();

  const formMock = {
    getSnapshot: () => ({
      status: 'ready' as const,
      writable: true,
      revision: currentRevision,
      user: { models: {} },
      value: { models: {} },
    }),
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async mutate(_ops: any[], expectedRevision?: number) {
      seenRevisions.push(expectedRevision);
      if (rejectNext) {
        rejectNext = false;
        currentRevision = 12;
        for (const l of listeners) l();
        return false;
      }
      currentRevision += 1;
      for (const l of listeners) l();
      return true;
    },
  };

  const env = await bootUiPlugin({ configForm: formMock });
  try {
    const slot = env.registeredSlots.get('plugins.bundle.config')![0]!;
    const tree = env.harness.mount(slot.component, { view: 'page' });
    await flushAsync();
    tree.rerender();

    const storyModelButton = () => {
      const row = tree.findAll((node) => node.props['data-role'] === 'story')[0]!;
      return env.harness.mount(() => row, {}).findAll((node) => node.type === 'button')[0]!;
    };
    const selectStoryModel = (label: string) => {
      storyModelButton().props.onClick();
      tree.rerender();
      tree.findAll(
        (node) => node.props.role === 'menuitem' && node.props.children === label,
      )[0]!.props.onClick();
      tree.rerender();
    };

    // Revert the pending change before making a new edit against revision 8.
    selectStoryModel('DeepSeek V3');
    selectStoryModel('沿用默认');
    assert.equal(tree.findByTestId('settings-save-btn')!.props.disabled, true);

    currentRevision = 8;
    for (const l of listeners) l();
    tree.rerender();
    selectStoryModel('DeepSeek R1');

    // 2. Simulate first save failing (e.g. concurrent revision bump to `12` recovered by ConfigFormController)
    rejectNext = true;
    tree.findByTestId('settings-save-btn')!.props.onClick();
    await flushAsync();
    tree.rerender();

    assert.equal(seenRevisions[0], 8, 'must capture fresh revision 8 after reverted draft, not stale 5');
    assert.match(tree.text(), /保存配置失败，请刷新后重试。/);
    assert.match(tree.text(), /DeepSeek 官方 \/ DeepSeek R1/);

    // 3. Clicking save again uses recovered revision `12` instead of wedging on `8`
    tree.findByTestId('settings-save-btn')!.props.onClick();
    await flushAsync();
    tree.rerender();

    assert.equal(seenRevisions[1], 12, 'retry must use recovered snapshot revision 12');
    assert.doesNotMatch(tree.text(), /保存配置失败/);

    tree.unmount();
  } finally {
    env.disposeAll();
  }
});

test('FlowWishModal & Toolbar/Dock entry support submitting and replacing chapter wishes while hiding internal flow nodes', async () => {
  let latestActiveWish: {
    wishId: string;
    wish: string;
    status: 'active' | 'completed';
    createdAt: string;
  } | null = null;

  const env = await bootUiPlugin({
    rpcHandlers: {
      state: () => {
        const base = makeSampleDashboard();
        if (!latestActiveWish) return base;
        return {
          ...base,
          activeWish: latestActiveWish,
          chapter: base.chapter ? { ...base.chapter, activeWish: latestActiveWish } : undefined,
        };
      },
      flowWishSubmit: async (input) => {
        latestActiveWish = {
          wishId: 'wish-ui-1',
          wish: input.wish,
          status: 'active',
          createdAt: '2026-11-17T12:00:00.000Z',
        };
        return latestActiveWish;
      },
    },
  });

  try {
    const toolbarSlot = env.registeredSlots.get('conversation.input.left')?.[0];
    assert.ok(toolbarSlot, 'conversation.input.left must register tarven-flow-wish');
    assert.equal(toolbarSlot.options.id, 'tarven-flow-wish');

    const dockSlot = env.registeredSlots.get('conversation.input.dock')?.[0]!;
    const dockTree = env.harness.mount(dockSlot.component, { sessionId: 'sess-play' });
    const toolbarTree = env.harness.mount(toolbarSlot.component, { sessionId: 'sess-play' });
    await flushAsync();
    dockTree.rerender();
    toolbarTree.rerender();

    // 1. Both Toolbar and DockBar show `许下心愿` button on active playing chapter (and no WishAssistant button)
    const toolbarBtn = toolbarTree.findByTestId('tarven-flow-toolbar-btn');
    const dockWishBtn = dockTree.findByTestId('tarven-dock-wish-btn');
    assert.ok(toolbarBtn);
    assert.ok(dockWishBtn);
    assert.match(env.harness.mount(() => toolbarBtn, {}).text(), /许下心愿/);
    assert.doesNotMatch(dockTree.text(), /愿望助手/);
    assert.ok(dockTree.findButton('结束章节'));

    // 2. Click toolbar button -> opens Modal inside toolbarTree (and NOT inside dockTree)
    toolbarBtn.props.onClick();
    toolbarTree.rerender();
    dockTree.rerender();
    assert.equal(toolbarTree.findAll((n) => n.props.role === 'dialog').length, 1);
    assert.equal(dockTree.findAll((n) => n.props.role === 'dialog').length, 0);

    // 3. Type wish and submit -> calls `flowWishSubmit`, refreshes state, closes Modal, updates button label to `修改剧情心愿`
    const wishInput = toolbarTree.findByTestId('tarven-flow-wish-input')!;
    wishInput.props.onChange({
      target: { value: '希望有位远道修钟师带着古董八音盒登场' },
    });
    toolbarTree.rerender();

    const submitBtn = toolbarTree.findByTestId('tarven-flow-wish-submit')!;
    assert.equal(submitBtn.props.disabled, false);
    submitBtn.props.onClick();
    await flushAsync();
    toolbarTree.rerender();
    dockTree.rerender();

    const submitCall = env.rpcCalls.find((c) => c.method === 'flowWishSubmit');
    assert.ok(submitCall);
    assert.deepEqual(JSON.parse(JSON.stringify(submitCall.input)), {
      dshSessionId: 'sess-play',
      wish: '希望有位远道修钟师带着古董八音盒登场',
    });

    // Modal closed after submit completes
    assert.equal(toolbarTree.findAll((n) => n.props.role === 'dialog').length, 0);
    // Button label now reflects active wish (`修改剧情心愿`)
    assert.match(
      env.harness.mount(() => toolbarTree.findByTestId('tarven-flow-toolbar-btn')!, {}).text(),
      /修改剧情心愿/,
    );

    // 4. Open from Dock button -> displays current wish and replacement notice, without leaking filenames/IDs
    dockTree.findByTestId('tarven-dock-wish-btn')!.props.onClick();
    dockTree.rerender();
    assert.equal(dockTree.findAll((n) => n.props.role === 'dialog').length, 1);
    const currentWishBanner = dockTree.findByTestId('tarven-flow-current-wish');
    assert.ok(currentWishBanner);
    const bannerText = env.harness.mount(() => currentWishBanner, {}).text();
    assert.match(bannerText, /希望有位远道修钟师带着古董八音盒登场/);
    assert.match(bannerText, /提交新心愿将直接替换当前未完成的心愿/);
    assert.doesNotMatch(bannerText, /FLOW\.md|FLOW_SUMMARY\.md|node-1|wish-ui-1/);

    dockTree.unmount();
    toolbarTree.unmount();
  } finally {
    env.disposeAll();
  }
});
