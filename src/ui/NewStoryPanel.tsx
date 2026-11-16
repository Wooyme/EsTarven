import { useEffect, useRef, useState } from 'react';
import { Button, IconSparkleRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export function TarvenNewStorySidebarIcon() {
  return <IconSparkleRegular size={16} />;
}

export interface NewStoryPanelProps {
  controller: TarvenUiController;
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

/**
 * Mounted in `main` (`tarven-new-story`) when the user clicks `开启新篇` in the left sidebar.
 * Per `AGENTS.md` #2:
 * - No existing games -> immediately creates co-creation session with ZERO Modal.
 * - Existing games -> shows simple selection Modal to choose whether to inherit reading preferences.
 */
export function TarvenNewStoryLauncherPanel({ controller }: NewStoryPanelProps) {
  const modalState = useTarvenStore(controller, (s) => s.newStoryModal);
  const [inheritFromGameId, setInheritFromGameId] = useState<string>('');
  const triggeredRef = useRef(false);

  useEffect(() => {
    if (triggeredRef.current) return;
    triggeredRef.current = true;
    setInheritFromGameId('');
    void controller.triggerNewStoryFromSidebar();
    return () => {
      triggeredRef.current = false;
    };
  }, [controller]);

  return (
    <div className="tv-peer-tab-view" data-testid="tarven-new-story-panel">
      <div className="tv-detail-pane">
        {modalState.busy && !modalState.open ? '正在准备新篇章…' : '选择是否继承阅读偏好以开启新篇。'}
      </div>

      <Modal
        open={modalState.open}
        onClose={() => controller.closeNewStoryModal()}
        title="开启新篇"
        closeLabel="关闭"
        description="可选择继承既有篇章积累的阅读偏好总结，或完全从零开始。"
        footer={
          <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="ghost"
              size="sm"
              disabled={modalState.busy}
              onClick={() => controller.closeNewStoryModal()}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={modalState.busy}
              onClick={() =>
                void controller.launchNewCoCreationStory(inheritFromGameId || undefined)
              }
            >
              {modalState.busy ? '开启中…' : '开启新篇'}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ fontSize: 12 }}>阅读偏好继承来源</label>
          <select
            className="tv-select"
            data-testid="tarven-inherit-select"
            value={inheritFromGameId}
            onChange={(e) => setInheritFromGameId(e.target.value)}
          >
            <option value="">不继承（全新阅读偏好）</option>
            {modalState.games.map((g) => (
              <option key={g.gameId} value={g.gameId}>
                {g.title} · {formatShortDate(g.createdAt)}
              </option>
            ))}
          </select>
          {modalState.error && <div className="tv-dock-banner-error">{modalState.error}</div>}
        </div>
      </Modal>
    </div>
  );
}
