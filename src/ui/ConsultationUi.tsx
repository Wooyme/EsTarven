import { useEffect, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { cleanNarrativeMarkdown, SafeMarkdown } from './markdown.tsx';
import type {
  ConsultationReviewRow,
  SceneProposalPublic,
} from './remote.ts';
import {
  type PendingReviewInteraction,
  type TarvenUiController,
  useTarvenStore,
} from './store.ts';

interface CharacterProposalDisplay {
  name: string;
  gender: string;
  ageRange?: string;
  personality: string;
  appearance: string;
  usualAttire?: string;
  dailyIdentity?: string;
  /** Legacy fallback field while older snapshots are still rendered */
  identity?: string;
}

type ProposalDisplay = CharacterProposalDisplay | SceneProposalPublic;

function isCharacterProposal(output: ProposalDisplay): output is CharacterProposalDisplay {
  return 'appearance' in output && 'personality' in output;
}

function extractSectionsFromMarkdown(markdown: string): Record<string, string> {
  const sections: Record<string, string> = {};
  let currentHeading: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (currentHeading) {
      sections[currentHeading] = buffer.join('\n').trim();
    }
    buffer = [];
  };
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      currentHeading = match[1]!.trim();
    } else if (currentHeading) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function renderProposalSummary(output: ProposalDisplay | null) {
  if (!output) return null;
  if (isCharacterProposal(output)) {
    const displayName = cleanNarrativeMarkdown(output.name).trim();
    const dailyIdentity = output.dailyIdentity?.trim() || output.identity?.trim() || '';
    const usualAttire = output.usualAttire?.trim() || '';
    const metaBadges = [
      cleanNarrativeMarkdown(output.gender).trim(),
      cleanNarrativeMarkdown(output.ageRange).trim(),
    ].filter(Boolean);
    const sections: { label: string; text: string }[] = [
      { label: '性格', text: output.personality },
      { label: '外貌', text: output.appearance },
      ...(usualAttire ? [{ label: '常穿的打扮', text: usualAttire }] : []),
      ...(dailyIdentity ? [{ label: '日常的身份', text: dailyIdentity }] : []),
    ];

    return (
      <div
        data-testid="tarven-character-proposal"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          fontSize: 13,
          color: 'var(--dsw-alias-label-primary, inherit)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <strong style={{ fontSize: 14, color: 'var(--dsw-alias-label-primary, inherit)' }}>
            {displayName}
          </strong>
          {metaBadges.map((meta) => (
            <span
              key={meta}
              className="tv-badge"
              style={{
                borderRadius: 'var(--dsw-radius-sm, 6px)',
                color: 'var(--dsw-alias-label-secondary, inherit)',
                background: 'var(--dsw-alias-bg-surface-hover, rgba(128, 128, 128, 0.14))',
              }}
            >
              {meta}
            </span>
          ))}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {sections.map((sec) => (
            <div
              key={sec.label}
              data-section={sec.label}
              style={{
                padding: '6px 10px',
                borderRadius: 'var(--dsw-radius-sm, 8px)',
                border: '1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.2))',
                background: 'var(--dsw-alias-bg-surface, rgba(128, 128, 128, 0.04))',
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  marginBottom: 2,
                  color: 'var(--dsw-alias-label-secondary, inherit)',
                }}
              >
                {sec.label}
              </div>
              <SafeMarkdown text={sec.text} />
            </div>
          ))}
        </div>
      </div>
    );
  }
  const ownerDisplay = output.newSubject?.name || output.ownerName || output.ownerId || '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
      <div>
        <strong>{output.name}</strong>（{output.spaceType}
        {ownerDisplay ? ` · 归属：${ownerDisplay}` : ''}）
      </div>
      <div>
        <strong>空间结构：</strong>
        <SafeMarkdown text={output.structure} />
      </div>
      <div>
        <strong>氛围与细节：</strong>
        <SafeMarkdown text={output.atmosphere} />
      </div>
    </div>
  );
}

