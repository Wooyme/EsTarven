import { cleanNarrativeMarkdown, SafeMarkdown } from './markdown.tsx';
import type { CharacterProposal, DesignToolMeta, SceneProposal } from './remote.ts';

type Proposal = CharacterProposal | SceneProposal;

function isCharacterProposal(proposal: Proposal): proposal is CharacterProposal {
  return 'personality' in proposal;
}

/** Validate the replayed `tool/result.meta`; anything else falls back to the plain status row. */
function readDesignMeta(meta: unknown): DesignToolMeta | null {
  if (!meta || typeof meta !== 'object') return null;
  const { status, revisions } = meta as Partial<DesignToolMeta>;
  if ((status !== 'accepted' && status !== 'rejected') || !Array.isArray(revisions)) return null;
  const valid = revisions.every(
    (r) => r && typeof r.version === 'number' && r.proposal && typeof r.proposal.name === 'string',
  );
  return valid ? { status, revisions } : null;
}

function Section({ label, text }: { label: string; text: string }) {
  return (
    <div
      data-section={label}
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
        {label}
      </div>
      <SafeMarkdown text={text} />
    </div>
  );
}

function ProposalSummary({ proposal }: { proposal: Proposal }) {
  const badges = isCharacterProposal(proposal)
    ? [proposal.gender, proposal.ageRange]
    : [proposal.spaceType, proposal.newSubject?.name || proposal.ownerName || ''];
  const sections = isCharacterProposal(proposal)
    ? [
        { label: '性格', text: proposal.personality },
        { label: '外貌', text: proposal.appearance },
        { label: '常穿的打扮', text: proposal.usualAttire },
        { label: '日常的身份', text: proposal.dailyIdentity },
      ]
    : [
        { label: '空间结构', text: proposal.structure },
        { label: '氛围与细节', text: proposal.atmosphere },
      ];

  return (
    <div
      data-testid={isCharacterProposal(proposal) ? 'tavern-character-proposal' : 'tavern-scene-proposal'}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary, inherit)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong style={{ fontSize: 14 }}>{cleanNarrativeMarkdown(proposal.name).trim()}</strong>
        {badges
          .map((b) => cleanNarrativeMarkdown(b).trim())
          .filter(Boolean)
          .map((badge) => (
            <span
              key={badge}
              className="tv-badge"
              style={{
                borderRadius: 'var(--dsw-radius-sm, 6px)',
                color: 'var(--dsw-alias-label-secondary, inherit)',
                background: 'var(--dsw-alias-bg-surface-hover, rgba(128, 128, 128, 0.14))',
              }}
            >
              {badge}
            </span>
          ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {sections.map((sec) => (
          <Section key={sec.label} label={sec.label} text={sec.text} />
        ))}
      </div>
    </div>
  );
}

export interface ConsultationCardProps {
  toolName: string;
  /** DSH `tool.call.toolview` phase. */
  phase: 'preparing' | 'start' | 'result';
  /** The `ToolResultNode` in the `result` phase. */
  block: { isError?: boolean; meta?: unknown } | undefined;
}

/**
 * Inline `design_character` / `consult_scene` card. While the call runs, the decision itself
 * happens in DSH's question composer; once settled, the card replays the result meta.
 */
export function ConsultationCard({ toolName, phase, block }: ConsultationCardProps) {
  const title = toolName === 'design_character' ? '人物构思提案' : '场景构思提案';
  const meta = phase === 'result' ? readDesignMeta(block?.meta) : null;
  const status =
    phase !== 'result'
      ? '构思中'
      : !meta
        ? '构思未完成'
        : meta.status === 'accepted'
          ? '已接受并收录至设定集'
          : '已拒绝采用';
  const accepted = meta?.status === 'accepted' ? meta.revisions.at(-1) : undefined;
  const history = meta ? meta.revisions.filter((r) => r !== accepted) : [];

  return (
    <div className="tv-consultation-card" data-testid="tavern-consultation-card">
      <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
        <strong>{title}</strong>
        <span className="tv-badge">{status}</span>
      </div>

      {phase !== 'result' && (
        <div className="tv-consultation-generating-hint" role="status">
          <span className="tv-consultation-generating-dot" aria-hidden="true" />
          <span>正在生成候选设定，生成后请在输入区确认…</span>
        </div>
      )}

      {accepted && <ProposalSummary proposal={accepted.proposal} />}

      {history.length > 0 && (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12, opacity: 0.8 }}>
            历史构思版本（{history.length}）
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
            {history.map((h) => (
              <div key={h.version} className="tv-event-card">
                <div style={{ fontSize: 12, opacity: 0.75 }}>
                  第 {h.version} 版{h.feedback ? ` · 调整意见：${h.feedback}` : ''}
                </div>
                <ProposalSummary proposal={h.proposal} />
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
