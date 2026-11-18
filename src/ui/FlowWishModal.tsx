import { useState } from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { cleanNarrativeMarkdown } from './markdown.tsx';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface FlowWishModalProps {
  sessionId: string;
  controller: TarvenUiController;
  source: 'toolbar' | 'dock';
}

export function TarvenFlowWishModal({ sessionId, controller, source }: FlowWishModalProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const modalState = useTarvenStore(controller, (s) => s.flowWishModal);
  const [wishText, setWishText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isOpen = modalState.sessionId === sessionId && modalState.source === source;
  const chapter = dashboard?.chapter;
  const activeWish = chapter?.activeWish ?? dashboard?.activeWish ?? null;
  const currentWishDisplay = activeWish?.wish ? cleanNarrativeMarkdown(activeWish.wish) : '';

  const handleClose = () => {
    if (busy) return;
    setError(null);
    controller.closeFlowWishModal();
  };

  const handleSubmit = async () => {
    const trimmed = wishText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await controller.call('flowWishSubmit', {
        dshSessionId: sessionId,
        wish: trimmed,
      });
      await controller.refreshSessionState(sessionId);
      setWishText('');
      controller.closeFlowWishModal();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '提交剧情心愿失败';
      setError(msg);
      controller.setToastError(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={isOpen}
      onClose={handleClose}
      title="许下剧情心愿"
      closeLabel="关闭"
      footer={
        <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" size="sm" disabled={busy} onClick={handleClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="tarven-flow-wish-submit"
            disabled={busy || !wishText.trim()}
            onClick={() => void handleSubmit()}
          >
            {busy ? '正在构思剧情节点…' : '提交心愿'}
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {currentWishDisplay && (
          <div
            style={{
              fontSize: 12,
              lineHeight: 1.5,
              padding: '8px 10px',
              borderRadius: 6,
              background: 'var(--dsw-alias-bg-surface-secondary, rgba(128, 128, 128, 0.08))',
            }}
            data-testid="tarven-flow-current-wish"
          >
            <div>
              <strong>本章当前心愿：</strong>
              {currentWishDisplay}
            </div>
            <div style={{ opacity: 0.75, marginTop: 4 }}>
              {activeWish?.status === 'completed'
                ? '该心愿已自然达成，输入新心愿可开启下一段剧情期待。'
                : '提交新心愿将直接替换当前未完成的心愿。'}
            </div>
          </div>
        )}

        {error && (
          <div className="tv-dock-banner-error" role="alert" data-testid="tarven-flow-wish-error">
            <span>{error}</span>
          </div>
        )}

        <div>
          <label style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
            输入你希望接下来的剧情发展方向，或希望登场的新角色
          </label>
          <textarea
            className="tv-textarea"
            data-testid="tarven-flow-wish-input"
            disabled={busy}
            placeholder="例如：希望能遇到一位懂修理古董八音盒的旅人，或让接下来的气氛慢慢转向温馨和解…"
            value={wishText}
            onChange={(e) => setWishText(e.target.value)}
          />
        </div>
      </div>
    </Modal>
  );
}

export interface FlowToolbarButtonProps {
  sessionId: string;
  controller: TarvenUiController;
}

export function TarvenFlowToolbarButton({ sessionId, controller }: FlowToolbarButtonProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const game = dashboard?.game;
  const chapter = dashboard?.chapter;

  const isPlayingChapterSession = Boolean(
    game &&
      chapter &&
      chapter.status === 'playing' &&
      chapter.wishAssistantSessionId !== sessionId &&
      chapter.summarySessionId !== sessionId &&
      game.coCreationSessionId !== sessionId,
  );

  if (!isPlayingChapterSession) {
    return null;
  }

  const activeWish = chapter?.activeWish ?? dashboard?.activeWish;
  const hasActiveWish = activeWish?.status === 'active';

  return (
    <>
      <Button
        variant="toolbar"
        size="sm"
        data-testid="tarven-flow-toolbar-btn"
        onClick={() => controller.openFlowWishModal(sessionId, 'toolbar')}
      >
        {hasActiveWish ? '修改剧情心愿' : '许下心愿'}
      </Button>
      <TarvenFlowWishModal sessionId={sessionId} controller={controller} source="toolbar" />
    </>
  );
}
