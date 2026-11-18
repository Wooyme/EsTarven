import { useEffect, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type { CharacterCard, DashboardState, SceneCard } from './remote.ts';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface ChapterSetupViewProps {
  controller: TarvenUiController;
}

/**
 * Full-page view (`main` key `'tarven-chapter-setup'`) for launching either a next `mainline`
 * (`主线章节`) or an `episode` (`单元剧`) chapter.
 * Per `AGENTS.md` #2 & Decision A4: uses full workspace area (never Modal).
 * - `mainline`: lets player select which existing full characters (`world/characters/*.md`, excluding
 *   simple subjects and `protagonist`) enter the next chapter, pre-selected from the previous mainline
 *   chapter's archive recommendation (`nextCharacterIds`). Supports 0 characters (solo protagonist).
 * - `episode`: fixes >=1 existing characters and 1 existing location.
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

  const mode = target?.mode ?? 'episode';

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
        const validChars = new Set(
          (res?.cards ?? [])
            .filter((c): c is CharacterCard => c.type === 'character' && c.id !== 'protagonist')
            .map((c) => c.id),
        );
        if ((target.mode ?? 'episode') === 'mainline') {
          const lastArchivedMainline = (res?.chapters ?? [])
            .filter((c) => c.kind === 'mainline' && c.status === 'archived')
            .at(-1);
          const defaults = (lastArchivedMainline?.nextCharacterIds ?? []).filter((id) =>
            validChars.has(id),
          );
          setSelectedCharacters(defaults);
        } else {
          const locs = (res?.cards ?? []).filter((c): c is SceneCard => c.type === 'location');
          if (locs[0]) setSelectedLocationId(locs[0].id);
        }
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
        <div className="tv-detail-pane">请从已归档章节底部或左侧工作区右键菜单选择开启新章节。</div>
      </div>
    );
  }

  const characters = (state?.cards ?? []).filter(
    (c): c is CharacterCard => c.type === 'character' && c.id !== 'protagonist',
  );
  const locations = (state?.cards ?? []).filter((c): c is SceneCard => c.type === 'location');
  const lastArchivedMainline = (state?.chapters ?? [])
    .filter((c) => c.kind === 'mainline' && c.status === 'archived')
    .at(-1);
  const recommendedIds = new Set(lastArchivedMainline?.nextCharacterIds ?? []);

  const canLaunch =
    !submitting &&
    !loading &&
    (mode === 'mainline' || (selectedCharacters.length > 0 && Boolean(selectedLocationId)));

  const handleLaunch = async () => {
    if (!canLaunch) return;
    setSubmitting(true);
    setError(null);
    try {
      const gameId = state?.game?.gameId ?? target.gameId;
      const workspaceId = target.workspaceId || state?.game?.workspaceId;
      if (mode === 'mainline') {
        await controller.launchOrEnterNextMainlineChapter(
          gameId,
          workspaceId,
          opening.trim() || undefined,
          selectedCharacters,
        );
      } else {
        await controller.launchEpisodeChapter({
          gameId,
          workspaceId,
          characterIds: selectedCharacters,
          locationId: selectedLocationId,
          opening: opening.trim() || undefined,
        });
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : mode === 'mainline'
            ? '开启主线章节失败'
            : '开启单元剧失败',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tv-peer-tab-view" data-testid="tarven-chapter-setup-view">
      <div className="tv-detail-pane">
        <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>
            {mode === 'mainline' ? '开启新主线章节' : '开启新单元剧'}
            {state?.game?.title ? ` · 《${state.game.title}》` : ''}
          </h2>
          <Button variant="ghost" size="sm" onClick={() => controller.closeChapterSetup()}>
            返回对话
          </Button>
        </div>

        <p style={{ fontSize: 13, opacity: 0.82 }}>
          {mode === 'mainline'
            ? '选择进入下一章的登场人物（仅限已建档人物，主体不算人物；也可不选以独自行动）。已根据上一章剧情与你的角色偏好默认勾选建议人物。'
            : '单元剧使用固定登场人物与单一已有场景独立展开日常或支线互动，不会修改主线人物关系、主体目录或世界设定。'}
        </p>

        {error && <div className="tv-dock-banner-error">{error}</div>}

        {loading ? (
          <div>正在读取可用人物与地点…</div>
        ) : (
          <>
            <div>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
                {mode === 'mainline'
                  ? '1. 选择进入下一章的人物（可多选，也可不选独自行动）'
                  : '1. 选择参与人物（可多选，至少 1 位）'}
              </div>
              {characters.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.75 }}>
                  {mode === 'mainline'
                    ? '当前篇章尚无已建档人物档案（简单主体不算人物），主角将直接开启下一章。'
                    : '当前篇章尚无已收录人物档案，请先在主线故事中结识具名人物。'}
                </div>
              ) : (
                <div className="tv-chip-row">
                  {characters.map((char) => {
                    const checked = selectedCharacters.includes(char.id);
                    const isRecommended = mode === 'mainline' && recommendedIds.has(char.id);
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
                        {isRecommended ? '（推荐）' : ''}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {mode === 'episode' && (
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
            )}

            <div>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
                {mode === 'mainline' ? '2. 开篇情境提示（可选）' : '3. 开篇情境提示（可选）'}
              </div>
              <textarea
                className="tv-textarea"
                placeholder={
                  mode === 'mainline'
                    ? '例如：次日清晨准备动身前往码头…（留空则顺接上一章处境自然开场）'
                    : '例如：午后骤雨，大家在屋檐下避雨闲聊…（留空则由叙事自然开场）'
                }
                value={opening}
                onChange={(e) => setOpening(e.target.value)}
              />
            </div>

            <div className="tv-chip-row" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={() => controller.closeChapterSetup()}>
                取消
              </Button>
              <Button variant="primary" size="sm" disabled={!canLaunch} onClick={handleLaunch}>
                {submitting
                  ? mode === 'mainline'
                    ? '正在创建主线章节…'
                    : '正在创建单元剧…'
                  : mode === 'mainline'
                    ? '开启新主线章节'
                    : '开启单元剧'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