function parseSettledResult(block: any): {
  statusLabel: string;
  proposal: ProposalDisplay | null;
} {
  if (!block || !('kind' in block)) {
    return { statusLabel: '构思生成中…', proposal: null };
  }
  if (block.isError) {
    return { statusLabel: '构思未完成', proposal: null };
  }
  const textPart = (block.content ?? [])
    .filter((c: any) => c?.type === 'text')
    .map((c: any) => c.text)
    .join('\n');
  try {
    const parsed = JSON.parse(textPart);
    if (parsed?.reviewStatus === 'rejected') {
      return { statusLabel: '已拒绝采用', proposal: null };
    }
    if (parsed?.appearance && parsed?.personality) {
      return { statusLabel: '已接受并收录至设定集', proposal: parsed as CharacterProposalDisplay };
    }
    if (parsed?.character && typeof parsed.character === 'object') {
      const char = parsed.character;
      const sections = typeof char.content === 'string' ? extractSectionsFromMarkdown(char.content) : {};
      const personality = char.personality || sections['性格'] || sections['性格与处事'] || '';
      const appearance = char.appearance || sections['外貌'] || sections['外貌与穿搭'] || '';
      const usualAttire = char.usualAttire || sections['常穿的打扮'] || '';
      const dailyIdentity = char.dailyIdentity || sections['日常的身份'] || sections['身份与背景'] || '';
      if (personality && appearance) {
        return {
          statusLabel: '已接受并收录至设定集',
          proposal: {
            name: String(char.name ?? ''),
            gender: String(char.gender ?? ''),
            ...(typeof char.ageRange === 'string' && char.ageRange.trim()
              ? { ageRange: char.ageRange.trim() }
              : {}),
            personality,
            appearance,
            ...(usualAttire ? { usualAttire } : {}),
            ...(dailyIdentity ? { dailyIdentity } : {}),
          },
        };
      }
    }
    if (parsed?.structure && parsed?.atmosphere) {
      return { statusLabel: '已接受并收录至设定集', proposal: parsed as SceneProposalPublic };
    }
    if (parsed?.scene?.structure && parsed?.scene?.atmosphere) {
      return { statusLabel: '已接受并收录至设定集', proposal: parsed.scene as SceneProposalPublic };
    }
  } catch {
    // Non-JSON or compact summary
  }
  return { statusLabel: '已完成', proposal: null };
}

export interface ConsultationCardProps {
  sessionId: string;
  callId?: string;
  toolName?: string;
  block: any;
  controller: TarvenUiController;
}

const STATUS_LABELS: Record<ConsultationReviewRow['status'], string> = {
  generating: '正在生成候选设定…',
  pending: '等待确认',
  accepted: '已接受',
  rejected: '已拒绝',
  failed: '生成失败，可重试或拒绝',
};

