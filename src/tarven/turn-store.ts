import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GameMetadata, TurnCheckpoint } from './types.ts';
import type { ProtocolEventStore } from './protocol-store.ts';

/** Message references and Observer evidence; never restores world files. */
export class TurnStore {
  constructor(private root: string, private store: ProtocolEventStore, private getGame: (id: string) => GameMetadata) {}
  private file(gameId: string) {
    // Retain the existing physical storage location without retaining world branches.
    return path.join(this.root, 'games', gameId, 'branches', 'main', '.tarven-checkpoints.json');
  }
  public list(gameId: string): TurnCheckpoint[] {
    const file = this.file(gameId);
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as TurnCheckpoint[];
    } catch {
      return [];
    }
  }

  public save(gameId: string, checkpoints: TurnCheckpoint[]): void {
    const directory = path.dirname(this.file(gameId));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      this.file(gameId),
      JSON.stringify(checkpoints, null, 2),
      'utf-8',
    );
  }

  public record(input: {
    chapterId?: string;
    nativeTurn?: string;
    gameId: string;
    branchId: string;
    turnNumber: number;
    sessionSeq: number;
    userMessageId?: string;
    assistantMessageId: string;
    assistantText: string;
    toolCallIds: string[];
  }): TurnCheckpoint {
    const game = this.getGame(input.gameId);
    const checkpoints = this.list(input.gameId);
    const turnId = `turn-${input.turnNumber}`;
    const contentVersion = `ver-${input.assistantMessageId}`;

    this.store.saveTextSnapshot({
      playerId: game.playerId,
      snapshotId: contentVersion,
      gameId: input.gameId,
      branchId: input.branchId,
      chapterId: input.chapterId,
      turnId,
      messageId: input.assistantMessageId,
      text: input.assistantText,
    });

    this.store.recordExposure({
      playerId: game.playerId,
      domain: 'shared',
      gameId: input.gameId,
      branchId: input.branchId,
      chapterId: input.chapterId,
      turnId,
      messageId: input.assistantMessageId,
      contentVersion,
      contentExcerpt: input.assistantText,
      fullText: input.assistantText,
      status: 'shown',
      target: {
        type: 'story_message',
        id: input.assistantMessageId,
        version: contentVersion,
      },
    });

    const checkpoint: TurnCheckpoint = {
      ...(input.nativeTurn ? { nativeTurn: input.nativeTurn } : {}),
      checkpointId: `cp-${input.gameId}-${input.branchId}-${input.turnNumber}`,
      gameId: input.gameId,
      branchId: input.branchId,
      chapterId: input.chapterId,
      turnId,
      turnNumber: input.turnNumber,
      sessionSeq: input.sessionSeq,
      userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId,
      assistantText: input.nativeTurn ? '' : input.assistantText,
      toolCallIds: input.toolCallIds,
      createdAt: new Date().toISOString(),
    };

    const existingIdx = checkpoints.findIndex((c) => c.turnNumber === input.turnNumber);
    if (existingIdx >= 0) {
      checkpoints[existingIdx] = checkpoint;
    } else {
      checkpoints.push(checkpoint);
    }
    this.save(input.gameId, checkpoints);

    return checkpoint;
  }

}
