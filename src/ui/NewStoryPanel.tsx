import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, IconSparkleRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { type TavernUiController, useTavernStore } from './store.ts';

export function TavernNewStorySidebarIcon() {
  return <IconSparkleRegular size={16} />;
}

export interface NewStoryPanelProps {
  controller: TavernUiController;
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

/**
 * Mounted in `main` (`tavern-new-story`) when the user clicks `开启新篇` in the left sidebar.
 * Per `AGENTS.md` #2:
 * - No existing games -> immediately creates co-creation session with ZERO Modal.
 * - Existing games -> shows a Modal for choosing the source and what to inherit.
 */
export function TavernNewStoryLauncherPanel({ controller }: NewStoryPanelProps) {
  const modalState = useTavernStore(controller, (s) => s.newStoryModal);
  const [sourceGameId, setSourceGameId] = useState('');
  const [inheritPreferences, setInheritPreferences] = useState(true);
  const [inheritSetup, setInheritSetup] = useState(false);
  const triggeredRef = useRef(false);

  useEffect(() => {
    if (triggeredRef.current) return;
    triggeredRef.current = true;
    setSourceGameId('');
    setInheritPreferences(true);
    setInheritSetup(false);
    void controller.triggerNewStoryFromSidebar();
    return () => {
      triggeredRef.current = false;
    };
  }, [controller]);

  return (
    <div className="tv-peer-tab-view" data-testid="tavern-new-story-panel">
      <div className="tv-detail-pane">
        {modalState.busy && !modalState.open ? '正在准备新篇章…' : '选择新篇的继承内容。'}
      </div>

      <Modal
        open={modalState.open}
        onClose={() => controller.closeNewStoryModal()}
        title="开启新篇"
        closeLabel="关闭"
        description="开篇设定包括世界、主角、开篇情境和本篇基调。带入新篇后可在共创中调整。"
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
              onClick={() => {
                void controller.launchNewCoCreationStory({
                  ...(sourceGameId && inheritPreferences ? { inheritFromGameId: sourceGameId } : {}),
                  ...(sourceGameId && inheritSetup ? { inheritSetupFromGameId: sourceGameId } : {}),
                }).catch(() => {});
              }}
            >
              {modalState.busy ? '开启中…' : '开启新篇'}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ display: 'grid', gap: 6, fontSize: 12 }}>
            继承来源
            <select
              className="tv-select"
              data-testid="tavern-inherit-select"
              disabled={modalState.busy}
              value={sourceGameId}
              onChange={(e) => setSourceGameId(e.target.value)}
            >
              <option value="">不继承</option>
              {modalState.games.map((g) => (
                <option key={g.gameId} value={g.gameId}>
                  {g.title} · {formatShortDate(g.createdAt)}
                </option>
              ))}
            </select>
          </label>
          {sourceGameId && (
            <>
              <Checkbox
                label="继承阅读偏好"
                checked={inheritPreferences}
                onChange={setInheritPreferences}
                disabled={modalState.busy}
              />
              <Checkbox
                label="继承开篇设定"
                checked={inheritSetup}
                onChange={setInheritSetup}
                disabled={modalState.busy}
              />
            </>
          )}
          {modalState.error && <div className="tv-dock-banner-error">{modalState.error}</div>}
        </div>
      </Modal>
    </div>
  );
}
