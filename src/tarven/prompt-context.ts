import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type PromptContextSnapshot } from './types.ts';
import { ObserverManager } from './observers.ts';
import { WorldBranchManager } from './git-world.ts';

export interface PromptCacheMetrics {
  stableSystemPrefixTokens: number;
  dynamicTrailingContextTokens: number;
  prompt_cache_hit_tokens: number;
  prompt_cache_miss_tokens: number;
  cacheHitRatio: number;
  totalTurnsMeasured: number;
  snapshotsHistory: PromptContextSnapshot[];
}

export class PromptContextAssembler {
  private readonly observers: ObserverManager;
  private readonly world: WorldBranchManager;
  private currentVersion = 0;
  private lastHash = '';
  private lastSnapshot: PromptContextSnapshot | null = null;
  private snapshotsHistory: PromptContextSnapshot[] = [];

  private lastStablePrefixHash = '';
  private totalHitTokens = 0;
  private totalMissTokens = 0;
  private totalTurnsMeasured = 0;

  constructor(observers: ObserverManager, world: WorldBranchManager) {
    this.observers = observers;
    this.world = world;
  }

  private estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 3.5));
  }

  private compactBullets(md: string, maxItems = 3): string {
    const bullets = md
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .slice(0, maxItems);
    return bullets.join(' | ');
  }

  public getStableSystemPromptPrefix(): string {
    const agentPath = path.join(this.world.workspaceRoot, 'story-agent', 'AGENT.md');
    const agentRules = fs.existsSync(agentPath)
      ? fs.readFileSync(agentPath, 'utf-8')
      : '# Tarven Story Agent';
    return [
      agentRules.trim(),
      '',
      '## Narrative Execution Protocol',
      '- Maintain strict continuity with active branch markdown files.',
      '- Keep character voices distinct and grounded in `characters/<id>.md`.',
      '- Use sensory detail, concrete stakes, and clear player agency hooks at the end of every turn.',
    ].join('\n');
  }

  public buildTrailingContext(gameId: string, branchId?: string): PromptContextSnapshot {
    const game = this.world.getGame(gameId);
    const playerId = game.playerId;
    const activeBranchId = branchId || game.activeBranchId;
    const branchDir = this.world.getBranchDir(gameId, activeBranchId);

    const plotSummary = this.compactBullets(
      this.observers.readObserverFiles(playerId, 'plot').summaryMd,
      3,
    );
    const writingSummary = this.compactBullets(
      this.observers.readObserverFiles(playerId, 'writing').summaryMd,
      3,
    );
    const sceneSummary = this.compactBullets(
      this.observers.readObserverFiles(playerId, 'scene').summaryMd,
      3,
    );

    const directionPath = path.join(branchDir, 'DIRECTION.md');
    const directionRaw = fs.existsSync(directionPath)
      ? fs.readFileSync(directionPath, 'utf-8')
      : '';
    const directionSummary = this.compactBullets(directionRaw, 4);

    const rawComposite = JSON.stringify({
      gameId,
      activeBranchId,
      plotSummary,
      writingSummary,
      sceneSummary,
      directionSummary,
    });
    const hash = crypto.createHash('sha256').update(rawComposite).digest('hex').slice(0, 12);

    if (this.lastSnapshot && this.lastHash === hash) {
      return this.lastSnapshot;
    }

    this.currentVersion += 1;
    this.lastHash = hash;

    const renderedText = [
      `[Tarven Dynamic Preference Context v${this.currentVersion} | hash:${hash}]`,
      `- Plot Preference: ${plotSummary || '(none recorded yet)'}`,
      `- Writing Style: ${writingSummary || '(none recorded yet)'}`,
      `- Scene Preference: ${sceneSummary || '(none recorded yet)'}`,
      `- Current Game DIRECTION Override: ${directionSummary || '(none)'}`,
    ].join('\n');

    const snapshot: PromptContextSnapshot = {
      version: this.currentVersion,
      hash,
      gameId,
      branchId: activeBranchId,
      assembledAt: new Date().toISOString(),
      plotSummary,
      writingSummary,
      sceneSummary,
      directionSummary,
      renderedText,
    };

    this.lastSnapshot = snapshot;
    this.snapshotsHistory.push(snapshot);
    return snapshot;
  }

  public recordTurnPromptTelemetry(
    gameId: string,
    conversationHistoryText = '',
  ): {
    snapshot: PromptContextSnapshot;
    turnHitTokens: number;
    turnMissTokens: number;
    metrics: PromptCacheMetrics;
  } {
    const stablePrefix = this.getStableSystemPromptPrefix();
    const stableHash = crypto.createHash('sha256').update(stablePrefix).digest('hex');
    const snapshot = this.buildTrailingContext(gameId);

    const prefixTokens =
      this.estimateTokens(stablePrefix) + this.estimateTokens(conversationHistoryText);
    const trailingTokens = this.estimateTokens(snapshot.renderedText);

    let turnHitTokens = 0;
    let turnMissTokens = 0;

    if (this.lastStablePrefixHash === stableHash && this.totalTurnsMeasured > 0) {
      turnHitTokens = prefixTokens;
      turnMissTokens = trailingTokens;
    } else {
      this.lastStablePrefixHash = stableHash;
      turnHitTokens = 0;
      turnMissTokens = prefixTokens + trailingTokens;
    }

    this.totalHitTokens += turnHitTokens;
    this.totalMissTokens += turnMissTokens;
    this.totalTurnsMeasured += 1;

    return {
      snapshot,
      turnHitTokens,
      turnMissTokens,
      metrics: this.getMetrics(),
    };
  }

  public getMetrics(): PromptCacheMetrics {
    const stablePrefixTokens = this.estimateTokens(this.getStableSystemPromptPrefix());
    const dynamicTrailingTokens = this.lastSnapshot
      ? this.estimateTokens(this.lastSnapshot.renderedText)
      : 0;
    const total = this.totalHitTokens + this.totalMissTokens;
    return {
      stableSystemPrefixTokens: stablePrefixTokens,
      dynamicTrailingContextTokens: dynamicTrailingTokens,
      prompt_cache_hit_tokens: this.totalHitTokens,
      prompt_cache_miss_tokens: this.totalMissTokens,
      cacheHitRatio: total > 0 ? Number((this.totalHitTokens / total).toFixed(4)) : 0,
      totalTurnsMeasured: this.totalTurnsMeasured,
      snapshotsHistory: [...this.snapshotsHistory],
    };
  }
}
