import { useEffect, useState } from 'react';
import { TARVEN_OPENING_REQUEST_ID } from './remote.ts';
import type {
  ConsultationReviewRow,
  DashboardState,
  GameSummary,
  TarvenRemoteClient,
  TarvenRpcMap,
  TarvenRpcMethod,
} from './remote.ts';

export type CodexSubTab = 'player' | 'character' | 'location' | 'world';

function formatChapterNumber(number: number): string {
  const digits = '零一二三四五六七八九';
  const units: [number, string][] = [
    [100000000, '亿'], [10000, '万'], [1000, '千'], [100, '百'], [10, '十'],
  ];
  const format = (value: number): string => {
    if (value < 10) return digits[value]!;
    const [divisor, unit] = units.find(([divisor]) => value >= divisor)!;
    const remainder = value % divisor;
    return format(Math.floor(value / divisor)) + unit +
      (remainder ? (remainder < divisor / 10 ? '零' : '') + format(remainder) : '');
  };
  const result = format(number);
  return result.startsWith('一十') ? result.slice(1) : result;
}

export interface CodexFocusRequest {
  subTab: CodexSubTab;
  entityId?: string;
}

export interface DeleteSaveTarget {
  workspaceId: string;
  gameId: string;
  title: string;
}

export interface PendingReviewInteraction {
  readonly key: string;
  readonly kind: 'tarven-review';
  readonly sessionId: any;
  readonly review: ConsultationReviewRow;
}

export interface DshClientBridge {
  remoteTarven: TarvenRemoteClient;
  sessions?: any;
  workspaces?: any;
  uiWorkspace?: any;
  uiConversation?: any;
  conversation?: any;
  layout?: any;
  publishPendingReview?: (
    interaction: PendingReviewInteraction,
    delegate: () => Promise<void>,
  ) => () => void;
}

export interface TarvenStoreSnapshot {
  revision: number;
  dashboards: ReadonlyMap<string, DashboardState>;
  workspaceGames: ReadonlyMap<string, string>;
  deletingWorkspaces: ReadonlySet<string>;
  deleteSaveTarget: DeleteSaveTarget | null;
  consultations: ReadonlyMap<string, readonly ConsultationReviewRow[]>;
  dismissedFailures: ReadonlySet<string>;
  codexFocus: CodexFocusRequest | null;
  chapterSetupTarget: { gameId: string; workspaceId: string; mode: 'mainline' | 'episode' } | null;
  newStoryModal: {
    open: boolean;
    games: readonly GameSummary[];
    busy: boolean;
    error: string | null;
  };
  flowWishModal: {
    sessionId: string | null;
    source: 'toolbar' | 'dock';
  };
  toastError: string | null;
}

export class TarvenUiController {
  private readonly listeners = new Set<() => void>();
  private dashboards = new Map<string, DashboardState>();
  private workspaceGames = new Map<string, string>();
  private deletingWorkspaces = new Set<string>();
  private workspaceRefresh = 0;
  private deleteSaveTarget: DeleteSaveTarget | null = null;
  private consultations = new Map<string, readonly ConsultationReviewRow[]>();
  private dismissedFailures = new Set<string>();
  private activatedSessions = new Set<string>();
  private mainlineLaunches = new Map<string, Promise<void>>();
  private pendingDisposers = new Map<string, { key: string; dispose: () => void }>();
  private codexFocus: CodexFocusRequest | null = null;
  private chapterSetupTarget: { gameId: string; workspaceId: string; mode: 'mainline' | 'episode' } | null = null;
  private newStoryModal: TarvenStoreSnapshot['newStoryModal'] = {
    open: false,
    games: [],
    busy: false,
    error: null,
  };
  private flowWishModal: TarvenStoreSnapshot['flowWishModal'] = {
    sessionId: null,
    source: 'toolbar',
  };
  private toastError: string | null = null;
  private revision = 0;
  private snapshotCache: TarvenStoreSnapshot;
  private disposed = false;

