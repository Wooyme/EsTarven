import { useEffect, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { cleanNarrativeMarkdown, SafeMarkdown } from './markdown.tsx';
import { OBSERVER_DOMAINS, type ObserverDomain } from './remote.ts';
import { type TarvenUiController, useTarvenStore } from './store.ts';

export interface PreferencesViewProps {
  sessionId: string;
  controller: TarvenUiController;
}

const DOMAIN_TITLES: Record<ObserverDomain, string> = {
  character: '人物偏好',
  plot: '情节偏好',
  world: '世界观偏好',
  scene: '场景偏好',
  writing: '文笔偏好',
};

export function TarvenPreferencesTabView({ sessionId, controller }: PreferencesViewProps) {
  const dashboard = useTarvenStore(controller, (s) => s.dashboards.get(sessionId));
  const [selectedSubTab, setSelectedSubTab] = useState<'direction' | 'longterm'>();
  const [directionInput, setDirectionInput] = useState('');
  const [longTermDomain, setLongTermDomain] = useState<ObserverDomain>('plot');
  const [longTermInput, setLongTermInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void controller.refreshSessionState(sessionId);
  }, [controller, sessionId]);

  const game = dashboard?.game;
  if (!game) {
    return (
      <div className="tv-peer-tab-view">
        <div className="tv-detail-pane">当前会话尚未绑定故事篇章。</div>
      </div>
    );
  }

  const combinedLongTermMarkdown = (() => {
    const blocks: string[] = [];
    for (const domain of OBSERVER_DOMAINS) {
      const raw = dashboard?.summaries?.[domain] ?? '';
      const cleaned = cleanNarrativeMarkdown(raw)
        .replace(/^#\s*当前偏好摘要\s*/m, '')
        .trim();
      if (cleaned) {
        blocks.push(`## ${DOMAIN_TITLES[domain]}\n\n${cleaned}`);
      }
    }
    if (blocks.length > 0) return blocks.join('\n\n');
    return cleanNarrativeMarkdown(dashboard?.profileMd)
      .replace(/^#\s+阅读偏好画像[ \t]*(?:\n|$)/, '')
      .trim();
  })();
  const subTab = selectedSubTab ??
    (game.coCreationSessionId === sessionId && combinedLongTermMarkdown ? 'longterm' : 'direction');

  return (
    <div className="tv-peer-tab-view" data-testid="tarven-preferences-view">
      <div className="tv-subtab-bar" role="tablist" aria-label="阅读偏好分类">
        <button
          type="button"
          role="tab"
          className="tv-subtab-btn"
          aria-selected={subTab === 'direction'}
          onClick={() => {
            setSelectedSubTab('direction');
            setNotice(null);
          }}
        >
          本篇故事基调
        </button>
        <button
          type="button"
          role="tab"
          className="tv-subtab-btn"
          aria-selected={subTab === 'longterm'}
          onClick={() => {
            setSelectedSubTab('longterm');
            setNotice(null);
          }}
        >
          阅读偏好
        </button>
      </div>

      {subTab === 'direction' ? (
        <div className="tv-detail-pane">
          <SafeMarkdown
            text={dashboard?.worldFiles.directionMd}
            emptyText="本篇尚未设置特定故事基调，可随时在下方补充。"
          />
          <div className="tv-pref-box">
            <div style={{ fontSize: 13, fontWeight: 500 }}>调整本篇故事基调（仅作用于当前篇章）</div>
            <textarea
              className="tv-textarea"
              placeholder="例如：本篇希望保持轻松日常节奏，多写市井烟火细节…"
              value={directionInput}
              onChange={(e) => setDirectionInput(e.target.value)}
            />
            <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12 }}>{notice ?? ''}</span>
              <div className="tv-chip-row">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={submitting || !directionInput.trim()}
                  onClick={async () => {
                    setSubmitting(true);
                    setNotice(null);
                    try {
                      await controller.call('preferenceCorrection', {
                        dshSessionId: sessionId,
                        gameId: game.gameId,
                        scope: 'current_game',
                        action: 'replace',
                        directive: directionInput.trim(),
                      });
                      setDirectionInput('');
                      setNotice('已替换本篇故事基调');
                      await controller.refreshSessionState(sessionId);
                    } catch (err) {
                      setNotice(err instanceof Error ? err.message : '更新失败');
                    } finally {
                      setSubmitting(false);
                    }
                  }}
                >
                  覆盖基调
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={submitting || !directionInput.trim()}
                  onClick={async () => {
                    setSubmitting(true);
                    setNotice(null);
                    try {
                      await controller.call('preferenceCorrection', {
                        dshSessionId: sessionId,
                        gameId: game.gameId,
                        scope: 'current_game',
                        action: 'append',
                        directive: directionInput.trim(),
                      });
                      setDirectionInput('');
                      setNotice('已追加到本篇故事基调');
                      await controller.refreshSessionState(sessionId);
                    } catch (err) {
                      setNotice(err instanceof Error ? err.message : '更新失败');
                    } finally {
                      setSubmitting(false);
                    }
                  }}
                >
                  追加基调
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="tv-detail-pane">
          <SafeMarkdown
            text={combinedLongTermMarkdown}
            emptyText="尚未积累长期阅读偏好总结，你可在阅读过程中随时评价或在此直接补充。"
          />
          <div className="tv-pref-box">
            <div style={{ fontSize: 13, fontWeight: 500 }}>补充或修正长期阅读偏好</div>
            <div className="tv-chip-row">
              <label style={{ fontSize: 12 }}>偏好领域：</label>
              <select
                className="tv-select"
                style={{ width: 'auto' }}
                value={longTermDomain}
                onChange={(e) => setLongTermDomain(e.target.value as ObserverDomain)}
              >
                {OBSERVER_DOMAINS.map((domain) => (
                  <option key={domain} value={domain}>
                    {DOMAIN_TITLES[domain]}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              className="tv-textarea"
              placeholder="输入希望长期记住或修正的阅读偏好说明…"
              value={longTermInput}
              onChange={(e) => setLongTermInput(e.target.value)}
            />
            <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12 }}>{notice ?? ''}</span>
              <Button
                variant="primary"
                size="sm"
                disabled={submitting || !longTermInput.trim()}
                onClick={async () => {
                  setSubmitting(true);
                  setNotice(null);
                  try {
                    await controller.call('preferenceCorrection', {
                      dshSessionId: sessionId,
                      gameId: game.gameId,
                      domain: longTermDomain,
                      scope: 'long_term',
                      directive: longTermInput.trim(),
                    });
                    setLongTermInput('');
                    setNotice('已提交长期偏好修正，正在后台更新总结');
                  } catch (err) {
                    setNotice(err instanceof Error ? err.message : '提交失败');
                  } finally {
                    setSubmitting(false);
                  }
                }}
              >
                提交偏好修正
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
