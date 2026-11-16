import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const catalog = {
  default: { provider: 'provider-a', model: 'old-model' },
  groups: [
    { id: 'provider-a', name: '供应商甲', models: [{ id: 'old-model', name: '原模型' }, { id: 'new-model', name: '新模型' }] },
    { id: 'provider/b', name: '供应商乙', models: [{ id: 'new-model', name: '同名模型' }] },
  ], failures: [],
};
async function fixture() {
  const slots = new Map<string, any>(), hooks: any[] = [], effects: any[] = [];
  const subscribers = new Set<() => void>();
  let cursor = 0, plugin: any, accept = true, response: any = { ok: true, value: catalog }, calls = 0;
  const writes: any[] = [];
  const snapshot: any = { status: 'ready', writable: true, revision: 7, value: { models: { story: { provider: 'provider-a', model: 'old-model' } } } };
  const scope = { getSnapshot: () => snapshot, subscribe: (fn: () => void) => { subscribers.add(fn); return () => subscribers.delete(fn); }, mutate: async (ops: any, revision: any) => {
    writes.push({ ops, revision });
    if (accept) {
      for (const op of ops) {
        const route = snapshot.value.models[op.path[1]] ??= {};
        if (op.op === 'set') route[op.path[2]] = op.value; else delete route[op.path[2]];
      }
      snapshot.revision++;
      subscribers.forEach(fn => fn());
    }
    return accept;
  } };
  const react = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children: children.flat(Infinity) }),
    useState: (initial: any) => {
      const index = cursor++;
      hooks[index] ??= { value: initial };
      return [hooks[index].value, (next: any) => { hooks[index].value = typeof next === 'function' ? next(hooks[index].value) : next; }];
    },
    useRef: (initial: any) => { const index = cursor++; return hooks[index] ??= { current: initial }; },
    useEffect: (fn: any, deps: any[]) => {
      const index = cursor++, previous = hooks[index];
      if (previous && deps.every((dep, i) => dep === previous.deps[i])) return;
      hooks[index] = { deps };
      effects.push(() => { previous?.cleanup?.(); hooks[index].cleanup = fn(); });
    },
  };
  vm.runInNewContext(fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: (entry: any) => { plugin = entry.factory((name: string) => name === 'react' ? react : name === '@deepseek-ai/dsh-client-ui-primitives' ? { SettingsForm: 'SettingsForm', Menu: 'Menu', Button: 'Button', IconChevronDownOutlineRegular: 'Chevron' } : {}); } } },
  });
  const ctx: any = { remote: { $mount() {}, session: { modelCatalog: async () => { calls++; if (response instanceof Error) throw response; return response; } } },
    configForms: { get: (name: string) => { assert.equal(name, 'dsh-tarven-plugin'); return scope; } },
    inject: async (deps: string[], callback: any) => { if (deps[0] === 'configForms') { assert.ok(deps.includes('remote.session')); callback(ctx); } },
    slots: { inject: (_: string, callback: any) => callback(), register: (spec: any, component: any) => slots.set(spec.name + ':' + spec.key, component) } };
  await plugin.apply(ctx);
  const render = () => {
    cursor = 0;
    const component = slots.get('plugins.bundle.config:dsh-tarven-plugin');
    assert.equal(typeof component, 'function');
    const node = component({ view: 'page' });
    const tree = node.type(node.props);
    while (effects.length) effects.shift()();
    return tree;
  };
  const menus = (tree: any) => tree.children.filter((node: any) => node?.type === 'section').flatMap((section: any) => section.children.filter((node: any) => node?.type === 'Menu'));
  const menu = (tree: any, role = 'story') => menus(tree).find((node: any) => node.props.anchor.props.id === 'tarven-model-' + role);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  return { slots, render, menus, menu, writes, snapshot, flush, calls: () => calls,
    respond: (next: any) => { response = next; }, refuse: () => { accept = false; },
    refresh: async () => { const button = render().children.find((node: any) => node?.type === 'div').children[0]; await button.props.onClick(); },
  };
}

