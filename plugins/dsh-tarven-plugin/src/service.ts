import fs from 'node:fs';
import path from 'node:path';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { TarvenRuntime } from '../../../src/tarven/runtime.ts';
import type { ObserverDomain } from '../../../src/tarven/types.ts';
export class TarvenService extends TypertRemoteService {
  runtime: TarvenRuntime;
  constructor(ctx: any, runtime: TarvenRuntime) {
    super(ctx, 'tarven');
    this.runtime = runtime;
  }
  resolve(sessionId: string) {
    for (const game of this.runtime.world.listGames()) {
      if (game.coCreation.coCreationSessionId === sessionId)
        return {
          gameId: game.gameId,
          branchId: game.activeBranchId,
          phase: 'co_creation' as const,
        };
      for (const branch of this.runtime.world.listBranches(game.gameId))
        if (branch.dshSessionId === sessionId)
          return {
            gameId: game.gameId,
            branchId: branch.branchId,
            phase: 'playing' as const,
          };
    }
    throw new Error('会话尚未绑定篇章');
  }
  bind(input: any) {
    if (!input.dshSessionId || !input.gameId) throw new Error('缺少会话或篇章');
    try {
      const existing = this.resolve(input.dshSessionId);
      if (existing.gameId !== input.gameId)
        throw new Error('会话已属于其他篇章');
      return { ok: true };
    } catch (error) {
      if ((error as Error).message !== '会话尚未绑定篇章') throw error;
    }
    const game = this.runtime.world.getGame(input.gameId);
    if (game.phase === 'co_creation') {
      game.coCreation.coCreationSessionId = input.dshSessionId;
      this.runtime.world.saveGame(game);
    } else {
      const b = this.runtime.world.getBranchMeta(
        game.gameId,
        game.activeBranchId,
      );
      b.dshSessionId = input.dshSessionId;
      b.nativeSessionBound = true;
      this.runtime.world.saveBranchMeta(b);
    }
    return { ok: true };
  }
  state(input: any) {
    const binding = input.dshSessionId
      ? this.resolve(input.dshSessionId)
      : undefined;
    return this.runtime.getDashboardState(
      binding?.gameId || input.gameId,
      binding?.branchId,
    );
  }
  async gamesConfirmCoCreation(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    if (game.coCreation.confirmed) return { game };
    if (!game.coCreation.readyToStart)
      throw new Error('请先完成世界、主角与开篇设定');
    const dir = this.runtime.world.getBranchDir(
      game.gameId,
      game.activeBranchId,
    );
    fs.writeFileSync(
      path.join(dir, 'WORLD.md'),
      `# ${game.title}\n${game.coCreation.worldSummary}\n## 主角\n${game.coCreation.protagonistSummary}\n## 开篇\n${game.coCreation.openingSummary}\n`,
    );
    game.phase = 'playing';
    game.coCreation.confirmed = true;
    this.runtime.world.saveGame(game);
    return { game };
  }
  async design(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    const branchId = input.branchId || game.activeBranchId;
    const files = this.runtime.world.readBranchWorldFiles(
      game.gameId,
      branchId,
    );
    const out = await this.runtime.observers.designCharacter({
      ...input,
      playerId: game.playerId,
      branchId,
      worldContext:
        Object.values(files).join('\n\n') +
        '\n## 当前设定集\n' +
        this.runtime.world
          .listBranchEntityCards(game.gameId, branchId)
          .map((card) => card.content)
          .join('\n\n') +
        '\n' +
        input.worldContext,
    });
    return { ...out, characterId: input.entityId || out.toolCallId };
  }

  private consultationInput(input: any) {
    const game = this.runtime.world.getGame(input.gameId);
    const branchId = input.branchId || game.activeBranchId;
    const files = this.runtime.world.readBranchWorldFiles(game.gameId, branchId);
    const cards = this.runtime.world.listBranchEntityCards(game.gameId, branchId);
    return {
      ...input, playerId: game.playerId, branchId,
      storyContext: Object.values(files).join('\n\n') + '\n## 当前设定集\n' + cards.map(card => card.content).join('\n\n'),
    };
  }

  async consultWorld(input: any) {
    return this.runtime.observers.consultWorld(this.consultationInput(input));
  }

