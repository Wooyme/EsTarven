import { useEffect, useMemo, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeMarkdown } from './markdown.tsx';
import type { EventLogRecord, SourceRange } from './remote.ts';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface TimelineViewProps {
  sessionId: string;
  controller: TarvenUiController;
  openView?: (view: string, focus: string) => void;
}

export function TarvenTimelineTabView({ sessionId, controller, openView }: TimelineViewProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
  const [editing, setEditing] = useState(false);
  const [eventsDraft, setEventsDraft] = useState<EventLogRecord[]>([]);
  const [continuationDraft, setContinuationDraft] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Inline source viewer state (full workspace width, never Modal per AGENTS.md #2)
  const [sourceView, setSourceView] = useState<{
    chapterId: string;
    lines: string[];
    highlightRanges: SourceRange[];
  } | null>(null);

  useEffect(() => {
    void controller.refreshSessionState(sessionId);
  }, [controller, sessionId]);

  const archivedChapters = useMemo(
    () => (dashboard?.chapters ?? []).filter((c) => c.status === 'archived'),
    [dashboard?.chapters],
  );

  const activeChapter =
    archivedChapters.find((c) => c.id === selectedChapterId) ?? archivedChapters[0] ?? null;

  const subjectNames = useMemo(() => {
    const map = new Map<string, string>();
    if (dashboard?.playerCharacter?.name) {
      map.set('protagonist', dashboard.playerCharacter.name);
    }
    for (const s of dashboard?.subjects ?? []) {
      map.set(s.id, s.name);
    }
    for (const c of dashboard?.cards ?? []) {
      map.set(c.id, c.name);
    }
    return map;
  }, [dashboard?.subjects, dashboard?.cards, dashboard?.playerCharacter]);

  if (!dashboard?.game) {
    return (
      <div className="tv-peer-tab-view">
        <div className="tv-detail-pane">当前会话尚未绑定故事篇章。</div>
      </div>
    );
  }

  if (archivedChapters.length === 0 || !activeChapter) {
    return (
      <div className="tv-peer-tab-view" data-testid="tarven-timeline-view">
        <div className="tv-detail-pane">
          尚无已确认归档的章节。在对话中点击「结束章节」并确认归档后，章节脉络与原文引用将展示于此。
        </div>
      </div>
    );
  }

  const gameId = dashboard.game.gameId;

  const openSourceRanges = async (ranges: SourceRange[]) => {
    try {
      const source = await controller.call('archivesSource', {
        gameId,
        chapterId: activeChapter.id,
      });
      setSourceView({
        chapterId: activeChapter.id,
        lines: source.text.split('\n'),
        highlightRanges: ranges,
      });
    } catch (err) {
      controller.setToastError(err instanceof Error ? err.message : '读取章节原文失败');
    }
  };

  const isLineHighlighted = (lineNumber: number): boolean =>
    (sourceView?.highlightRanges ?? []).some(
      (r) => lineNumber >= r.startLine && lineNumber <= r.endLine,
    );

  const jumpToOwner = (ownerId: string) => {
    if (ownerId === 'protagonist') {
      controller.requestCodexJump({ subTab: 'player' }, openView);
    } else {
      controller.requestCodexJump({ subTab: 'character', entityId: ownerId }, openView);
    }
  };

  const startEditMode = () => {
    setEventsDraft(
      activeChapter.events.map((evt) => ({
        ...evt,
        ownerIds: [...evt.ownerIds],
        ...(evt.participantIds ? { participantIds: [...evt.participantIds] } : {}),
        sourceRanges: evt.sourceRanges.map((r) => ({ ...r })),
      })),
    );
    setContinuationDraft(activeChapter.continuation);
    setSaveError(null);
    setEditing(true);
  };

  const handleSaveArchiveEdit = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await controller.call('archivesEdit', {
        gameId,
        chapterId: activeChapter.id,
        revision: activeChapter.revision,
        events: eventsDraft,
        continuation: continuationDraft,
      });
      setEditing(false);
      await controller.refreshSessionState(sessionId);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="tv-peer-tab-view" data-testid="tarven-timeline-view">
      <div className="tv-split-layout">
        <div className="tv-list-pane">
          {archivedChapters.map((ch) => (
            <button
              key={ch.id}
              type="button"
              className="tv-list-item"
              data-active={activeChapter.id === ch.id}
              onClick={() => {
                setSelectedChapterId(ch.id);
                setEditing(false);
                setSourceView(null);
              }}
            >
              <span>{ch.title}</span>
              <span className="tv-badge">{ch.kind === 'episode' ? '单元剧' : '主线'}</span>
            </button>
          ))}
        </div>

        <div className="tv-detail-pane">
          <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0 }}>{activeChapter.title}</h2>
            {!editing ? (
              <Button variant="outline" size="sm" onClick={startEditMode}>
                编辑事件
              </Button>
            ) : (
              <div className="tv-chip-row">
                <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  取消编辑
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={saving}
                  onClick={handleSaveArchiveEdit}
                >
                  {saving ? '保存中…' : '保存事件'}
                </Button>
              </div>
            )}
          </div>

          {saveError && <div className="tv-dock-banner-error">{saveError}</div>}

          {!editing ? (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {activeChapter.events.map((evt) => (
                  <div key={evt.id} className="tv-event-card">
                    <SafeMarkdown text={evt.text} />
                    <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                      <div className="tv-chip-row">
                        {evt.ownerIds.map((ownerId) => (
                          <button
                            key={ownerId}
                            type="button"
                            className="tv-chip"
                            onClick={() => jumpToOwner(ownerId)}
                          >
                            {subjectNames.get(ownerId) ?? ownerId}
                          </button>
                        ))}
                      </div>
                      <div className="tv-chip-row">
                        {evt.sourceRanges.map((r, idx) => (
                          <span key={idx} className="tv-badge">
                            {r.startLine}:{r.endLine}
                          </span>
                        ))}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void openSourceRanges(evt.sourceRanges)}
                        >
                          查看原文
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {sourceView && sourceView.chapterId === activeChapter.id && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                    <strong>章节原文对照</strong>
                    <Button variant="ghost" size="sm" onClick={() => setSourceView(null)}>
                      收起原文
                    </Button>
                  </div>
                  <div className="tv-source-viewer" data-testid="tarven-source-viewer">
                    {sourceView.lines.map((lineText, idx) => {
                      const lineNo = idx + 1;
                      const highlighted = isLineHighlighted(lineNo);
                      return (
                        <div
                          key={lineNo}
                          className="tv-source-line"
                          data-highlighted={highlighted ? 'true' : 'false'}
                        >
                          <span style={{ opacity: 0.55, userSelect: 'none' }}>{lineNo}</span>
                          <span>{lineText}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {activeChapter.continuation && (
                <div>
                  <h3 style={{ marginBottom: 6 }}>接续状态</h3>
                  <SafeMarkdown text={activeChapter.continuation} />
                </div>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {eventsDraft.map((evt, evtIdx) => (
                <div key={evt.id} className="tv-event-card">
                  <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 12, fontWeight: 500 }}>事件 #{evtIdx + 1}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={eventsDraft.length <= 1}
                      onClick={() =>
                        setEventsDraft((prev) => prev.filter((_, i) => i !== evtIdx))
                      }
                    >
                      删除事件
                    </Button>
                  </div>

                  <textarea
                    className="tv-textarea"
                    value={evt.text}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEventsDraft((prev) =>
                        prev.map((item, i) => (i === evtIdx ? { ...item, text: val } : item)),
                      );
                    }}
                  />

                  <div className="tv-chip-row">
                    <span style={{ fontSize: 12 }}>归属人物/主体：</span>
                    {(dashboard.subjects ?? []).map((subj) => {
                      const active = evt.ownerIds.includes(subj.id);
                      return (
                        <button
                          key={subj.id}
                          type="button"
                          className="tv-chip"
                          aria-pressed={active}
                          onClick={() =>
                            setEventsDraft((prev) =>
                              prev.map((item, i) => {
                                if (i !== evtIdx) return item;
                                const nextOwners = active
                                  ? item.ownerIds.filter((id) => id !== subj.id)
                                  : [...item.ownerIds, subj.id];
                                return { ...item, ownerIds: nextOwners };
                              }),
                            )
                          }
                        >
                          {subj.name}
                        </button>
                      );
                    })}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span style={{ fontSize: 12 }}>原文行号范围：</span>
                    {evt.sourceRanges.map((range, rIdx) => (
                      <div key={rIdx} className="tv-chip-row">
                        <input
                          type="number"
                          className="tv-input"
                          style={{ width: 88 }}
                          min={1}
                          value={range.startLine}
                          onChange={(e) => {
                            const startLine = Math.max(1, Number(e.target.value) || 1);
                            setEventsDraft((prev) =>
                              prev.map((item, i) =>
                                i === evtIdx
                                  ? {
                                      ...item,
                                      sourceRanges: item.sourceRanges.map((sr, j) =>
                                        j === rIdx ? { ...sr, startLine } : sr,
                                      ),
                                    }
                                  : item,
                              ),
                            );
                          }}
                        />
                        <span>:</span>
                        <input
                          type="number"
                          className="tv-input"
                          style={{ width: 88 }}
                          min={1}
                          value={range.endLine}
                          onChange={(e) => {
                            const endLine = Math.max(1, Number(e.target.value) || 1);
                            setEventsDraft((prev) =>
                              prev.map((item, i) =>
                                i === evtIdx
                                  ? {
                                      ...item,
                                      sourceRanges: item.sourceRanges.map((sr, j) =>
                                        j === rIdx ? { ...sr, endLine } : sr,
                                      ),
                                    }
                                  : item,
                              ),
                            );
                          }}
                        />
                        {evt.sourceRanges.length > 1 && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              setEventsDraft((prev) =>
                                prev.map((item, i) =>
                                  i === evtIdx
                                    ? {
                                        ...item,
                                        sourceRanges: item.sourceRanges.filter((_, j) => j !== rIdx),
                                      }
                                    : item,
                                ),
                              )
                            }
                          >
                            移除范围
                          </Button>
                        )}
                      </div>
                    ))}
                    <div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setEventsDraft((prev) =>
                            prev.map((item, i) =>
                              i === evtIdx
                                ? {
                                    ...item,
                                    sourceRanges: [...item.sourceRanges, { startLine: 1, endLine: 1 }],
                                  }
                                : item,
                            ),
                          )
                        }
                      >
                        + 添加行号范围
                      </Button>
                    </div>
                  </div>
                </div>
              ))}

              <div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setEventsDraft((prev) => [
                      ...prev,
                      {
                        id: `evt-${Date.now()}`,
                        chapterId: activeChapter.id,
                        text: '',
                        ownerIds: ['protagonist'],
                        sourceRanges: [{ startLine: 1, endLine: 1 }],
                      },
                    ])
                  }
                >
                  + 新增事件
                </Button>
              </div>

              <div>
                <label style={{ fontSize: 13, fontWeight: 500 }}>接续状态</label>
                <textarea
                  className="tv-textarea"
                  value={continuationDraft}
                  onChange={(e) => setContinuationDraft(e.target.value)}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