  constructor(public readonly bridge: DshClientBridge) {
    this.snapshotCache = this.buildSnapshot();
  }

  private buildSnapshot(): TarvenStoreSnapshot {
    return {
      revision: this.revision,
      dashboards: this.dashboards,
      workspaceGames: this.workspaceGames,
      deletingWorkspaces: this.deletingWorkspaces,
      deleteSaveTarget: this.deleteSaveTarget,
      consultations: this.consultations,
      dismissedFailures: this.dismissedFailures,
      codexFocus: this.codexFocus,
      chapterSetupTarget: this.chapterSetupTarget,
      newStoryModal: this.newStoryModal,
      flowWishModal: this.flowWishModal,
      toastError: this.toastError,
    };
  }

  private emit(): void {
    if (this.disposed) return;
    this.revision += 1;
    this.snapshotCache = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  getSnapshot(): TarvenStoreSnapshot {
    return this.snapshotCache;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pendingDisposers.values()) {
      entry.dispose();
    }
    this.pendingDisposers.clear();
    this.listeners.clear();
  }

  setToastError(message: string | null): void {
    this.toastError = message;
    this.emit();
  }

  dismissFailure(feedbackEventId: string): void {
    this.dismissedFailures = new Set(this.dismissedFailures);
    this.dismissedFailures.add(feedbackEventId);
    this.emit();
  }

  async call<K extends TarvenRpcMethod>(
    method: K,
    input: TarvenRpcMap[K]['input'],
  ): Promise<TarvenRpcMap[K]['output']> {
    const fn = this.bridge.remoteTarven[method];
    if (typeof fn !== 'function') {
      throw new Error(`远端接口未就绪：${method}`);
    }
    const result = await fn(input);
    if (!result.ok) {
      throw new Error(result.error?.message || '操作失败');
    }
    return result.value;
  }

  activatePeerViews(sessionId: string | undefined): void {
    if (!sessionId || this.activatedSessions.has(sessionId)) return;
    try {
      this.bridge.uiConversation?.binding?.(sessionId)?.activate?.('tarven-shell-active');
      this.activatedSessions.add(sessionId);
    } catch {
      // Binding may not be mounted yet; retried on next render/poll.
    }
  }

  async refreshWorkspaceGames(): Promise<void> {
    const refresh = ++this.workspaceRefresh;
    try {
      const rows = await this.call('workspaceGames', {});
      if (refresh !== this.workspaceRefresh) return;
      const next = new Map<string, string>();
      const deleting = new Set<string>();
      for (const row of rows) {
        if (row.workspaceId && row.gameId) {
          next.set(row.workspaceId, row.gameId);
          if (row.deleting) deleting.add(row.workspaceId);
        }
      }
      this.workspaceGames = next;
      this.deletingWorkspaces = deleting;
      this.emit();
    } catch {
      // Keep previous workspace mapping on transient poll errors.
    }
  }

  requestDeleteSave(target: DeleteSaveTarget | null): void {
    this.deleteSaveTarget = target;
    this.emit();
  }

  async deleteSave({ gameId, workspaceId }: DeleteSaveTarget): Promise<void> {
    const { sessionIds } = await this.call('gamesDelete', { gameId, workspaceId });
    this.consultations = new Map(this.consultations);
    for (const id of sessionIds) {
      this.bridge.uiWorkspace?.closeSession?.(id);
      this.consultations.delete(id);
      this.pendingDisposers.get(id)?.dispose();
      this.pendingDisposers.delete(id);
      this.activatedSessions.delete(id);
    }
    if (this.flowWishModal.sessionId && sessionIds.includes(this.flowWishModal.sessionId)) {
      this.flowWishModal = { sessionId: null, source: 'toolbar' };
    }
    this.workspaceRefresh += 1;
    this.workspaceGames = new Map(this.workspaceGames);
    this.workspaceGames.delete(workspaceId);
    this.deletingWorkspaces = new Set(this.deletingWorkspaces);
    this.deletingWorkspaces.delete(workspaceId);
    this.dashboards = new Map([...this.dashboards].filter(([, dashboard]) => dashboard.game?.gameId !== gameId));
    this.newStoryModal = {
      ...this.newStoryModal,
      games: this.newStoryModal.games.filter(game => game.gameId !== gameId),
    };
    if (this.chapterSetupTarget?.gameId === gameId) {
      this.chapterSetupTarget = null;
      this.bridge.layout?.selectPanel?.(null);
    }
    this.requestDeleteSave(null);
    void this.bridge.sessions?.refresh?.()?.catch(() => {});
  }

