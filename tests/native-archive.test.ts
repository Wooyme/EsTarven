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
  assert.deepEqual([...tools.keys()], ['read_chapter_source', 'set_chapter_archive']);
  const tool = tools.get('set_chapter_archive');
  assert.deepEqual(tool.parameters.properties.changes.items.required, ['id', 'type']);
  const draft={sourceId:'snapshot',events:[{id:'event',chapterId:'chapter',text:'共同出发',ownerIds:['a','b'],sourceRanges:[{startLine:1,endLine:3}]}],changes:[]};
  await tool.execute(draft,{agent:{id:'summary'}});
  assert.deepEqual(saved,draft);
  await assert.rejects(tool.execute({...draft,events:[{...draft.events[0],sourceRanges:[{startLine:1}]}]},{agent:{id:'summary'}}));
});
