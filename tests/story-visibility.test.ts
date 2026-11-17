import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client';
import {
  storyVisibilityCss,
  storyVisibilityDefinition,
  storyVisibilityView,
  TARVEN_SHELL_TARGET,
  type StoryHiddenRange,
} from '../src/ui/story-visibility.tsx';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
// Exercise the locally linked DSH implementation, without bundling its browser entry in Node.
const conversationSource = '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembler.ts';
const chatSource = '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/';
const { ConversationNodeAssembler } = await import(conversationSource);
const [{ messageDefinition }, { assistantDefinition }, { chatViewDefinition }, { turnTailDefinition }] = await Promise.all([
  import(`${chatSource}message.ts`), import(`${chatSource}assistant.ts`),
  import(`${chatSource}chat-snapshot-builder.ts`), import(`${chatSource}turn-tail.ts`),
]);

function fixture() {
  const entries: any[] = [];
  const event = (type: string, data: any, extra = {}) => {
    const seq = entries.length;
    entries.push({ type: 'event', event: { type, seq, time: seq * 1000, data, ...extra } });
    return seq;
  };
  const user = (text: string, source: any = { kind: 'user' }, surfaceOp: any = 'append') => event('user/message', {
    id: `user-${entries.length}`, role: 'user', content: [{ type: 'text', text }], source,
  }, { surfaceOp });
  const turn = (number: number, prompt: string, reply: string) => {
    event('turn/start', { turn: number });
    event('step/start', { turn: number, step: 1 });
    const from = user(prompt);
    const assistant = event('assistant/message', {
      turn: number, step: 1, stream: [], message: {
        id: `assistant-${number}`, role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' },
        content: [{ type: 'text', text: reply }],
      },
    }, { surfaceOp: 'append' });
    event('step/end', { turn: number, step: 1 });
    event('turn/end', { turn: number, reason: { kind: 'completed' } });
    return { from, assistant };
  };
  const rewind = (from: number, assistant: number) => user('上一轮操作已撤回。',
    { kind: 'tarven-rewind', fromSeq: from }, { op: 'replace', startSeq: from, endSeq: assistant });
  return { entries, event, user, turn, rewind };
}