  async refreshSessionState(sessionId: string): Promise<DashboardState | null> {
    if (!sessionId) return null;
    try {
      const state = await this.call('state', { dshSessionId: sessionId });
      this.dashboards = new Map(this.dashboards);
      this.dashboards.set(sessionId, state);
      if (state.game) {
        this.activatePeerViews(sessionId);
      }
      this.emit();
      return state;
    } catch {
      // Unbound sessions throw "会话尚未绑定篇章"; leave dashboard absent without auto-binding.
      return null;
    }
  }

  async refreshConsultations(sessionId: string): Promise<readonly ConsultationReviewRow[]> {
    if (!sessionId) return [];
    try {
      const rows = await this.call('consultationsState', { dshSessionId: sessionId });
      this.consultations = new Map(this.consultations);
      this.consultations.set(sessionId, rows);
      this.syncPendingReviewInteraction(sessionId, rows);
      this.emit();
      return rows;
    } catch {
      return [];
    }
  }

  markConsultationGenerating(
    sessionId: string,
    id: string,
    processingPreference = false,
  ): void {
    const current = this.consultations.get(sessionId);
    if (!current) return;
    let changed = false;
    const nextRows = current.map((row) => {
      if (row.id !== id) return row;
      changed = true;
      return {
        ...row,
        status: 'generating' as const,
        output: null,
        error: undefined,
        processingPreference,
      };
    });
    if (!changed) return;
    this.consultations = new Map(this.consultations);
    this.consultations.set(sessionId, nextRows);
    this.syncPendingReviewInteraction(sessionId, nextRows);
    this.emit();
  }

  private syncPendingReviewInteraction(
    sessionId: string,
    rows: readonly ConsultationReviewRow[],
  ): void {
    // Prefer an actionable (`pending` / `failed`) review over a still-`generating` sibling
    // when multiple concurrent `design_character` calls are in flight.
    const active =
      rows.find((r) => r.status === 'pending' || r.status === 'failed') ??
      rows.find((r) => r.status === 'generating');
    const existing = this.pendingDisposers.get(sessionId);
    if (!active) {
      if (existing) {
        existing.dispose();
        this.pendingDisposers.delete(sessionId);
      }
      return;
    }
    const hasOutput = active.output ? '1' : '0';
    const nextKey = `tarven-review:${active.id}:${active.version}:${active.status}:${hasOutput}:${active.processingPreference ? '1' : '0'}`;
    if (existing?.key === nextKey) return;
    if (existing) {
      existing.dispose();
      this.pendingDisposers.delete(sessionId);
    }
    if (this.bridge.publishPendingReview) {
      const dispose = this.bridge.publishPendingReview(
        {
          key: nextKey,
          kind: 'tarven-review',
          sessionId,
          review: active,
        },
        async () => {},
      );
      this.pendingDisposers.set(sessionId, { key: nextKey, dispose });
    }
  }

  requestCodexJump(
    target: CodexFocusRequest,
    openView?: (view: string, focus: string) => void,
  ): void {
    this.codexFocus = target;
    this.emit();
    const focusToken = `${target.subTab}:${target.entityId ?? ''}`;
    openView?.('tarven-codex', focusToken);
  }

