import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../plugins/dsh-tarven-plugin/src/archive-agent.ts';

test('archive preset compiles real DSH tool schemas and enforces required change fields', async () => {
  const tools = new Map<string, any>();
  let saved: any;
  apply({
    systemPrompt: { section() {} },
    tools: { register: (tool: any) => tools.set(tool.name, tool) },
    on() {},
    tarven: { readSummarySource: async () => ({ records: [], next: null }),
      saveSummary: async (_agent: any, input: any) => { saved = input; return '已更新'; } },
  });
  assert.deepEqual([...tools.keys()], ['read_chapter_source', 'set_chapter_summary']);
  const tool = tools.get('set_chapter_summary');
  assert.deepEqual(tool.parameters.properties.changes.items.required, ['id', 'type', 'content']);
  await tool.execute({ text: '本章总结', changes: [{ id: 'world', type: 'world', content: '已确认的规则' }] }, { agent: { id: 'summary' } });
  assert.equal(saved.text, '本章总结');
  await assert.rejects(tool.execute({ text: '本章总结', changes: [{ id: 'world', type: 'world' }] }, { agent: { id: 'summary' } }), /content/);
});
