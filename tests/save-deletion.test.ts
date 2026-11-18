import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session';
import { SaveDeletion } from '../src/agents/save-deletion.ts';
import { GameWorkspace } from '../src/agents/workspace.ts';

test('save deletion matches workspace ownership and retries cleanup after partial failure', async () => {
  const root = fs.realpathSync(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(root, 'tarven-delete-save-'));
  const ctx = new Context();
  try {
    const workspace = new GameWorkspace(fixture);
    const gameId = 'target';
    const workspaceId = 'ws-target';
    const bound = SessionId('bound');
    const grouped = SessionId('grouped');
    const child = SessionId('child');
    const observer = SessionId('observer');
    const unrelated = SessionId('unrelated');
    workspace.createGame({ gameId, workspaceId, coCreationSessionId: bound });
    workspace.createGame({ gameId: 'target-other', workspaceId: 'ws-other', coCreationSessionId: unrelated });
    const gameDirectory = workspace.gameDir(gameId);
    const otherDirectory = workspace.gameDir('target-other');
    const header = (id: SessionId, cwd: string, parentSession?: SessionId): SessionHeader => ({
      id, cwd, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false,
      ...(parentSession ? { parentSession, origin: 'subagent' } : {}),
    });
    const live = new Map([[grouped, { header: header(grouped, gameDirectory) }]]);
    const stored = new Map([
      [bound, header(bound, fixture)],
      [grouped, header(grouped, gameDirectory)],
      [child, header(child, fixture, grouped)],
      [observer, header(observer, workspace.observerDir(gameId, 'writing'))],
      [unrelated, header(unrelated, otherDirectory)],
    ]);
    const registrations = new Map([
      [workspaceId, { id: workspaceId, path: gameDirectory, sessionIds: [grouped] }],
      ['ws-other', { id: 'ws-other', path: otherDirectory, sessionIds: [unrelated] }],
    ]);
    const closed: SessionId[] = [];
    let fail = true;
    const mockCtx = ctx as any;
    mockCtx.sessions = { list: () => [...live.values()], get: (id: SessionId) => live.get(id) };
    mockCtx.agents = { async close(id: SessionId) { if (live.delete(id)) closed.push(id); } };
    mockCtx.sessionPersistence = {
      async list() { return [...stored.values()].map(value => ({ header: value })); },
      async delete(id: SessionId) {
        assert.equal(live.has(id), false);
        if (fail && id === child) throw new Error('disk unavailable');
        stored.delete(id);
      },
    };
    mockCtx.workspaceRegistry = {
      get: (id: string) => registrations.get(id),
      list: () => [...registrations.values()],
      async delete(id: string) { return registrations.delete(id); },
      async unpinSession() {},
      async unarchiveSession() {},
    };
    const drained: string[] = [];
    const makeDeletion = () => new SaveDeletion(ctx, workspace, async id => { drained.push(id); });
    const deletion = makeDeletion();
    await assert.rejects(async () => deletion.delete({ gameId, workspaceId: 'ws-other' }), /不匹配/);
    assert.equal(stored.size, 5);

    await assert.rejects(deletion.delete({ workspaceId, gameId }), /disk unavailable/);
    assert.deepEqual(closed, [grouped]);
    assert.equal(workspace.hasGame(gameId), true);
    assert.equal(registrations.has(workspaceId), true);
    assert.throws(() => deletion.assertWritable(gameId), /正在删除/);

    fail = false;
    const resumed = makeDeletion();
    const running = resumed.delete({ gameId, workspaceId });
    assert.equal(resumed.delete({ gameId, workspaceId }), running);
    await running;
    assert.deepEqual(drained, [gameId, gameId]);
    assert.deepEqual([...stored.keys()], [unrelated]);
    assert.deepEqual([...registrations.keys()], ['ws-other']);
    assert.equal(fs.existsSync(gameDirectory), false);
    assert.equal(workspace.hasGame('target-other'), true);
    assert.deepEqual(resumed.pending(), []);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