  consumeCodexFocus(): CodexFocusRequest | null {
    const current = this.codexFocus;
    if (current) {
      this.codexFocus = null;
      this.snapshotCache = this.buildSnapshot();
    }
    return current;
  }

  openChapterSetup(
    gameId: string,
    workspaceId: string,
    mode: 'mainline' | 'episode' = 'episode',
  ): void {
    this.chapterSetupTarget = { gameId, workspaceId, mode };
    this.emit();
    this.bridge.layout?.selectPanel?.('tarven-chapter-setup');
  }

  closeChapterSetup(): void {
    this.chapterSetupTarget = null;
    this.emit();
    this.bridge.layout?.selectPanel?.(null);
  }

  private async sendInitialPromptToSession(sessionId: string, prompt: string): Promise<void> {
    const binding = this.bridge.sessions?.binding?.(sessionId);
    if (binding?.session?.prompt) {
      const res = await binding.session.prompt([{ type: 'text', text: prompt }], 'queue', undefined, TARVEN_OPENING_REQUEST_ID);
      if (res && !res.ok) {
        throw new Error(res.error?.message || '发送开篇消息失败');
      }
      return;
    }
    if (this.bridge.sessions?.using) {
      await this.bridge.sessions.using(
        sessionId,
        { source: 'tarvenInit' },
        (ref: any) => ref.binding.session.prompt([{ type: 'text', text: prompt }], 'queue', undefined, TARVEN_OPENING_REQUEST_ID),
      );
      return;
    }
    await this.bridge.conversation?.send?.(prompt);
  }

  private async createSessionInWorkspace(workspaceId?: string): Promise<string> {
    if (workspaceId && this.bridge.sessions?.create) {
      return await this.bridge.sessions.create({ workspaceId });
    }
    if (workspaceId && this.bridge.uiWorkspace?.connectWorkspace) {
      return await this.bridge.uiWorkspace.connectWorkspace(workspaceId);
    }
    if (this.bridge.sessions?.create) {
      return await this.bridge.sessions.create({});
    }
    throw new Error('会话创建服务不可用');
  }

  private async nameChapterSession(
    sessionId: string,
    kind: 'mainline' | 'episode',
    number: number,
  ): Promise<void> {
    const title = `${kind === 'mainline' ? '主线' : '单元剧'}第${formatChapterNumber(number)}章`;
    const sessions = this.bridge.sessions;
    const binding = sessions?.binding?.(sessionId);
    const rename = (session: any) => {
      if (!session?.rename) throw new Error('会话命名服务不可用');
      return session.rename(title);
    };
    const result = binding?.session?.rename
      ? await rename(binding.session)
      : sessions?.using
        ? await sessions.using(
            sessionId,
            { source: 'tarvenInit' },
            (ref: any) => rename(ref.binding.session),
          )
        : await rename(undefined);
    if (!result?.ok) throw new Error(result?.error?.message || '会话命名失败');
  }

  openSessionInMain(sessionId: string, parentSessionId?: string): void {
    this.activatePeerViews(sessionId);
    this.bridge.uiWorkspace?.openSession?.(parentSessionId
      ? { childSessionId: sessionId, parentSessionId, mode: 'continuable' }
      : sessionId);
    this.bridge.layout?.selectPanel?.(null);
  }

  /**
   * Triggered when user clicks `开启新篇` in the left sidebar (`AGENTS.md` #2):
   * - 0 existing games -> immediately creates co-creation game & opens chat without any Modal.
   * - >=1 existing games -> opens the inheritance Modal.
   */
  async triggerNewStoryFromSidebar(): Promise<void> {
    if (this.newStoryModal.busy) return;
    this.newStoryModal = { ...this.newStoryModal, busy: true, error: null };
    this.emit();
    try {
      const games = await this.call('gamesList', {});
      if (games.length === 0) {
        await this.launchNewCoCreationStory();
        return;
      }
      this.newStoryModal = { open: true, games, busy: false, error: null };
      this.emit();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.newStoryModal = { open: false, games: [], busy: false, error: msg };
      this.toastError = msg;
      this.emit();
      this.bridge.layout?.selectPanel?.(null);
    }
  }