export function ConsultationCard({
  sessionId,
  callId: propCallId,
  toolName: propToolName,
  block,
  controller,
}: ConsultationCardProps) {
  const rows = useTarvenStore(controller, (s) => s.consultations.get(sessionId) ?? []);
  const callId = String(propCallId || block?.callId || '');
  const resolvedToolName = String(propToolName || block?.name || '');
  const liveRow = rows.find((r) => r.callId === callId);
  const inFlight =
    (!block || !('kind' in block)) &&
    (!liveRow || liveRow.status === 'generating' || Boolean(liveRow.processingPreference));

  useEffect(() => {
    void controller.refreshConsultations(sessionId);
    if (!inFlight) return undefined;
    const poll = setInterval(() => {
      void controller.refreshConsultations(sessionId);
    }, 500);
    return () => clearInterval(poll);
  }, [controller, sessionId, callId, inFlight]);

  const toolTitle = resolvedToolName === 'design_character' ? '人物构思提案' : '场景构思提案';
  const settled = parseSettledResult(block);
  const statusText = liveRow
    ? liveRow.processingPreference
      ? '正在更新阅读偏好并重新构思…'
      : STATUS_LABELS[liveRow.status]
    : settled.statusLabel;
  const output = liveRow?.output ?? settled.proposal;
  const waitingForProposal =
    !output &&
    !liveRow?.error &&
    (liveRow?.status === 'generating' ||
      Boolean(liveRow?.processingPreference) ||
      (!liveRow && (!block || !('kind' in block))));

  return (
    <div className="tv-consultation-card" data-testid="tarven-consultation-card">
      <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
        <strong>{toolTitle}</strong>
        <span className="tv-badge">{statusText}</span>
      </div>

      {liveRow?.error && <div className="tv-dock-banner-error">{liveRow.error}</div>}

      {waitingForProposal && (
        <div className="tv-consultation-generating-hint" role="status">
          <span className="tv-consultation-generating-dot" aria-hidden="true" />
          <span>正在生成候选设定，请稍候…</span>
        </div>
      )}

      {renderProposalSummary(output)}

      {liveRow && liveRow.history.length > 0 && (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12, opacity: 0.8 }}>
            历史构思版本（{liveRow.history.length}）
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
            {liveRow.history.map((h) => (
              <div key={h.version} className="tv-event-card">
                <div style={{ fontSize: 12, opacity: 0.75 }}>
                  第 {h.version} 版{h.preference ? ` · 调整意见：${h.preference}` : ''}
                </div>
                {renderProposalSummary(h.output)}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

export interface ConsultationComposerProps {
  sessionId: string;
  matched: PendingReviewInteraction;
  controller: TarvenUiController;
}

export function ConsultationComposer({
  sessionId,
  matched,
  controller,
}: ConsultationComposerProps) {
  const liveRows = useTarvenStore(controller, (s) => s.consultations.get(sessionId));
  const review = liveRows?.find((r) => r.id === matched.review.id) ?? matched.review;
  const [preference, setPreference] = useState('');
  const [submittingAction, setSubmittingAction] = useState<'accept' | 'retry' | 'reject' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  const hasProposalPayload = Boolean(review.output);
  const isGenerating =
    review.status === 'generating' ||
    Boolean(review.processingPreference) ||
    (review.status === 'pending' && !hasProposalPayload);
  const busy = submittingAction !== null || isGenerating;

  const decide = async (action: 'accept' | 'retry' | 'reject') => {
    if (busy) return;
    if (action === 'accept' && (review.status !== 'pending' || !hasProposalPayload)) return;
    const trimmedPreference = preference.trim();
    const submittedVersion = review.version;
    setSubmittingAction(action);
    setError(null);
    if (action === 'retry') {
      controller.markConsultationGenerating(sessionId, review.id, Boolean(trimmedPreference));
    }
    try {
      await controller.call('consultationsDecide', {
        dshSessionId: sessionId,
        id: review.id,
        version: submittedVersion,
        action,
        ...(trimmedPreference ? { preference: trimmedPreference } : {}),
      });
      setPreference('');
      await controller.refreshConsultations(sessionId);
      if (action !== 'retry') {
        await controller.refreshSessionState(sessionId);
      }
    } catch (err) {
      await controller.refreshConsultations(sessionId);
      setError(err instanceof Error ? err.message : '提交审核决定失败');
    } finally {
      setSubmittingAction(null);
    }
  };

  const activeCount = (liveRows ?? []).filter(
    (r) => r.status === 'generating' || r.status === 'pending' || r.status === 'failed',
  ).length;
  const targetName =
    review.output && 'name' in review.output && typeof review.output.name === 'string'
      ? cleanNarrativeMarkdown(review.output.name).trim()
      : '';
  const baseLabel = review.tool === 'design_character' ? '确认新登场人物设定' : '确认新场景设定';
  const label = targetName ? `${baseLabel}：${targetName}` : baseLabel;
  const showGeneratingHint = isGenerating || submittingAction === 'retry';
  const disableRejectAndRetry = busy;
  const disableAccept = busy || !hasProposalPayload || review.status !== 'pending';

  return (
    <div
      className="tv-consultation-composer"
      data-testid="tarven-consultation-composer"
      data-status={review.status}
      data-busy={busy ? 'true' : 'false'}
    >
      <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
        <strong style={{ fontSize: 13 }}>{label}</strong>
        <div className="tv-chip-row">
          {activeCount > 1 && <span className="tv-badge">待确认 {activeCount} 项</span>}
          <span className="tv-badge">第 {review.version} 版</span>
        </div>
      </div>

      {showGeneratingHint && (
        <div
          className="tv-consultation-generating-hint"
          data-testid="tarven-consultation-generating-hint"
          role="status"
        >
          <span className="tv-consultation-generating-dot" aria-hidden="true" />
          <span>
            {review.processingPreference
              ? '正在更新阅读偏好并重新生成候选设定，请稍候…'
              : '正在生成候选设定，请稍候…'}
          </span>
        </div>
      )}

      {error && <div className="tv-dock-banner-error">{error}</div>}

      <textarea
        className="tv-textarea"
        data-testid="tarven-consultation-optional-input"
        placeholder="补充偏好或修改意见（可选；点击重试会据此重新构思，点击接受/拒绝也会记入长期偏好）"
        value={preference}
        disabled={busy}
        onChange={(e) => setPreference(e.target.value)}
      />

      <div
        className="tv-chip-row tv-consultation-actions"
        style={{ justifyContent: 'flex-end' }}
      >
        <Button
          className="tv-approval-btn"
          variant="ghost"
          size="sm"
          disabled={disableRejectAndRetry}
          onClick={() => void decide('reject')}
        >
          拒绝
        </Button>
        <Button
          className="tv-approval-btn"
          variant="outline"
          size="sm"
          disabled={disableRejectAndRetry}
          onClick={() => void decide('retry')}
        >
          重试
        </Button>
        <Button
          className="tv-approval-btn"
          variant="primary"
          size="sm"
          disabled={disableAccept}
          onClick={() => void decide('accept')}
        >
          接受
        </Button>
      </div>
    </div>
  );
}