test('plugin details load one native catalog for all 10 grouped dropdowns and save an exact provider/model pair', async () => {
  const f = await fixture();
  assert.equal(typeof f.slots.get('plugins.row.config:dsh-tarven-plugin#dsh-tarven-plugin'), 'function');
  let tree = f.render();
  assert.equal(tree.type, 'SettingsForm');
  assert.equal(f.menus(tree).length, 10);
  assert.equal(f.calls(), 1);
  await f.flush(); tree = f.render();
  const menu = f.menu(tree);
  assert.equal(menu.props.anchor.children[0], '供应商甲 / 原模型');
  assert.deepEqual(Array.from(menu.props.items.filter((i: any) => i.type === 'label'), (i: any) => i.text), ['供应商甲', '供应商乙']);
  menu.props.onSelect(JSON.stringify(['provider/b', 'new-model']));
  tree = f.render();
  assert.equal(f.menu(tree).props.anchor.children[0], '供应商乙 / 同名模型');
  assert.equal(tree.props.state.dirty, true);
  await tree.props.onSave();
  assert.deepEqual(JSON.parse(JSON.stringify(f.writes)), [{ ops: [
    { op: 'set', path: ['models', 'story', 'provider'], value: 'provider/b' },
    { op: 'set', path: ['models', 'story', 'model'], value: 'new-model' },
  ], revision: 7 }]);
  tree = f.render();
  assert.equal(tree.props.state.dirty, false);
  assert.equal(f.menu(tree).props.anchor.children[0], '供应商乙 / 同名模型');
  assert.equal(tree.children.at(-1).children[0], '模型配置已保存。');
});

test('inherit clears the entire route, and a refused save preserves the staged choice', async () => {
  const f = await fixture(); f.render(); await f.flush();
  f.menu(f.render()).props.onSelect('inherit');
  assert.equal(f.menu(f.render()).props.anchor.children[0], '沿用默认');
  f.refuse(); await f.render().props.onSave();
  assert.deepEqual(JSON.parse(JSON.stringify(f.writes[0].ops)), [
    { op: 'unset', path: ['models', 'story', 'provider'] }, { op: 'unset', path: ['models', 'story', 'model'] },
  ]);
  assert.equal(f.render().props.state.failed, true);
  assert.equal(f.render().props.state.dirty, true);
});

test('catalog errors retry, provider failures stay isolated, and missing saved models remain unchanged', async () => {
  const f = await fixture(); f.respond({ ok: false });
  f.render(); await f.flush();
  assert.ok(f.render().children.find((node: any) => node?.type === 'div').children.some((node: any) => node?.props?.role === 'alert'));
  f.respond({ ok: true, value: { ...catalog, groups: [catalog.groups[1]], failures: [{ id: 'provider-a', name: '供应商甲' }] } });
  await f.refresh();
  const tree = f.render();
  assert.match(f.menu(tree).props.anchor.children[0], /当前不可用/);
  assert.ok(f.menu(tree).props.items.some((item: any) => item.id === JSON.stringify(['provider/b', 'new-model'])));
  assert.equal(tree.props.state.dirty, false);
  assert.equal(f.writes.length, 0);
  assert.ok(tree.children.some((node: any) => node?.children?.[0]?.includes?.('供应商甲')));
  f.respond({ ok: true, value: { ...catalog, groups: [], failures: [] } }); await f.refresh();
  assert.ok(f.render().children.find((node: any) => node?.type === 'div').children.some((node: any) => node?.children?.[0]?.includes?.('暂无可用模型')));
});

test('loading a catalog never modifies legacy model-only routes or accepts stale option ids', async () => {
  const f = await fixture();
  delete f.snapshot.value.models.story.provider;
  f.render(); await f.flush();
  assert.equal(f.menu(f.render()).props.anchor.children[0], '供应商甲 / 原模型');
  f.menu(f.render()).props.onSelect(JSON.stringify(['unknown', 'model']));
  assert.equal(f.render().props.state.dirty, false);
  assert.equal(f.writes.length, 0);
});