  closeNewStoryModal(): void {
    this.newStoryModal = { open: false, games: [], busy: false, error: null };
    this.emit();
    this.bridge.layout?.selectPanel?.(null);
  }

  openFlowWishModal(sessionId: string, source: 'toolbar' | 'dock' = 'toolbar'): void {
    this.flowWishModal = { sessionId, source };
    this.emit();
  }

  closeFlowWishModal(): void {
    if (!this.flowWishModal.sessionId) return;
    this.flowWishModal = { sessionId: null, source: 'toolbar' };
    this.emit();
  }

  async launchNewCoCreationStory(
    inheritance: Pick<TarvenRpcMap['gamesCoCreateStart']['input'], 'inheritFromGameId' | 'inheritSetupFromGameId'> = {},
  ): Promise<string> {
    this.newStoryModal = { ...this.newStoryModal, busy: true, error: null };
    this.emit();
    try {
      const started = await this.call('gamesCoCreateStart', inheritance);
      const game = started.game;
      let sessionId = game.coCreationSessionId;
      if (!sessionId) {
        sessionId = await this.createSessionInWorkspace(game.workspaceId);
        await this.call('bind', { dshSessionId: sessionId, gameId: game.gameId });
      }
      this.newStoryModal = { open: false, games: [], busy: false, error: null };
      this.openSessionInMain(sessionId);
      await this.refreshWorkspaceGames();
      await this.refreshSessionState(sessionId);
      await this.sendInitialPromptToSession(sessionId, '开启新篇');
      return sessionId;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.newStoryModal = { ...this.newStoryModal, busy: false, error: msg };
      this.toastError = msg;
      this.emit();
      throw error;
    }
  }

  /**
   * Confirm co-creation and either reuse existing Chapter 1 session (`进入故事`)
   * or create & bind a fresh Story session and send `'请开启第一幕。'` (`开启第一幕`).
   */
  async enterOrStartActOne(gameId: string, workspaceId?: string): Promise<string> {
    const confirmed = await this.call('gamesConfirmCoCreation', { gameId });
    const chapter = confirmed.chapter;
    if (chapter.sessionId) {
      this.openSessionInMain(chapter.sessionId);
      await this.refreshSessionState(chapter.sessionId);
      return chapter.sessionId;
    }
    const targetWorkspaceId = workspaceId ?? confirmed.game.workspaceId;
    const storySessionId = await this.createSessionInWorkspace(targetWorkspaceId);
    await this.nameChapterSession(storySessionId, 'mainline', 1);
    await this.call('bind', {
      dshSessionId: storySessionId,
      gameId,
      chapterId: chapter.id,
    });
    this.openSessionInMain(storySessionId);
    await this.refreshSessionState(storySessionId);
    await this.sendInitialPromptToSession(storySessionId, '请开启第一幕。');
    return storySessionId;
  }

  /**
   * Open the mainline chapter setup view when all mainline chapters are archived,
   * or directly enter the existing active mainline chapter if one is already in progress.
   */
  async requestNextMainlineChapter(gameId: string, workspaceId?: string): Promise<void> {
    const latest = await this.call('state', { gameId });
    const activeMainline = latest.chapters.find(
      (c) => c.kind === 'mainline' && c.status !== 'archived',
    );
    if (activeMainline) {
      await this.launchOrEnterNextMainlineChapter(
        gameId,
        workspaceId ?? latest.game?.workspaceId,
      );
      return;
    }
    this.openChapterSetup(gameId, workspaceId ?? latest.game?.workspaceId ?? '', 'mainline');
  }

