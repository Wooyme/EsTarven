import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session';
import { getOptionalService } from './base.ts';
import { assertSafeId, type GameWorkspace, writeFileAtomic } from './workspace.ts';

interface WorkspaceRegistration {
  readonly id: string;
  readonly path: string;
  readonly sessionIds: readonly SessionId[];
}

interface WorkspaceRegistry {
  get(id: string): WorkspaceRegistration | undefined;
  list(): readonly WorkspaceRegistration[];
  delete(id: string): Promise<boolean>;
  unpinSession(id: SessionId): Promise<void>;
  unarchiveSession(id: SessionId): Promise<void>;
}

interface SessionStorage {
  list(): Promise<readonly { header: SessionHeader }[]>;
  delete?(id: SessionId): Promise<void>;
}

interface DeletionRequest {
  workspaceId: string;
  gameId: string;
}

interface DeletionRecord extends DeletionRequest {
  sessionIds: SessionId[];
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** @mode parallel */
    'workspace/session-stop'(request: { sessionId: SessionId }): Promise<void> | void;
  }
}

export class SaveDeletionError extends Error {}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function canonicalIfPresent(directory: string): string {
  try {
    return fs.realpathSync.native(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return path.resolve(directory);
  }
}

/** Coordinates permanent deletion of one Tavern-owned game and its DSH sessions. */
export class SaveDeletion {
  private readonly records = new Map<string, DeletionRecord>();
  private readonly deleting = new Map<string, Promise<SessionId[]>>();
  private readonly work = new Map<string, Set<Promise<unknown>>>();
  private readonly recordsDirectory: string;

  constructor(
    private readonly ctx: Context,
    private readonly workspace: GameWorkspace,
    private readonly drainObservers: (gameId: string) => Promise<void>,
  ) {
    this.recordsDirectory = path.join(workspace.workspaceRoot, '.save-deletions');
    const directory = fs.lstatSync(this.recordsDirectory, { throwIfNoEntry: false });
    if (!directory) return;
    if (!directory.isDirectory()) throw new Error('存档删除记录目录无效');
    for (const entry of fs.readdirSync(this.recordsDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const record: DeletionRecord = JSON.parse(fs.readFileSync(path.join(this.recordsDirectory, entry.name), 'utf8'));
      if (typeof record?.workspaceId !== 'string' || !record.workspaceId
        || !Array.isArray(record.sessionIds) || record.sessionIds.some(id => typeof id !== 'string' || !id)
        || this.recordPath(record.gameId) !== path.join(this.recordsDirectory, entry.name)) {
        throw new Error('存档删除记录无效');
      }
      this.records.set(record.gameId, record);
    }
  }

  pending(): readonly DeletionRequest[] {
    return [...this.records.values()];
  }

  isDeleting(gameId: string): boolean {
    return this.deleting.has(gameId) || this.records.has(gameId);
  }

  assertWritable(gameId: string): void {
    if (this.isDeleting(gameId)) throw new Error('存档正在删除');
    if (!this.workspace.hasGame(gameId)) throw new Error('找不到该存档');
  }

  async track<T>(gameId: string, operation: () => Promise<T>): Promise<T> {
    this.assertWritable(gameId);
    const pending = this.work.get(gameId) ?? new Set<Promise<unknown>>();
    this.work.set(gameId, pending);
    const task = Promise.resolve().then(() => {
      this.assertWritable(gameId);
      return operation();
    });
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
      if (pending.size === 0) this.work.delete(gameId);
    }
  }

  blocks(header: SessionHeader): boolean {
    for (const gameId of new Set([...this.deleting.keys(), ...this.records.keys()])) {
      const ids = this.records.get(gameId)?.sessionIds;
      if (ids?.includes(header.id) || (header.parentSession && ids?.includes(header.parentSession))) return true;
      if (this.inGameDirectory(gameId, header.cwd)) return true;
    }
    return false;
  }

  delete(request: DeletionRequest): Promise<SessionId[]> {
    const { gameId, workspaceId } = request;
    const registeredId = this.records.get(gameId)?.workspaceId ?? this.workspace.getGame(gameId).workspaceId;
    if (!workspaceId || workspaceId !== registeredId) throw new SaveDeletionError('该工作区与存档不匹配');
    const current = this.deleting.get(gameId);
    if (current) return current;
    const deletion = Promise.resolve()
      .then(() => this.deleteOwnedSave(request))
      .finally(() => { this.deleting.delete(gameId); });
    this.deleting.set(gameId, deletion);
    return deletion;
  }

  private recordPath(gameId: string): string {
    return path.join(this.recordsDirectory, `${assertSafeId(gameId, '游戏 ID')}.json`);
  }

