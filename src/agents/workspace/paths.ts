import fs from 'node:fs';
import path from 'node:path';
import { OBSERVER_DOMAINS, type ObserverDomain } from '../../ui/remote.ts';
import { assertSafeIdentifier } from '../../validators/index.ts';

export function assertSafeId(id: string, label = 'ID'): string {
  return assertSafeIdentifier(id, { label, mode: 'path_segment' });
}

export class WorkspacePaths {
  readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    fs.mkdirSync(this.gamesRoot(), { recursive: true });
  }

  gamesRoot(): string {
    return path.join(this.workspaceRoot, 'games');
  }

  gameDir(gameId: string): string {
    return path.join(this.gamesRoot(), assertSafeId(gameId, '游戏 ID'));
  }

  worldDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'world');
  }

  subjectsDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'subjects');
  }

  charactersDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'characters');
  }

  scenesDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'scenes');
  }

  settingsDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'settings');
  }

  chaptersDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'chapters');
  }

  chapterDir(gameId: string, chapterId: string): string {
    return path.join(this.chaptersDir(gameId), assertSafeId(chapterId, '章节 ID'));
  }

  chapterDraftDir(gameId: string, chapterId: string): string {
    return path.join(this.chapterDir(gameId, chapterId), 'draft');
  }

  chapterFlowDir(gameId: string, chapterId: string): string {
    return path.join(this.chapterDir(gameId, chapterId), 'flow');
  }

  stagingDir(gameId: string, reviewId: string): string {
    return path.join(this.gameDir(gameId), '.staging', assertSafeId(reviewId, '审核 ID'));
  }

  playerDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'player');
  }

  observerDir(gameId: string, domain: ObserverDomain): string {
    if (!OBSERVER_DOMAINS.includes(domain)) throw new Error(`未知观察领域：${domain}`);
    return path.join(this.playerDir(gameId), 'observers', domain);
  }

  observerEventsDir(gameId: string): string {
    return path.join(this.playerDir(gameId), 'observer-events');
  }
}
