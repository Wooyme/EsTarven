import { useEffect, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type { CharacterCard, DashboardState, SceneCard } from './remote.ts';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface ChapterSetupViewProps {
  controller: TarvenUiController;
}

/**
 * Full-page view (`main` key `'tarven-chapter-setup'`) for launching an `episode` (`单元剧`) chapter.
 * Per `AGENTS.md` #2 & Decision A4: uses full workspace area (never Modal), fixing existing characters
 * and one existing location for the episode.
 */
export function TarvenChapterSetupView({ controller }: ChapterSetupViewProps) {
  const target = useTarvenStore(controller, (s) => s.chapterSetupTarget);
  const [state, setState] = useState<DashboardState | null>(null);
  const [selectedCharacters, setSelectedCharacters] = useState<string[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState<string>('');
  const [opening, setOpening] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSelectedCharacters([]);
    setSelectedLocationId('');
    setOpening('');
    const load = target.workspaceId
      ? controller.call('workspaceState', { workspaceId: target.workspaceId })
      : controller.call('state', { gameId: target.gameId });
    void load
      .then((res) => {
        if (cancelled) return;
        setState(res);
        const locs = (res?.cards ?? []).filter((c): c is SceneCard => c.type === 'location');
        if (locs[0]) setSelectedLocationId(locs[0].id);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取世界档案失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [controller, target]);

  if (!target) {
    return (
      <div className="tv-peer-tab-view">
        <div className="tv-detail-pane">请从左侧工作区右键菜单选择「开启新单元剧」。</div>
      </div>
    );
  }

  const characters = (state?.cards ?? []).filter(
    (c): c is CharacterCard => c.type === 'character' && c.id !== 'protagonist',
  );
  const locations = (state?.cards ?? []).filter((c): c is SceneCard => c.type === 'location');

  const canLaunch =
    !submitting &&
    !loading &&
    selectedCharacters.length > 0 &&
    Boolean(selectedLocationId);

  const handleLaunch = async () => {
    if (!canLaunch) return;
    setSubmitting(true);
    setError(null);
    try {
      await controller.launchEpisodeChapter({
        gameId: state?.game?.gameId ?? target.gameId,
        workspaceId: target.workspaceId || state?.game?.workspaceId,
        characterIds: selectedCharacters,
        locationId: selectedLocationId,
        opening: opening.trim() || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '开启单元剧失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tv-peer-tab-view" data-testid="tarven-chapter-setup-view">
      <div className="tv-detail-pane">
        <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>
            开启新单元剧{state?.game?.title ? ` · 《${state.game.title}》` : ''}
          </h2>
          <Button variant="ghost" size="sm" onClick={() => controller.closeChapterSetup()}>
            返回对话
          </Button>
        </div>

        <p style={{ fontSize: 13, opacity: 0.82 }}>
          单元剧使用固定登场人物与单一已有场景独立展开日常或支线互动，不会修改主线人物关系、主体目录或世界设定。
        </p>

        {error && <div className="tv-dock-banner-error">{error}</div>}

        {loading ? (
          <div>正在读取可用人物与地点…</div>
        ) : (
          <>
            <div>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
                1. 选择参与人物（可多选，至少 1 位）
              </div>
              {characters.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.75 }}>
                  当前篇章尚无已收录人物档案，请先在主线故事中结识具名人物。
                </div>
              ) : (
                <div className="tv-chip-row">
                  {characters.map((char) => {
                    const checked = selectedCharacters.includes(char.id);
                    return (
                      <button
                        key={char.id}
                        type="button"
                        className="tv-chip"
                        aria-pressed={checked}
                        onClick={() =>
                          setSelectedCharacters((prev) =>
                            checked ? prev.filter((id) => id !== char.id) : [...prev, char.id],
                          )
                        }
                      >
                        {char.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
                2. 选择发生地点（单选）
              </div>
              {locations.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.75 }}>
                  当前篇章尚无已收录场景档案，请先在主线故事中进入场景。
                </div>
              ) : (
                <select
                  className="tv-select"
                  value={selectedLocationId}
                  onChange={(e) => setSelectedLocationId(e.target.value)}
                >
                  {locations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name}（{loc.spaceType}）
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
                3. 开篇情境提示（可选）
              </div>
              <textarea
                className="tv-textarea"
                placeholder="例如：午后骤雨，大家在屋檐下避雨闲聊…（留空则由叙事自然开场）"
                value={opening}
                onChange={(e) => setOpening(e.target.value)}
              />
            </div>

            <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={() => controller.closeChapterSetup()}>
                取消
              </Button>
              <Button variant="primary" size="sm" disabled={!canLaunch} onClick={handleLaunch}>
                {submitting ? '正在创建单元剧…' : '开启单元剧'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
