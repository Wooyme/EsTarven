import { useState } from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  OBSERVER_DOMAINS,
  type FeedbackPolarity,
  type ObserverDomain,
} from './remote.ts';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface MessageActionsProps {
  sessionId: string;
  messageId: string;
  inputActions?: { setDraft?: (text: string) => void };
  controller: TarvenUiController;
}

const REGENERATE_DOMAINS: { value: ObserverDomain; label: string }[] = [
  { value: 'plot', label: '情节走向' },
  { value: 'writing', label: '文笔风格' },
  { value: 'character', label: '人物塑造' },
  { value: 'scene', label: '场景氛围' },
  { value: 'world', label: '世界设定' },
];

export function TarvenAssistantMessageActions({
  sessionId,
  messageId,
  inputActions,
  controller,
}: MessageActionsProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const [turnFeedbackDomain, setTurnFeedbackDomain] = useState<'plot' | 'writing' | null>(null);
  const [polarity, setPolarity] = useState<FeedbackPolarity | null>(null);
  const [optionalText, setOptionalText] = useState('');
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [regenDomain, setRegenDomain] = useState<ObserverDomain>('plot');
  const [regenReason, setRegenReason] = useState('');
  const [busy, setBusy] = useState(false);

  const game = dashboard?.game;
  const chapter = dashboard?.chapter;
  if (!game || !chapter || chapter.summarySessionId === sessionId) {
    return null;
  }

  const checkpoints = dashboard?.checkpoints ?? [];
  const matchingCheckpoint = checkpoints.find((c) => c.assistantMessageId === messageId);
  const isLatestActiveTurn =
    chapter.status === 'playing' &&
    !chapter.summarySessionId &&
    checkpoints.length > 0 &&
    checkpoints.at(-1)?.assistantMessageId === messageId;

  const openFeedbackModal = (domain: 'plot' | 'writing') => {
    setTurnFeedbackDomain(domain);
    setPolarity(null);
    setOptionalText('');
  };

  const submitTurnFeedback = async () => {
    if (!turnFeedbackDomain || busy) return;
    if (!polarity && !optionalText.trim()) return;
    setBusy(true);
    try {
      await controller.call('feedback', {
        dshSessionId: sessionId,
        gameId: game.gameId,
        chapterId: chapter.id,
        ...(matchingCheckpoint?.turnId ? { turnId: matchingCheckpoint.turnId } : {}),
        uiEntry: turnFeedbackDomain === 'plot' ? 'message_plot' : 'message_writing',
        target: { type: 'story_message', id: messageId },
        polarity: polarity ?? 'dislike',
        freeText: optionalText.trim(),
        explicitDomain: turnFeedbackDomain,
      });
      setTurnFeedbackDomain(null);
      setOptionalText('');
    } catch (err) {
      controller.setToastError(err instanceof Error ? err.message : '提交感受失败');
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await controller.call('sessionEdit', {
        dshSessionId: sessionId,
        action: 'undo',
        expectedMessageId: messageId,
      });
      if (res.draft) {
        inputActions?.setDraft?.(res.draft);
      }
      await controller.refreshSessionState(sessionId);
    } catch (err) {
      controller.setToastError(err instanceof Error ? err.message : '撤回失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerate = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await controller.call('sessionEdit', {
        dshSessionId: sessionId,
        action: 'regenerate',
        expectedMessageId: messageId,
        domain: regenDomain,
        reason: regenReason.trim(),
      });
      setRegenerateOpen(false);
      setRegenReason('');
      await controller.refreshSessionState(sessionId);
    } catch (err) {
      controller.setToastError(err instanceof Error ? err.message : '重新生成失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="tv-chip-row" style={{ display: 'inline-flex', gap: 4 }}>
      <Button
        variant="toolbar"
        size="sm"
        disabled={busy}
        onClick={() => openFeedbackModal('plot')}
      >
        情节感受
      </Button>
      <Button
        variant="toolbar"
        size="sm"
        disabled={busy}
        onClick={() => openFeedbackModal('writing')}
      >
        文笔感受
      </Button>

      {isLatestActiveTurn && (
        <>
          <Button variant="toolbar" size="sm" disabled={busy} onClick={() => void handleUndo()}>
            撤回上一次操作
          </Button>
          <Button
            variant="toolbar"
            size="sm"
            disabled={busy}
            onClick={() => {
              setRegenDomain('plot');
              setRegenReason('');
              setRegenerateOpen(true);
            }}
          >
            按反馈重新生成
          </Button>
        </>
      )}

      <Modal
        open={turnFeedbackDomain !== null}
        onClose={() => setTurnFeedbackDomain(null)}
        title={turnFeedbackDomain === 'plot' ? '本幕情节感受' : '本幕文笔感受'}
        closeLabel="关闭"
        footer={
          <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" size="sm" onClick={() => setTurnFeedbackDomain(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || (!polarity && !optionalText.trim())}
              onClick={() => void submitTurnFeedback()}
            >
              {busy ? '提交中…' : '提交感受'}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="tv-chip-row">
            {(
              [
                ['like', '很吸引我'],
                ['dislike', '不太喜欢'],
                ['uninterested', '略显平淡'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className="tv-chip"
                aria-pressed={polarity === val}
                onClick={() => setPolarity(polarity === val ? null : val)}
              >
                {label}
              </button>
            ))}
          </div>
          <textarea
            className="tv-textarea"
            data-testid={
              turnFeedbackDomain === 'plot'
                ? 'tarven-plot-optional-input'
                : 'tarven-writing-optional-input'
            }
            placeholder="补充你的具体感受或改进建议（可选）"
            value={optionalText}
            onChange={(e) => setOptionalText(e.target.value)}
          />
        </div>
      </Modal>

      <Modal
        open={regenerateOpen}
        onClose={() => setRegenerateOpen(false)}
        title="按反馈重新生成本幕"
        closeLabel="关闭"
        footer={
          <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" size="sm" onClick={() => setRegenerateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleRegenerate()}>
              {busy ? '正在分析偏好并重生成…' : '确认重新生成'}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>反馈领域</label>
            <select
              className="tv-select"
              value={regenDomain}
              onChange={(e) => {
                const val = e.target.value as ObserverDomain;
                if (OBSERVER_DOMAINS.includes(val)) setRegenDomain(val);
              }}
            >
              {REGENERATE_DOMAINS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>改进要求（可选）</label>
            <textarea
              className="tv-textarea"
              data-testid="tarven-regenerate-optional-input"
              placeholder="希望调整的具体方向（可选）"
              value={regenReason}
              onChange={(e) => setRegenReason(e.target.value)}
            />
          </div>
        </div>
      </Modal>
    </span>
  );
}
