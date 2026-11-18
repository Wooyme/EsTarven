import { useEffect, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { TarvenFlowWishModal } from './FlowWishModal.tsx';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface DockBarProps {
  sessionId: string;
  controller: TarvenUiController;
}

export function TarvenQuietDockBar({ sessionId, controller }: DockBarProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const dismissedFailures = useTarvenStore(controller, (s) => s.dismissedFailures);
  const toastError = useTarvenStore(controller, (s) => s.toastError);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void controller.refreshSessionState(sessionId);
    void controller.refreshConsultations(sessionId);
    const stateTimer = setInterval(() => {
      void controller.refreshSessionState(sessionId);
    }, 2000);
    const consultTimer = setInterval(() => {
      void controller.refreshConsultations(sessionId);
    }, 1000);
    return () => {
      clearInterval(stateTimer);
      clearInterval(consultTimer);
    };
  }, [controller, sessionId]);

  const game = dashboard?.game;
  if (!game) {
    return null;
  }

  const chapter = dashboard?.chapter;
  const isWishAssistant = chapter?.wishAssistantSessionId === sessionId;
  const isSummarySession = Boolean(chapter?.summarySessionId && chapter.summarySessionId === sessionId);
  const isCoCreationSession =
    game.coCreationSessionId === sessionId || (!chapter && game.phase === 'co_creation');
  const activeFailures = (dashboard?.feedbackFailures ?? []).filter(
    (f) => !dismissedFailures.has(f.feedbackEventId),
  );
  const showSummaryDock = !isCoCreationSession && isSummarySession && Boolean(chapter);
  const showPlayingDock =
    !isWishAssistant && !isCoCreationSession && !isSummarySession && Boolean(chapter && chapter.status === 'playing');
  const showArchivedMainlineDock =
    !isWishAssistant && !isCoCreationSession &&
    !isSummarySession &&
    Boolean(chapter && chapter.status === 'archived' && chapter.kind === 'mainline');
  const hasVisibleDock =
    Boolean(toastError) ||
    activeFailures.length > 0 ||
    isCoCreationSession ||
    isWishAssistant ||
    showSummaryDock ||
    showPlayingDock ||
    showArchivedMainlineDock;

  if (!hasVisibleDock) {
    return null;
  }

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    controller.setToastError(null);
    try {
      await fn();
    } catch (err) {
      controller.setToastError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tarven-dock-container">
      {toastError && (
        <div className="tv-dock-banner-error" role="alert">
          <span>{toastError}</span>
          <Button variant="ghost" size="sm" onClick={() => controller.setToastError(null)}>
            知道了
          </Button>
        </div>
      )}

      {activeFailures.map((failure) => (
        <div key={failure.feedbackEventId} className="tv-dock-banner-error" role="alert">
          <span>{failure.message}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => controller.dismissFailure(failure.feedbackEventId)}
          >
            关闭
          </Button>
        </div>
      ))}

      {isCoCreationSession && (
        <div className="tarven-dock tv-dock-bar" data-testid="tarven-quiet-dock">
          <span>
            《{game.title}》 · 共创引导会话
          </span>
          {(game.coCreationConfirmed || game.readyToStart) && (() => {
            const firstMainline = (dashboard?.chapters ?? []).find((c) => c.kind === 'mainline');
            const hasStorySession = Boolean(firstMainline?.sessionId);
            return (
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await controller.enterOrStartActOne(game.gameId, game.workspaceId);
                  })
                }
              >
                {hasStorySession ? '进入故事' : '开启第一幕'}
              </Button>
            );
          })()}
        </div>
      )}

      {isWishAssistant && chapter?.sessionId && (
        <div className="tarven-dock tv-dock-bar">
          {Boolean(dashboard.wishAssistant?.suggestions.length) && (
            <details>
              <summary>本轮愿望提议</summary>
              <ul>{dashboard.wishAssistant!.suggestions.map((idea, index) => <li key={index}>{idea}</li>)}</ul>
            </details>
          )}
          {dashboard.wishAssistant?.draft && chapter.status === 'playing' && !chapter.summarySessionId && (
            <div>
              <div>待确认的心愿</div>
              <p>{dashboard.wishAssistant.draft.text}</p>
              {chapter.activeWish?.status === 'active' && <p>将替换当前心愿「{chapter.activeWish.wish}」</p>}
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void runAction(async () => {
                await controller.call('wishAssistantConfirm', {
                  dshSessionId: sessionId, version: dashboard.wishAssistant!.draft!.version,
                  expectedActiveWishId: chapter.activeWish?.status === 'active' ? chapter.activeWish.wishId : null,
                });
                controller.openSessionInMain(chapter.sessionId!);
                await controller.refreshSessionState(chapter.sessionId!);
              })}>{busy ? '正在构思剧情节点…' : '许下这个愿望'}</Button>
            </div>
          )}
          <Button variant="ghost" size="sm" disabled={busy}
            onClick={() => controller.openSessionInMain(chapter.sessionId!)}>返回正文</Button>
        </div>
      )}

      {showSummaryDock && chapter && (
        <div className="tarven-dock tv-dock-bar" data-testid="tarven-quiet-dock">
          <span>《{chapter.title}》 · 章节整理确认</span>
          <div className="tv-chip-row">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  const res = await controller.call('chaptersCancel', { dshSessionId: sessionId });
                  const targetSessionId = res.sessionId ?? chapter.sessionId;
                  if (targetSessionId) {
                    controller.openSessionInMain(targetSessionId);
                    await controller.refreshSessionState(targetSessionId);
                  }
                })
              }
            >
              返回正文
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !dashboard?.summary?.ready}
              onClick={() =>
                void runAction(async () => {
                  const version = dashboard?.summary?.version ?? 0;
                  await controller.call('chaptersConfirm', { dshSessionId: sessionId, version });
                  if (chapter.sessionId) {
                    controller.openSessionInMain(chapter.sessionId);
                    await controller.refreshSessionState(chapter.sessionId);
                  } else {
                    await controller.refreshSessionState(sessionId);
                  }
                })
              }
            >
              确认归档
            </Button>
          </div>
        </div>
      )}

      {showPlayingDock && chapter && (
        <div className="tarven-dock tv-dock-bar" data-testid="tarven-quiet-dock">
          <span>
            《{chapter.title}》 · 第 {Math.max(1, (dashboard?.checkpoints ?? []).length)} 幕
          </span>
          <div className="tv-chip-row">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              data-testid="tarven-dock-wish-btn"
              onClick={() => controller.openFlowWishModal(sessionId, 'dock')}
            >
              {chapter.activeWish?.status === 'active' ? '修改剧情心愿' : '许下心愿'}
            </Button>
            {!chapter.summarySessionId && <Button variant="ghost" size="sm" disabled={busy}
              onClick={() => void runAction(async () => {
                const { childSessionId } = await controller.call('wishAssistantOpen', { dshSessionId: sessionId });
                controller.openSessionInMain(childSessionId, sessionId);
                await controller.refreshSessionState(childSessionId);
              })}>
              {dashboard.wishAssistant?.unread ? '愿望助手有新提议' : '愿望助手'}
            </Button>}
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  if (chapter.summarySessionId) {
                    controller.openSessionInMain(chapter.summarySessionId);
                    return;
                  }
                  const ended = await controller.call('chaptersEnd', {
                    dshSessionId: sessionId,
                    chapterId: chapter.id,
                  });
                  controller.openSessionInMain(ended.childSessionId);
                  await controller.refreshSessionState(ended.childSessionId);
                })
              }
            >
              {chapter.summarySessionId ? '继续整理章节' : '结束章节'}
            </Button>
          </div>
          <TarvenFlowWishModal sessionId={sessionId} controller={controller} source="dock" />
        </div>
      )}

      {showArchivedMainlineDock && chapter && (() => {
        const nextMainline = (dashboard?.chapters ?? []).find(
          (c) => c.kind === 'mainline' && c.number > chapter.number,
        );
        return (
          <div className="tarven-dock tv-dock-bar" data-testid="tarven-quiet-dock">
            <span>《{chapter.title}》 · 已归档</span>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  if (nextMainline) {
                    if (nextMainline.sessionId) {
                      controller.openSessionInMain(nextMainline.sessionId);
                      await controller.refreshSessionState(nextMainline.sessionId);
                      return;
                    }
                    await controller.launchOrEnterNextMainlineChapter(
                      game.gameId,
                      game.workspaceId,
                    );
                    return;
                  }
                  controller.openChapterSetup(game.gameId, game.workspaceId ?? '', 'mainline');
                })
              }
            >
              {nextMainline ? '进入下一个主线章节' : '开启新主线章节'}
            </Button>
          </div>
        );
      })()}
    </div>
  );
}
