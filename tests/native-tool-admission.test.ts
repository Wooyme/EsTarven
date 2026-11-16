import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import { apply } from '../plugins/dsh-tarven-plugin/src/index.ts';
import type { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';

const requireDsh = createRequire(new URL('../../deepseek-harness/packages/core/agent-loop/package.json', import.meta.url));
const { default: LlmRuntime, LlmAdapter, createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
const { default: SessionStore, SessionId } = requireDsh('@deepseek-ai/dsh-session');
const { default: Projections } = requireDsh('@deepseek-ai/dsh-session-projection');
const { default: SystemPrompt } = requireDsh('@deepseek-ai/dsh-system-prompt');
const { default: Tools, defineTool } = requireDsh('@deepseek-ai/dsh-tools');
const NativeExecutor = requireDsh('@deepseek-ai/dsh-tool-executor-native');
const { default: Agents } = requireDsh('@deepseek-ai/dsh-agent');
const { default: AgentLoop } = requireDsh('@deepseek-ai/dsh-agent-loop');

class RequestRecorder extends LlmAdapter {
  requests: any[] = [];
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
  async *stream(request: any) {
    this.requests.push(request);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '已收到。' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已收到。' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

const storyTools = ['design_character', 'consult_scene', 'enter_scene', 'list_chapter_archives',
  'read_chapter_archive', 'read_entity', 'read_subject', 'read_event_logs', 'read_chapter_source'].sort();

test('native first requests admit tools before prompt assembly, including sessions bound after creation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-tool-admission-'));
  const ctx: any = new Context();
  try {
    for (const plugin of [LlmRuntime, SessionStore, Projections, SystemPrompt, Tools, NativeExecutor, Agents])
      await ctx.plugin(plugin);
    await ctx.plugin(AgentLoop, { agents: [] });
    ctx.provide('workspaceRegistry', { initializeDefault: async () => {}, create: async () => ({ id: 'workspace' }) });
    ctx.provide('typert', { register() {} });
    const adapter = new RequestRecorder();
    ctx.llm.registerAdapter(['mock'], adapter);
    ctx.tools.register(defineTool({ name: 'unrelated_tool', description: 'Unrelated host tool', parameters: {},
      output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' }));
    await apply(ctx, { workspaceDirectory: directory, personaCapsDirectory: directory });
    const service: TarvenService = ctx.tarven;
    const createAgent = (id: string) => ctx.agentLoop.create(SessionId(id), { provider: 'mock', model: 'test' });
    const send = async (agent: any) => {
      const before = adapter.requests.length;
      agent.followup(createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }));
      await agent.whenIdle();
      assert.equal(adapter.requests.length, before + 1);
      return adapter.requests.at(-1);
    };
    const names = (request: any) => (request.tools || []).map((tool: any) => tool.name).sort();
    const guide = await createAgent('guide');
    const { game } = await service.gamesCoCreateStart({ skipInitialLlmGreeting: true, dshSessionId: guide.id });
    assert.deepEqual(names(await send(guide)), ['complete_co_creation', 'save_co_creation_draft']);
    await service.gamesCoCreateDraft({ gameId: game.gameId, worldSummary: '公会管理的港口', playerName: '阿舟', protagonistSummary: '信使', openingSummary: '抵达港口' });
    await service.gamesConfirmCoCreation({ gameId: game.gameId });
    const story = await createAgent('story');
    await service.bind({ gameId: game.gameId, dshSessionId: story.id });
    assert.deepEqual(names(await send(story)), storyTools);
    assert.deepEqual(names(await send(story)), storyTools);
    const headers = story.session.snapshotEvents().filter((event: any) => event.type === 'request/header');
    assert.equal(headers.length, 1, 'tools must be present initially, without a second-turn header repair');
    assert.deepEqual(names(headers[0].data.header), storyTools);
    assert.deepEqual(names(await send(guide)), ['complete_co_creation', 'save_co_creation_draft'], 'archived guide stays in its own phase');
    const unbound = await createAgent('unbound');
    const admitted = await ctx.tools.resolve({ agent: unbound, modelSelection: { provider: 'mock', model: 'test' }, signal: new AbortController().signal });
    try { assert.deepEqual(ctx.tools.schemas(unbound, admitted), []); } finally { admitted.dispose(); }
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