  /**
   * Deduplicated mainline chapter creation / reuse (`开启新主线章节` / `进入下一个主线章节`).
   */
  async launchOrEnterNextMainlineChapter(
    gameId: string,
    workspaceId?: string,
    opening?: string,
    characterIds?: string[],
  ): Promise<void> {
    const lockKey = workspaceId || gameId;
    const inflight = this.mainlineLaunches.get(lockKey);
    if (inflight) return inflight;

    const run = (async () => {
      const latest = await this.call('state', { gameId });
      let activeMainline = latest.chapters.find(
        (c) => c.kind === 'mainline' && c.status !== 'archived',
      );
      if (!activeMainline) {
        const created = await this.call('chaptersCreate', {
          gameId,
          kind: 'mainline',
          ...(characterIds !== undefined ? { characterIds } : {}),
          ...(opening?.trim() ? { opening: opening.trim() } : {}),
        });
        activeMainline = created.chapter;
      }
      if (activeMainline.sessionId) {
        this.closeChapterSetup();
        this.openSessionInMain(activeMainline.sessionId);
        await this.refreshSessionState(activeMainline.sessionId);
        return;
      }
      const nextSessionId = await this.createSessionInWorkspace(
        workspaceId ?? latest.game?.workspaceId,
      );
      const mainlineNumber = latest.chapters.filter(
        (c) => c.kind === 'mainline' && c.number < activeMainline.number,
      ).length + 1;
      await this.nameChapterSession(nextSessionId, 'mainline', mainlineNumber);
      await this.call('bind', {
        dshSessionId: nextSessionId,
        gameId,
        chapterId: activeMainline.id,
      });
      this.closeChapterSetup();
      this.openSessionInMain(nextSessionId);
      await this.refreshSessionState(nextSessionId);
      await this.sendInitialPromptToSession(nextSessionId, '请开启本章第一幕。');
    })().finally(() => {
      this.mainlineLaunches.delete(lockKey);
    });

    this.mainlineLaunches.set(lockKey, run);
    return run;
  }

  /**
   * Create and open an `episode` (`单元剧`) chapter session from `ChapterSetupView`.
   */
  async launchEpisodeChapter(params: {
    gameId: string;
    workspaceId?: string;
    characterIds: string[];
    locationId: string;
    opening?: string;
  }): Promise<string> {
    const latest = await this.call('state', { gameId: params.gameId });
    const created = await this.call('chaptersCreate', {
      gameId: params.gameId,
      kind: 'episode',
      characterIds: params.characterIds,
      locationId: params.locationId,
      ...(params.opening?.trim() ? { opening: params.opening.trim() } : {}),
    });
    const chapter = created.chapter;
    if (chapter.sessionId) {
      this.closeChapterSetup();
      this.openSessionInMain(chapter.sessionId);
      return chapter.sessionId;
    }
    const sessionId = await this.createSessionInWorkspace(params.workspaceId);
    const episodeNumber = latest.chapters.filter(
      (c) => c.kind === 'episode' && c.number < chapter.number,
    ).length + 1;
    await this.nameChapterSession(sessionId, 'episode', episodeNumber);
    await this.call('bind', {
      dshSessionId: sessionId,
      gameId: params.gameId,
      chapterId: chapter.id,
    });
    this.closeChapterSetup();
    this.openSessionInMain(sessionId);
    await this.refreshSessionState(sessionId);
    await this.sendInitialPromptToSession(sessionId, '请开启本单元剧第一幕。');
    return sessionId;
  }
}

export function useTarvenStore<Selected>(
  controller: TarvenUiController,
  selector: (snapshot: TarvenStoreSnapshot) => Selected,
): Selected {
  const [selected, setSelected] = useState<Selected>(() => selector(controller.getSnapshot()));
  useEffect(() => {
    setSelected(selector(controller.getSnapshot()));
    return controller.subscribe(() => {
      setSelected(selector(controller.getSnapshot()));
    });
  }, [controller]);
  return selected;
}
