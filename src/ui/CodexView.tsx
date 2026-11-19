import { useEffect, useMemo, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeMarkdown } from './markdown.tsx';
import type {
  CharacterCard,
  FeedbackPolarity,
  SceneCard,
  SubjectRecord,
  WorldSettingCard,
} from './remote.ts';
import { type CodexSubTab, type TavernUiController, useTavernStore } from './store.ts';

export interface CodexViewProps {
  sessionId: string;
  controller: TavernUiController;
  viewRequest?: { readonly view: string; readonly focus: string } | null;
  completeViewRequest?: () => void;
}

interface CodexPrefFormProps {
  label: string;
  mode: 'character' | 'scene' | 'world';
  onSubmit: (payload: {
    polarity: FeedbackPolarity;
    continueSeeingRating?: 'more' | 'normal' | 'less';
    exploreMore?: boolean;
    freeText: string;
  }) => Promise<void>;
}

function CodexPreferenceBox({ label, mode, onSubmit }: CodexPrefFormProps) {
  const [polarity, setPolarity] = useState<FeedbackPolarity | null>(null);
  const [frequency, setFrequency] = useState<'more' | 'normal' | 'less' | undefined>(undefined);
  const [exploreMore, setExploreMore] = useState<boolean | undefined>(undefined);
  const [freeText, setFreeText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const canSubmit =
    !submitting &&
    (polarity !== null ||
      frequency !== undefined ||
      exploreMore !== undefined ||
      freeText.trim().length > 0);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setNotice(null);
    try {
      await onSubmit({
        polarity: polarity ?? (freeText.trim() ? 'dislike' : 'undetermined'),
        ...(mode === 'character' && frequency ? { continueSeeingRating: frequency } : {}),
        ...(mode === 'scene' && exploreMore !== undefined ? { exploreMore } : {}),
        freeText: freeText.trim(),
      });
      setFreeText('');
      setNotice('已记录阅读偏好，后台分析中');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const stances: { value: FeedbackPolarity; text: string }[] = [
    { value: 'like', text: '很吸引我' },
    { value: 'dislike', text: '不太感冒' },
    { value: 'uninterested', text: '略显平淡' },
  ];

  return (
    <div className="tv-pref-box">
      <div style={{ fontSize: 13, fontWeight: 500 }}>{label}</div>
      <div className="tv-chip-row">
        {stances.map((item) => (
          <button
            key={item.value}
            type="button"
            className="tv-chip"
            aria-pressed={polarity === item.value}
            onClick={() => setPolarity(polarity === item.value ? null : item.value)}
          >
            {item.text}
          </button>
        ))}
      </div>

      {mode === 'character' && (
        <div className="tv-chip-row">
          {(
            [
              ['more', '多些对手戏与出场'],
              ['normal', '顺其自然'],
              ['less', '减少登场'],
            ] as const
          ).map(([val, text]) => (
            <button
              key={val}
              type="button"
              className="tv-chip"
              aria-pressed={frequency === val}
              onClick={() => setFrequency(frequency === val ? undefined : val)}
            >
              {text}
            </button>
          ))}
        </div>
      )}

      {mode === 'scene' && (
        <div className="tv-chip-row">
          {(
            [
              [true, '希望深入探索'],
              [false, '暂不深入'],
            ] as const
          ).map(([val, text]) => (
            <button
              key={String(val)}
              type="button"
              className="tv-chip"
              aria-pressed={exploreMore === val}
              onClick={() => setExploreMore(exploreMore === val ? undefined : val)}
            >
              {text}
            </button>
          ))}
        </div>
      )}

      <textarea
        className="tv-textarea"
        data-testid="tavern-codex-optional-input"
        placeholder="补充你的具体感受或偏好说明（可选）"
        value={freeText}
        onChange={(e) => setFreeText(e.target.value)}
      />

      <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
        <span style={{ fontSize: 12, opacity: 0.8 }}>{notice ?? ''}</span>
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={handleSubmit}>
          {submitting ? '提交中…' : '提交偏好'}
        </Button>
      </div>
    </div>
  );
}

export function TavernCodexTabView({
  sessionId,
  controller,
  viewRequest,
  completeViewRequest,
}: CodexViewProps) {
  const dashboard = useTavernStore(controller, (s) => s.dashboards.get(sessionId));
  const codexFocus = useTavernStore(controller, (s) => s.codexFocus);
  const [subTab, setSubTab] = useState<CodexSubTab>('character');
  const [selectedCharId, setSelectedCharId] = useState<string>('');
  const [selectedSceneId, setSelectedSceneId] = useState<string>('');
  const [selectedWorldId, setSelectedWorldId] = useState<string>('world');
  const [collapsedSceneIds, setCollapsedSceneIds] = useState<Set<string>>(() => new Set());

  // Player character edit state
  const [editingPlayer, setEditingPlayer] = useState(false);
  const [playerNameDraft, setPlayerNameDraft] = useState('');
  const [playerDescDraft, setPlayerDescDraft] = useState('');
  const [playerSaveNotice, setPlayerSaveNotice] = useState<string | null>(null);

  useEffect(() => {
    void controller.refreshSessionState(sessionId);
  }, [controller, sessionId]);

  useEffect(() => {
    const focus = codexFocus ?? (viewRequest?.view === 'tavern-codex' && viewRequest.focus
      ? (() => {
          const [rawTab, rawId] = viewRequest.focus.split(':');
          if (rawTab === 'player' || rawTab === 'character' || rawTab === 'location' || rawTab === 'world') {
            return { subTab: rawTab, entityId: rawId || undefined };
          }
          return null;
        })()
      : null);
    if (!focus) return;
    controller.consumeCodexFocus();
    setSubTab(focus.subTab);
    if (focus.subTab === 'character' && focus.entityId) setSelectedCharId(focus.entityId);
    if (focus.subTab === 'location' && focus.entityId) setSelectedSceneId(focus.entityId);
    if (focus.subTab === 'world' && focus.entityId) setSelectedWorldId(focus.entityId);
    completeViewRequest?.();
  }, [codexFocus, viewRequest, controller, completeViewRequest]);

  const game = dashboard?.game ?? null;
  const characters = useMemo(
    () =>
      (dashboard?.cards.filter((c): c is CharacterCard => c.type === 'character') ?? []).filter(
        (c) => c.id !== 'protagonist',
      ),
    [dashboard?.cards],
  );
  const scenes = useMemo(
    () => dashboard?.cards.filter((c): c is SceneCard => c.type === 'location') ?? [],
    [dashboard?.cards],
  );
  const worldSettings = useMemo(
    () => dashboard?.cards.filter((c): c is WorldSettingCard => c.type === 'world_setting') ?? [],
    [dashboard?.cards],
  );

  const characterEntries = useMemo(() => {
    const byId = new Map<
      string,
      { id: string; name: string; kindLabel: '人物档案' | '主体资料'; card?: CharacterCard; subject?: SubjectRecord }
    >();
    for (const card of characters) {
      byId.set(card.id, { id: card.id, name: card.name, kindLabel: '人物档案', card });
    }
    for (const subj of dashboard?.subjects ?? []) {
      if (subj.id === 'protagonist') continue;
      const existing = byId.get(subj.id);
      if (existing) {
        existing.subject = subj;
      } else {
        byId.set(subj.id, { id: subj.id, name: subj.name, kindLabel: '主体资料', subject: subj });
      }
    }
    return [...byId.values()];
  }, [characters, dashboard?.subjects]);

  const activeChar =
    characterEntries.find((e) => e.id === selectedCharId) ?? characterEntries[0] ?? null;

  const currentSceneId = dashboard?.sceneState?.currentSceneId ?? null;
  const activeScene =
    scenes.find((s) => s.id === selectedSceneId) ??
    (currentSceneId ? scenes.find((s) => s.id === currentSceneId) : undefined) ??
    scenes[0] ??
    null;

  // Auto-expand ancestor chain of currentSceneId
  useEffect(() => {
    if (!currentSceneId || scenes.length === 0) return;
    const byId = new Map(scenes.map((s) => [s.id, s]));
    const toExpand = new Set<string>();
    let cursor = byId.get(currentSceneId);
    while (cursor?.parentSceneId) {
      toExpand.add(cursor.parentSceneId);
      cursor = byId.get(cursor.parentSceneId);
    }
    if (toExpand.size > 0) {
      setCollapsedSceneIds((prev) => {
        const next = new Set(prev);
        for (const id of toExpand) next.delete(id);
        return next;
      });
    }
  }, [currentSceneId, scenes]);

  if (!game) {
    return (
      <div className="tv-peer-tab-view">
        <div className="tv-detail-pane">当前会话尚未绑定故事篇章。可从左侧「开启新篇」开始一段新故事。</div>
      </div>
    );
  }

  const renderSceneTree = (parentId: string | null, depth = 0): React.ReactNode => {
    const children = scenes.filter((s) => (s.parentSceneId ?? null) === parentId);
    if (children.length === 0) return null;
    return children.map((node) => {
      const hasKids = scenes.some((s) => s.parentSceneId === node.id);
      const collapsed = collapsedSceneIds.has(node.id);
      const isCurrent = node.id === currentSceneId;
      return (
        <div key={node.id} style={{ paddingLeft: depth * 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {hasKids && (
              <button
                type="button"
                className="tv-chip"
                style={{ padding: '2px 6px' }}
                aria-label={collapsed ? '展开子空间' : '折叠子空间'}
                onClick={() =>
                  setCollapsedSceneIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(node.id)) next.delete(node.id);
                    else next.add(node.id);
                    return next;
                  })
                }
              >
                {collapsed ? '▸' : '▾'}
              </button>
            )}
            <button
              type="button"
              className="tv-list-item"
              data-active={activeScene?.id === node.id}
              onClick={() => setSelectedSceneId(node.id)}
            >
              <span>{node.name}</span>
              {isCurrent && <span className="tv-badge">· 当前所在</span>}
            </button>
          </div>
          {hasKids && !collapsed && renderSceneTree(node.id, depth + 1)}
        </div>
      );
    });
  };

  const computeScenePath = (target: SceneCard): SceneCard[] => {
    const byId = new Map(scenes.map((s) => [s.id, s]));
    const chain: SceneCard[] = [];
    const seen = new Set<string>();
    let cur: SceneCard | undefined = target;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentSceneId ? byId.get(cur.parentSceneId) : undefined;
    }
    return chain;
  };

  const playerChar = dashboard?.playerCharacter ?? null;

  return (
    <div className="tv-peer-tab-view" data-testid="tavern-codex-view">
      <div className="tv-subtab-bar" role="tablist" aria-label="设定集分类">
        {(
          [
            ['player', '我的角色'],
            ['character', '登场人物'],
            ['location', '场景风物'],
            ['world', '世界背景'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            className="tv-subtab-btn"
            aria-selected={subTab === key}
            onClick={() => setSubTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {subTab === 'player' && (
        <div className="tv-detail-pane">
          {!game.coCreationConfirmed ? (
            <>
              <h3>我的角色（共创确认中）</h3>
              <p style={{ fontSize: 13, opacity: 0.85 }}>
                请在「对话」视图与共创引导确认你的姓名与角色设定；开启第一幕后可在此直接编辑维护。
              </p>
              {playerChar?.name && (
                <SafeMarkdown text={`# ${playerChar.name}\n\n${playerChar.description}`} />
              )}
            </>
          ) : editingPlayer ? (
            <>
              <h3>编辑我的角色</h3>
              <label style={{ fontSize: 12 }}>姓名</label>
              <input
                className="tv-input"
                value={playerNameDraft}
                onChange={(e) => setPlayerNameDraft(e.target.value)}
              />
              <label style={{ fontSize: 12 }}>角色设定与近况</label>
              <textarea
                className="tv-textarea"
                rows={6}
                value={playerDescDraft}
                onChange={(e) => setPlayerDescDraft(e.target.value)}
              />
              <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
                <Button variant="ghost" size="sm" onClick={() => setEditingPlayer(false)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={async () => {
                    try {
                      await controller.call('playerCharacterUpdate', {
                        dshSessionId: sessionId,
                        gameId: game.gameId,
                        revision: playerChar?.revision ?? 1,
                        name: playerNameDraft,
                        description: playerDescDraft,
                      });
                      setEditingPlayer(false);
                      setPlayerSaveNotice('角色资料已保存');
                      await controller.refreshSessionState(sessionId);
                    } catch (err) {
                      setPlayerSaveNotice(err instanceof Error ? err.message : '保存失败');
                    }
                  }}
                >
                  保存角色资料
                </Button>
              </div>
              {playerSaveNotice && <div style={{ fontSize: 12 }}>{playerSaveNotice}</div>}
            </>
          ) : (
            <>
              <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0 }}>{playerChar?.name || '主角'}</h2>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPlayerNameDraft(playerChar?.name ?? '');
                    setPlayerDescDraft(playerChar?.description ?? '');
                    setPlayerSaveNotice(null);
                    setEditingPlayer(true);
                  }}
                >
                  编辑资料
                </Button>
              </div>
              <SafeMarkdown text={playerChar?.description} emptyText="暂无角色描述" />
              {playerSaveNotice && <div style={{ fontSize: 12 }}>{playerSaveNotice}</div>}
            </>
          )}
        </div>
      )}

      {subTab === 'character' && (
        <div className="tv-split-layout">
          <div className="tv-list-pane">
            {characterEntries.length === 0 ? (
              <div style={{ fontSize: 13, opacity: 0.75, padding: 8 }}>尚无已登场人物</div>
            ) : (
              characterEntries.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="tv-list-item"
                  data-active={activeChar?.id === entry.id}
                  onClick={() => setSelectedCharId(entry.id)}
                >
                  <span>{entry.name}</span>
                  <span className="tv-badge">{entry.kindLabel}</span>
                </button>
              ))
            )}
          </div>

          <div className="tv-detail-pane">
            {!activeChar ? (
              <div>随着故事推进，登场人物与相关主体会自动收录于此。</div>
            ) : (
              <>
                <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0 }}>{activeChar.name}</h2>
                  <span className="tv-badge">{activeChar.kindLabel}</span>
                </div>

                {activeChar.card ? (
                  <SafeMarkdown text={activeChar.card.content} />
                ) : (
                  <SafeMarkdown
                    text={[
                      activeChar.subject?.knownFacts ? `## 已知信息\n\n${activeChar.subject.knownFacts}` : '',
                      activeChar.subject?.heldItemsAndInfo
                        ? `## 相关线索与物品\n\n${activeChar.subject.heldItemsAndInfo}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join('\n\n')}
                  />
                )}

                {(() => {
                  const deeds = (dashboard?.eventLogs ?? []).filter(
                    (e) =>
                      e.ownerIds.includes(activeChar.id) ||
                      (e.participantIds ?? []).includes(activeChar.id),
                  );
                  return (
                    <details>
                      <summary style={{ cursor: 'pointer', fontWeight: 500, fontSize: 13 }}>
                        事迹（{deeds.length}）
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
                        {deeds.length === 0 ? (
                          <div style={{ fontSize: 12, opacity: 0.75 }}>暂无已归档事迹</div>
                        ) : (
                          deeds.map((deed) => (
                            <div key={deed.id} className="tv-event-card">
                              <SafeMarkdown text={deed.text} />
                              <div className="tv-chip-row">
                                {deed.sourceRanges.map((r, idx) => (
                                  <span key={idx} className="tv-badge">
                                    {r.startLine}:{r.endLine}
                                  </span>
                                ))}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </details>
                  );
                })()}

                <CodexPreferenceBox
                  key={activeChar.id}
                  label={`对「${activeChar.name}」的偏好反馈`}
                  mode="character"
                  onSubmit={async ({ polarity, continueSeeingRating, freeText }) => {
                    await controller.call('feedback', {
                      dshSessionId: sessionId,
                      gameId: game.gameId,
                      uiEntry: 'character_card',
                      target: { type: 'character', id: activeChar.id },
                      polarity,
                      ...(continueSeeingRating ? { continueSeeingRating } : {}),
                      freeText,
                      explicitDomain: 'character',
                    });
                  }}
                />
              </>
            )}
          </div>
        </div>
      )}

      {subTab === 'location' && (
        <div className="tv-split-layout">
          <div className="tv-list-pane">
            {scenes.length === 0 ? (
              <div style={{ fontSize: 13, opacity: 0.75, padding: 8 }}>尚无已探索场景</div>
            ) : (
              renderSceneTree(null, 0)
            )}
          </div>

          <div className="tv-detail-pane">
            {!activeScene ? (
              <div>随着剧情推进，走过的场所与风物将呈现在空间树中。</div>
            ) : (
              <>
                <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0 }}>
                    {activeScene.name}
                    {activeScene.id === currentSceneId ? ' · 当前所在' : ''}
                  </h2>
                  <span className="tv-badge">{activeScene.spaceType}</span>
                </div>

                <div className="tv-chip-row" style={{ fontSize: 12 }}>
                  <span>空间路径：</span>
                  {computeScenePath(activeScene).map((node, idx, arr) => (
                    <span key={node.id}>
                      <button
                        type="button"
                        className="tv-chip"
                        onClick={() => setSelectedSceneId(node.id)}
                      >
                        {node.name}
                      </button>
                      {idx < arr.length - 1 ? ' / ' : ''}
                    </span>
                  ))}
                </div>

                {activeScene.ownerId && (
                  <div className="tv-chip-row" style={{ fontSize: 12 }}>
                    <span>相关归属：</span>
                    <button
                      type="button"
                      className="tv-chip"
                      onClick={() => {
                        if (activeScene.ownerId === 'protagonist') {
                          setSubTab('player');
                        } else {
                          setSubTab('character');
                          setSelectedCharId(activeScene.ownerId);
                        }
                      }}
                    >
                      {activeScene.ownerName || activeScene.ownerId}
                    </button>
                  </div>
                )}

                {(() => {
                  const childScenes = scenes.filter((s) => s.parentSceneId === activeScene.id);
                  const siblingScenes = scenes.filter(
                    (s) => s.parentSceneId === activeScene.parentSceneId && s.id !== activeScene.id,
                  );
                  return (
                    <>
                      {childScenes.length > 0 && (
                        <div className="tv-chip-row" style={{ fontSize: 12 }}>
                          <span>子空间：</span>
                          {childScenes.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              className="tv-chip"
                              onClick={() => setSelectedSceneId(c.id)}
                            >
                              {c.name}
                            </button>
                          ))}
                        </div>
                      )}
                      {siblingScenes.length > 0 && (
                        <div className="tv-chip-row" style={{ fontSize: 12 }}>
                          <span>同级空间：</span>
                          {siblingScenes.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              className="tv-chip"
                              onClick={() => setSelectedSceneId(s.id)}
                            >
                              {s.name}
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  );
                })()}

                <SafeMarkdown text={activeScene.content} />

                <CodexPreferenceBox
                  key={activeScene.id}
                  label={`对「${activeScene.name}」的场景偏好反馈`}
                  mode="scene"
                  onSubmit={async ({ polarity, exploreMore, freeText }) => {
                    await controller.call('feedback', {
                      dshSessionId: sessionId,
                      gameId: game.gameId,
                      uiEntry: 'location_card',
                      target: { type: 'location', id: activeScene.id },
                      polarity,
                      ...(exploreMore !== undefined ? { exploreMore } : {}),
                      freeText,
                      explicitDomain: 'scene',
                    });
                  }}
                />
              </>
            )}
          </div>
        </div>
      )}

      {subTab === 'world' && (
        <div className={worldSettings.length > 0 ? 'tv-split-layout' : undefined}>
          {worldSettings.length > 0 && (
            <div className="tv-list-pane">
              <button
                type="button"
                className="tv-list-item"
                data-active={selectedWorldId === 'world'}
                onClick={() => setSelectedWorldId('world')}
              >
                <span>世界总览</span>
              </button>
              {worldSettings.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="tv-list-item"
                  data-active={selectedWorldId === item.id}
                  onClick={() => setSelectedWorldId(item.id)}
                >
                  <span>{item.title}</span>
                </button>
              ))}
            </div>
          )}

          <div className="tv-detail-pane">
            {selectedWorldId === 'world' || !worldSettings.some((w) => w.id === selectedWorldId) ? (
              <>
                <SafeMarkdown text={dashboard?.worldFiles.worldMd} emptyText="尚未记录世界背景" />
                <CodexPreferenceBox
                  key="world-overview"
                  label="对世界背景的偏好反馈"
                  mode="world"
                  onSubmit={async ({ polarity, freeText }) => {
                    await controller.call('feedback', {
                      dshSessionId: sessionId,
                      gameId: game.gameId,
                      uiEntry: 'world_setting',
                      target: { type: 'world_setting', id: 'world' },
                      polarity,
                      freeText,
                      explicitDomain: 'world',
                    });
                  }}
                />
              </>
            ) : (
              (() => {
                const activeSetting = worldSettings.find((w) => w.id === selectedWorldId)!;
                return (
                  <>
                    <SafeMarkdown text={activeSetting.content} />
                    <CodexPreferenceBox
                      key={activeSetting.id}
                      label={`对「${activeSetting.title}」的设定偏好反馈`}
                      mode="world"
                      onSubmit={async ({ polarity, freeText }) => {
                        await controller.call('feedback', {
                          dshSessionId: sessionId,
                          gameId: game.gameId,
                          uiEntry: 'world_setting',
                          target: { type: 'world_setting', id: activeSetting.id },
                          polarity,
                          freeText,
                          explicitDomain: 'world',
                        });
                      }}
                    />
                  </>
                );
              })()
            )}
          </div>
        </div>
      )}
    </div>
  );
}