  async consultScene(input: any) {
    return this.runtime.observers.consultScene(this.consultationInput(input));
  }

  async feedback(input: any) {
    const out = await this.runtime.submitExplicitUiFeedback({
      gameId: input?.gameId,
      branchId: input?.branchId,
      turnId: input?.turnId,
      uiEntry: input?.uiEntry || 'message_plot',
      target: input?.target || { type: 'story_message', id: 'turn-latest' },
      polarity: input?.polarity || 'like',
      continueSeeingRating: input?.continueSeeingRating,
      exploreMore: input?.exploreMore,
      freeText: input?.freeText || '',
      scope: input?.scope,
      explicitDomain: input?.explicitDomain,
    });
    return out;
  }
  async entitiesUpsert(input: any) {
    const gameId = input?.gameId;
    if (!gameId) {
      throw new Error('请先开启篇章');
    }
    const game = this.runtime.world.getGame(gameId);
    const branchId = input.branchId || game.activeBranchId;
    const entityType =
      input?.entityType === 'location' ? 'location' : 'character';
    const name = String(input?.name || '').trim();
    const summary = String(input?.summary || name).trim();
    const id = `${entityType}_${Date.now().toString(36)}`;
    const folder = entityType === 'location' ? 'locations' : 'characters';
    const relPath = `${folder}/${id}.md`;
    const fullPath = path.join(
      this.runtime.world.getBranchDir(gameId, branchId),
      relPath,
    );
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const content = `# ${name}\n\n${summary}\n`;
    fs.writeFileSync(fullPath, content, 'utf-8');
    this.runtime.world.upsertEntityCardRecord(gameId, branchId, {
      id,
      name,
      type: entityType,
      filePath: relPath,
      summary,
      keywords: [],
      content,
    });
    return { ok: true, id };
  }
  async rollback(input: any) {
    const gameId = input?.gameId;
    const targetTurnNumber = Number(input?.targetTurnNumber ?? 1);
    const out = await this.runtime.world.rollbackAndForkBranch({
      gameId,
      fromBranchId: input?.fromBranchId,
      targetTurnNumber,
      newBranchId: input?.newBranchId,
      reasonDomain: input?.reasonDomain as ObserverDomain | undefined,
      freeTextReason: input?.freeTextReason,
    });
    return out;
  }
  async branchesSwitch(input: any) {
    const gameId = input?.gameId;
    const branchId = input?.branchId || 'main';
    const game = this.runtime.world.switchBranch(gameId, branchId);
    const b = this.runtime.world.getBranchMeta(gameId, branchId);
    return { game, dshSessionId: b.nativeSessionBound ? b.dshSessionId : null };
  }
  async preferenceCorrection(input: any) {
    const out = await this.runtime.world.applyPreferenceCorrection({
      gameId: input?.gameId,
      branchId: input?.branchId,
      domain: (input?.domain || 'plot') as ObserverDomain,
      scope: input?.scope === 'long_term' ? 'long_term' : 'current_game',
      action: input?.action || 'modify',
      directive: input?.directive || '',
    });
    return out;
  }
  async gamesCoCreateStart(input: any) {
    const out = await this.runtime.startCoCreationSession({
      gameId: input?.gameId,
      skipInitialLlmGreeting: Boolean(input?.skipInitialLlmGreeting),
    });
    const dshSessionId =
      typeof input?.dshSessionId === 'string' && input.dshSessionId.trim()
        ? input.dshSessionId.trim()
        : undefined;
    if (dshSessionId && out.game?.gameId) {
      this.bind({ dshSessionId, gameId: out.game.gameId });
    }
    return out;
  }
  async gamesCoCreateDraft(input: any) {
    if (this.runtime.world.getGame(input.gameId).coCreation.confirmed) {
      throw new Error('开篇设定已经归档，请在故事会话中继续');
    }
    const out = await this.runtime.updateCoCreationDraft({
      gameId: input?.gameId,
      title: input?.title,
      worldSummary: input?.worldSummary,
      protagonistSummary: input?.protagonistSummary,
      openingSummary: input?.openingSummary,
      toneNotes: input?.toneNotes,
    });
    return out;
  }
}