  private inGameDirectory(gameId: string, cwd: string | undefined): boolean {
    if (!cwd) return false;
    const dir = this.workspace.gameDir(gameId);
    if (isWithin(dir, cwd)) return true;
    return isWithin(canonicalIfPresent(dir), canonicalIfPresent(cwd));
  }

  private sessionIds(
    gameId: string,
    rootIds: Iterable<SessionId>,
    headers: readonly SessionHeader[],
  ): Set<SessionId> {
    const ids = new Set(rootIds);
    const children = new Map<SessionId, SessionId[]>();
    for (const header of headers) {
      if (this.inGameDirectory(gameId, header.cwd)) ids.add(header.id);
      if (header.origin !== 'subagent' || !header.parentSession) continue;
      const siblings = children.get(header.parentSession) ?? [];
      siblings.push(header.id);
      children.set(header.parentSession, siblings);
    }
    for (const id of ids) {
      for (const child of children.get(id) ?? []) ids.add(child);
    }
    return ids;
  }

  private boundSessionIds(gameId: string): SessionId[] {
    if (!this.workspace.hasGame(gameId)) return [];
    return [
      this.workspace.getGame(gameId).coCreationSessionId,
      ...this.workspace.listChapters(gameId).flatMap(chapter => [
        chapter.sessionId,
        chapter.summarySessionId,
        this.workspace.readDirectionChannelState(gameId, chapter.id).sessionId,
      ]),
    ].filter((id): id is string => Boolean(id)).map(SessionId);
  }

  private async deleteOwnedSave(request: DeletionRequest): Promise<SessionId[]> {
    const { gameId, workspaceId } = request;
    const workspaces = getOptionalService<WorkspaceRegistry>(this.ctx, 'workspaceRegistry');
    const storage = getOptionalService<SessionStorage>(this.ctx, 'sessionPersistence');
    const sessions = this.ctx.sessions;
    const agents = this.ctx.agents;
    if (!workspaces || !storage?.delete || !agents.close || !sessions?.list) {
      throw new SaveDeletionError('当前 DSH 缺少存档删除能力，请更新本地 DSH 后重试');
    }
    const directory = this.workspace.gameDir(gameId);
    const canonical = path.join(fs.realpathSync.native(this.workspace.gamesRoot()), gameId);
    const existingDirectory = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (existingDirectory && !existingDirectory.isDirectory()) throw new SaveDeletionError('存档目录类型异常');
    const registration = workspaces.get(workspaceId);
    if (registration && registration.path !== canonical) throw new SaveDeletionError('工作区目录与存档不匹配');
    const otherWorkspaces = workspaces.list().filter(entry => entry.id !== workspaceId);
    if (otherWorkspaces.some(entry => isWithin(canonical, entry.path))) {
      throw new SaveDeletionError('存档目录已被其他工作区使用');
    }
    const otherSessionIds = new Set([
      ...otherWorkspaces.flatMap(entry => entry.sessionIds),
      ...this.workspace.listGames().filter(game => game.gameId !== gameId)
        .flatMap(game => this.boundSessionIds(game.gameId)),
    ]);
    const roots = [
      ...(this.records.get(gameId)?.sessionIds ?? []),
      ...(registration?.sessionIds ?? []),
      ...this.boundSessionIds(gameId),
    ];
    const collect = async (known: Iterable<SessionId>) => {
      const stored = await storage.list();
      const ids = this.sessionIds(gameId, known, [
        ...stored.map(entry => entry.header),
        ...sessions.list().map(session => session.header),
      ]);
      if ([...ids].some(id => otherSessionIds.has(id))) {
        throw new SaveDeletionError('存档包含其他工作区正在使用的会话');
      }
      return ids;
    };
    const close = async (ids: Set<SessionId>) => {
      for (const id of ids) {
        await this.ctx.parallel('workspace/session-stop', { sessionId: id });
        await agents.close(id);
        if (sessions.get(id)) throw new SaveDeletionError('存档会话仍在运行，请稍后重试');
      }
    };

    const initialIds = await collect(roots);
    const observers = this.drainObservers(gameId);
    try {
      await close(initialIds);
    } finally {
      await observers;
    }
    await Promise.allSettled(this.work.get(gameId) ?? []);
    const ids = await collect(initialIds);
    await close(ids);

    const record = { ...request, sessionIds: [...ids] };
    writeFileAtomic(this.recordPath(gameId), JSON.stringify(record));
    this.records.set(gameId, record);
    for (const id of ids) {
      await storage.delete(id);
      await workspaces.unpinSession(id);
      await workspaces.unarchiveSession(id);
      this.ctx.emit('api-session/removed', id);
    }
    fs.rmSync(directory, { recursive: true, force: true });
    await workspaces.delete(workspaceId);
    fs.rmSync(this.recordPath(gameId), { force: true });
    this.records.delete(gameId);
    return record.sessionIds;
  }
}
