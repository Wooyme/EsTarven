import { useRef, useState } from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { type DeleteSaveTarget, type TavernUiController, useTavernStore } from './store.ts';

export function TavernDeleteSaveModal({ controller }: { controller: TavernUiController }) {
  const target = useTavernStore(controller, snapshot => snapshot.deleteSaveTarget);
  return target && <DeleteSaveConfirmation key={target.workspaceId} controller={controller} target={target} />;
}

function DeleteSaveConfirmation({ controller, target }: {
  controller: TavernUiController;
  target: DeleteSaveTarget;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (!pending.current) controller.requestDeleteSave(null);
  };
  const confirm = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await controller.deleteSave(target);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '存档删除未完成，请重试');
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={close}
      title="删除存档"
      closeLabel="关闭"
      description={`将永久删除「${target.title}」的全部会话和存档文件。删除后无法恢复。`}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
          <Button
            variant="outline"
            className="tv-delete-save-action"
            disabled={busy}
            onClick={() => { void confirm(); }}
          >
            删除存档
          </Button>
        </>
      }
    >
      {busy && <div role="status">正在删除存档…</div>}
      {error && <div className="tv-dock-banner-error" role="alert">{error}</div>}
    </Modal>
  );
}