function assemble(entries: any[], hasMore = false) {
  const assembler = new ConversationNodeAssembler({
    entries: () => [messageDefinition, assistantDefinition, turnTailDefinition, storyVisibilityDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [chatViewDefinition, storyVisibilityView] });
  assembler.replaceWindow(entries, hasMore);
  assembler.activateTarget('chat');
  assembler.activateTarget(TARVEN_SHELL_TARGET);
  assembler.flush();
  return assembler;
}

function read(assembler: any) {
  assembler.flush();
  const chat: ChatSnapshot = assembler.snapshot('chat');
  const ranges: readonly StoryHiddenRange[] = assembler.snapshot(TARVEN_SHELL_TARGET);
  return { chat, ranges, css: storyVisibilityCss('story-session', chat.nodes.values(), ranges) };
}

function rows(assembler: any) {
  const { chat, css } = read(assembler);
  const dom = new JSDOM('<!doctype html><body></body>');
  const { document } = dom.window;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  for (const sessionId of ['story-session', 'other-session']) {
    const root = document.createElement('div');
    root.dataset.conversationSession = sessionId;
    for (const key of chat.order) {
      const row = document.createElement('div');
      row.dataset.chatNodeKey = key;
      root.append(row);
    }
    document.body.append(root);
  }
  const visible = (node: any, sessionId = 'story-session') => {
    const root = document.querySelector(`[data-conversation-session="${sessionId}"]`);
    const row = Array.from(root.children).find((child: any) => child.dataset.chatNodeKey === node.key);
    assert.ok(row, `native row missing: ${node.key}`);
    return dom.window.getComputedStyle(row).display !== 'none';
  };
  return { dom, chat, visible };
}

test('native Chat live regeneration hides old input, reply and footer, preserves previous/new turns and other sessions', () => {
  const f = fixture();
  f.turn(1, 'previous input', 'previous reply');
  const old = f.turn(2, 'redo input', 'old reply');
  const assembler = assemble([...f.entries]);
  const first = rows(assembler);
  const oldNodes = first.chat.nodes.values().filter(n => (n.location.kind === 'step' || n.location.kind === 'turn') && n.location.turn.turn === 2);
  assert.ok(oldNodes.length >= 3);
  assert.ok(oldNodes.every(n => first.visible(n)));
  first.dom.window.close();

  const offset = f.entries.length;
  f.user('已记录本轮重新生成反馈。', { kind: 'tarven-feedback-example' });
  f.rewind(old.from, old.assistant);
  f.user('本次重新生成要求：用第二人称', { kind: 'tarven-regenerate' });
  f.turn(3, 'redo input', 'new reply');
  for (const entry of f.entries.slice(offset)) assembler.append(entry);
  const result = rows(assembler);
  assert.ok(oldNodes.every(n => !result.visible(n)));
  assert.ok(oldNodes.every(n => result.visible(n, 'other-session')));
  const newNodes = result.chat.nodes.values().filter(n => (n.location.kind === 'step' || n.location.kind === 'turn') && n.location.turn.turn === 3);
  assert.ok(newNodes.every(n => result.visible(n)));
  const prior = result.chat.nodes.values().filter(n => (n.location.kind === 'step' || n.location.kind === 'turn') && n.location.turn.turn === 1);
  assert.ok(prior.every(n => result.visible(n)));
  const internal = result.chat.nodes.values().filter((n: any) => n.kind === 'context' && n.data.source.kind.startsWith('tarven-'));
  assert.equal(internal.length, 2);
  assert.ok(internal.every(n => !result.visible(n)));
  result.dom.window.close();
  assert.equal(read(assemble(f.entries)).css, read(assembler).css, 'reopening restores the same hiding');
});

test('repeated undo and older-page prepend recover hiding without modifying the Chat audit snapshot', () => {
  const f = fixture();
  const first = f.turn(1, 'first input', 'first reply');
  const second = f.turn(2, 'second input', 'second reply');
  const page = f.entries.length;
  f.rewind(second.from, second.assistant);
  f.rewind(first.from, first.assistant);
  const partial = assemble(f.entries.slice(page), true);
  assert.equal(read(partial).css, '');
  partial.prepend(f.entries.slice(0, page), false);
  const result = rows(partial);
  assert.ok(result.chat.order.length > 0, 'native history remains intact');
  assert.ok(result.chat.nodes.values().every(n => !result.visible(n)));
  result.dom.window.close();
  assert.equal(read(partial).css, read(assemble(f.entries)).css);
});

test('ordinary compaction and failed regeneration do not withdraw story rows', () => {
  const f = fixture();
  const old = f.turn(1, 'input', 'reply');
  f.user('summary', { kind: 'compact-checkpoint' }, { op: 'replace', startSeq: old.from, endSeq: old.assistant });
  f.user('feedback recorded but observer failed', { kind: 'tarven-feedback-failed' });
  const result = rows(assemble(f.entries));
  for (const node of result.chat.nodes.values()) {
    if (node.kind === 'user' || node.kind === 'assistant-step' || node.kind === 'turn-tail') assert.ok(result.visible(node));
  }
  result.dom.window.close();
});

test('CSS hides wholly withdrawn process groups, preserves mixed groups, and safely quotes keys', () => {
  const key = 'old"\\\n]{}';
  const css = storyVisibilityCss('story-session', [{ key, anchorSeq: 4 } as any], [{ from: 3, to: 8 }]);
  const dom = new JSDOM('<!doctype html><style></style><div data-conversation-session="story-session"></div>');
  const doc = dom.window.document;
  doc.querySelector('style').textContent = css;
  const root = doc.querySelector('div');
  const embedded = doc.createElement('div');
  embedded.dataset.conversationSession = 'embedded-other-session';
  const embeddedRow = doc.createElement('div');
  embeddedRow.dataset.chatNodeKey = key;
  embedded.append(embeddedRow);
  root.append(embedded);
  assert.notEqual(dom.window.getComputedStyle(embeddedRow).display, 'none');
  for (const mixed of [false, true]) {
    const group = doc.createElement('div');
    group.dataset.chatGroupKey = mixed ? 'mixed' : 'withdrawn';
    const old = doc.createElement('div');
    old.dataset.chatNodeKey = key;
    group.append(old);
    if (mixed) {
      const live = doc.createElement('div');
      live.dataset.chatNodeKey = 'live';
      group.append(live);
    }
    root.append(group);
    assert.equal(dom.window.getComputedStyle(old).display, 'none');
    assert.equal(dom.window.getComputedStyle(group).display === 'none', !mixed);
  }
  dom.window.close();
});
