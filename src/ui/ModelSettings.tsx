import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  IconRefreshOutlineRegular,
  Menu,
  type MenuEntry,
  SettingsForm,
  type SettingsFormLabels,
  type SettingsFormPathOp,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { normalizeSingleLine } from '../validators/conciseness.ts';
import {
  CHAT_SCENE_PRESETS,
  MODEL_ROLES,
  TONE_PRESETS,
  TONE_ROLES,
  findChatScenePreset,
  findTonePreset,
  type ModelRole,
  type ModelRoute,
  type ModelRoutes,
  type TonePreset,
  type ToneRole,
  type ToneRoutes,
} from './remote.ts';

export interface CatalogModelGroup {
  id: string;
  name: string;
  models: readonly { id: string; name: string }[];
}

export interface CatalogProviderFailure {
  id: string;
  name: string;
  message: string;
}

export interface ModelSettingsConfigSource {
  getSnapshot(): {
    status: 'loading' | 'ready' | 'unavailable';
    value?: Record<string, unknown>;
    user?: unknown;
    writable: boolean;
    revision: number | undefined;
  };
  subscribe?: (listener: () => void) => () => void;
  mutate(ops: readonly SettingsFormPathOp[], expectedRevision?: number): Promise<boolean>;
}

export interface ModelSettingsProps {
  view: 'summary' | 'page';
  form?: {
    readonly state: ReturnType<ModelSettingsConfigSource['getSnapshot']>;
    readonly mutate: ModelSettingsConfigSource['mutate'];
  };
  fallbackForm?: ModelSettingsConfigSource;
  fetchModelCatalog: () => Promise<{
    groups: readonly CatalogModelGroup[];
    failures: readonly CatalogProviderFailure[];
  }>;
}

const FORM_LABELS: SettingsFormLabels = {
  unavailable: '当前环境未启用插件配置存储。',
  readOnly: '当前配置文件为只读状态，无法保存模型与语气设置。',
  saveFailed: '保存配置失败，请刷新后重试。',
  save: '保存设置',
  saving: '保存中…',
};

const INHERIT_ITEM_ID = '__inherit_default__';
const DEFAULT_TONE_ITEM_ID = '__default_tone__';
const DEFAULT_SCENE_ITEM_ID = '__default_scene__';

function encodeSelection(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

function decodeSelection(id: string): ModelRoute | null {
  if (id === INHERIT_ITEM_ID) return null;
  try {
    const parsed = JSON.parse(id);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch {
    // Ignore malformed id
  }
  return null;
}

function extractStoredModels(raw: unknown): ModelRoutes {
  if (!raw || typeof raw !== 'object') return {};
  const modelsObj = (raw as Record<string, unknown>).models;
  if (!modelsObj || typeof modelsObj !== 'object') return {};
  const out: ModelRoutes = {};
  for (const role of Object.keys(MODEL_ROLES) as ModelRole[]) {
    const entry = (modelsObj as Record<string, unknown>)[role];
    if (entry && typeof entry === 'object') {
      const p = (entry as Record<string, unknown>).provider;
      const m = (entry as Record<string, unknown>).model;
      if (typeof p === 'string' && p.trim() && typeof m === 'string' && m.trim()) {
        out[role] = { provider: p.trim(), model: m.trim() };
      }
    }
  }
  return out;
}

function extractStoredTones(raw: unknown): ToneRoutes {
  if (!raw || typeof raw !== 'object') return {};
  const tonesObj = (raw as Record<string, unknown>).tones;
  if (!tonesObj || typeof tonesObj !== 'object') return {};
  const out: ToneRoutes = {};
  for (const role of Object.keys(TONE_ROLES) as ToneRole[]) {
    const val = (tonesObj as Record<string, unknown>)[role];
    if (typeof val === 'string') {
      const normalized = normalizeSingleLine(val);
      if (normalized) {
        out[role] = normalized;
      }
    }
  }
  return out;
}

function extractStoredScene(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const val = (raw as Record<string, unknown>).coCreationScene;
  return typeof val === 'string' ? normalizeSingleLine(val) : '';
}

export function ModelSettings({
  view,
  form,
  fallbackForm,
  fetchModelCatalog,
}: ModelSettingsProps) {
  const [fallbackTick, setFallbackTick] = useState(0);
  const [groups, setGroups] = useState<readonly CatalogModelGroup[]>([]);
  const [failures, setFailures] = useState<readonly CatalogProviderFailure[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [staged, setStaged] = useState<Partial<Record<ModelRole, ModelRoute | null>>>({});
  const [stagedTones, setStagedTones] = useState<Partial<Record<ToneRole, string | null>>>({});
  const [stagedScene, setStagedScene] = useState<string | null | undefined>(undefined);
  const [stagedRevision, setStagedRevision] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [openMenuRole, setOpenMenuRole] = useState<ModelRole | null>(null);
  const [openToneMenuRole, setOpenToneMenuRole] = useState<ToneRole | null>(null);
  const [openSceneMenu, setOpenSceneMenu] = useState(false);

  useEffect(() => {
    if (form || !fallbackForm?.subscribe) return;
    return fallbackForm.subscribe(() => setFallbackTick((n) => n + 1));
  }, [form, fallbackForm]);

  const loadCatalog = async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const result = await fetchModelCatalog();
      setGroups(result.groups ?? []);
      setFailures(result.failures ?? []);
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : '读取模型列表失败');
    } finally {
      setCatalogLoading(false);
    }
  };

  useEffect(() => {
    if (view !== 'page') return;
    void loadCatalog();
  }, [view]);

  if (view === 'summary') {
    return (
      <span>
        为共创、叙事、整理、构思与五类偏好观察分别指定模型或沿用会话默认，并可配置语气预设与共创对话场景。
      </span>
    );
  }

  void fallbackTick;
  const activeSnapshot = form?.state ?? fallbackForm?.getSnapshot();
  const mutateFn = form?.mutate ?? fallbackForm?.mutate.bind(fallbackForm);

  const rawSettings = activeSnapshot?.user ?? activeSnapshot?.value;
  const acceptedModels = extractStoredModels(rawSettings);
  const acceptedTones = extractStoredTones(rawSettings);
  const acceptedScene = extractStoredScene(rawSettings);
  const roleKeys = Object.keys(MODEL_ROLES) as ModelRole[];
  const toneRoleKeys = Object.keys(TONE_ROLES) as ToneRole[];

  const effectiveSelection = (role: ModelRole): ModelRoute | null => {
    if (role in staged) return staged[role] ?? null;
    return acceptedModels[role] ?? null;
  };

  const effectiveToneRaw = (role: ToneRole): string => {
    if (role in stagedTones) return stagedTones[role] ?? '';
    return acceptedTones[role] ?? '';
  };

  const effectiveSceneRaw = stagedScene !== undefined ? (stagedScene ?? '') : acceptedScene;

  const dirtyRoles = roleKeys.filter((role) => {
    if (!(role in staged)) return false;
    const target = staged[role] ?? null;
    const base = acceptedModels[role] ?? null;
    return (
      (target?.provider ?? '') !== (base?.provider ?? '') ||
      (target?.model ?? '') !== (base?.model ?? '')
    );
  });

  const dirtyToneRoles = toneRoleKeys.filter((role) => {
    if (!(role in stagedTones)) return false;
    const target = normalizeSingleLine(stagedTones[role]);
    const base = normalizeSingleLine(acceptedTones[role]);
    return target !== base;
  });

  const dirtyScene =
    stagedScene !== undefined && normalizeSingleLine(stagedScene) !== normalizeSingleLine(acceptedScene);

  const isDirty = dirtyRoles.length > 0 || dirtyToneRoles.length > 0 || dirtyScene;

  const menuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      { id: INHERIT_ITEM_ID, label: '沿用默认' },
    ];
    for (const group of groups) {
      if (group.models.length === 0) continue;
      entries.push({ type: 'separator', id: `sep-${group.id}` });
      entries.push({ type: 'label', id: `lbl-${group.id}`, text: group.name || group.id });
      for (const model of group.models) {
        entries.push({
          id: encodeSelection(group.id, model.id),
          label: model.name || model.id,
        });
      }
    }
    return entries;
  }, [groups]);

  const toneMenuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      { id: DEFAULT_TONE_ITEM_ID, label: '默认中性语气（无预设）' },
    ];
    const byCategory = new Map<string, TonePreset[]>();
    for (const preset of TONE_PRESETS) {
      const list = byCategory.get(preset.category) ?? [];
      list.push(preset);
      byCategory.set(preset.category, list);
    }
    for (const [category, presets] of byCategory.entries()) {
      entries.push({ type: 'separator', id: `tone-sep-${category}` });
      entries.push({ type: 'label', id: `tone-lbl-${category}`, text: category });
      for (const preset of presets) {
        entries.push({
          id: preset.id,
          label: preset.label,
        });
      }
    }
    return entries;
  }, []);

  const sceneMenuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      { id: DEFAULT_SCENE_ITEM_ID, label: '默认当面交谈（无媒介预设）' },
      { type: 'separator', id: 'scene-sep-presets' },
      { type: 'label', id: 'scene-lbl-presets', text: '常见交流媒介与场域' },
    ];
    for (const preset of CHAT_SCENE_PRESETS) {
      entries.push({
        id: preset.id,
        label: preset.label,
      });
    }
    return entries;
  }, []);

  const displayLabelFor = (sel: ModelRoute | null): string => {
    if (!sel?.provider || !sel?.model) return '沿用默认';
    const grp = groups.find((g) => g.id === sel.provider);
    const mdl = grp?.models.find((m) => m.id === sel.model);
    if (grp && mdl) return `${grp.name} / ${mdl.name}`;
    return `${sel.provider} / ${sel.model}`;
  };

  const displayToneButtonLabel = (rawTone: string): string => {
    const normalized = normalizeSingleLine(rawTone);
    if (!normalized) return '默认中性语气（无预设）';
    const preset = findTonePreset(normalized);
    if (preset) return `预设：${preset.label}`;
    return '自定义一句话语气';
  };

  const displaySceneButtonLabel = (rawScene: string): string => {
    const normalized = normalizeSingleLine(rawScene);
    if (!normalized) return '默认当面交谈（无媒介预设）';
    const preset = findChatScenePreset(normalized);
    if (preset) return `场景：${preset.label}`;
    return '自定义对话场景';
  };

  const ensureRevisionCaptured = () => {
    if (!isDirty) {
      setStagedRevision(activeSnapshot?.revision);
    }
  };

  const handleStageRole = (role: ModelRole, next: ModelRoute | null) => {
    ensureRevisionCaptured();
    setSaveFailed(false);
    setStaged((prev) => ({ ...prev, [role]: next }));
  };

  const handleStageTone = (role: ToneRole, next: string | null) => {
    ensureRevisionCaptured();
    setSaveFailed(false);
    setStagedTones((prev) => ({ ...prev, [role]: next }));
  };

  const handleStageScene = (next: string | null) => {
    ensureRevisionCaptured();
    setSaveFailed(false);
    setStagedScene(next);
  };

  const handleDiscard = () => {
    setStaged({});
    setStagedTones({});
    setStagedScene(undefined);
    setStagedRevision(undefined);
    setSaveFailed(false);
  };

  const handleSave = async () => {
    if (!mutateFn || !isDirty || saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      const modelOps: SettingsFormPathOp[] = dirtyRoles.map((role) => {
        const val = staged[role] ?? null;
        if (!val) {
          return { op: 'unset', path: ['models', role] };
        }
        return {
          op: 'set',
          path: ['models', role],
          value: { provider: val.provider, model: val.model },
        };
      });
      const toneOps: SettingsFormPathOp[] = dirtyToneRoles.map((role) => {
        const normalized = normalizeSingleLine(stagedTones[role]);
        if (!normalized) {
          return { op: 'unset', path: ['tones', role] };
        }
        return {
          op: 'set',
          path: ['tones', role],
          value: normalized,
        };
      });
      const sceneOps: SettingsFormPathOp[] = [];
      if (dirtyScene) {
        const normalizedScene = normalizeSingleLine(stagedScene);
        if (!normalizedScene) {
          sceneOps.push({ op: 'unset', path: ['coCreationScene'] });
        } else {
          sceneOps.push({ op: 'set', path: ['coCreationScene'], value: normalizedScene });
        }
      }
      const accepted = await mutateFn(
        [...modelOps, ...toneOps, ...sceneOps],
        stagedRevision ?? activeSnapshot?.revision,
      );
      if (!accepted) {
        setStagedRevision(undefined);
        setSaveFailed(true);
        return;
      }
      setStaged({});
      setStagedTones({});
      setStagedScene(undefined);
      setStagedRevision(undefined);
    } catch {
      setStagedRevision(undefined);
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const available = activeSnapshot ? activeSnapshot.status !== 'unavailable' : false;
  const writable = activeSnapshot?.writable ?? false;

  const normalizedScene = normalizeSingleLine(effectiveSceneRaw);
  const matchedScenePreset = findChatScenePreset(normalizedScene);
  const selectedSceneId = !normalizedScene
    ? DEFAULT_SCENE_ITEM_ID
    : matchedScenePreset
      ? matchedScenePreset.id
      : undefined;
  const customSceneInputValue = matchedScenePreset ? '' : effectiveSceneRaw;

  return (
    <SettingsForm
      labels={FORM_LABELS}
      state={{
        available,
        writable,
        dirty: isDirty,
        invalid: false,
        saving,
        failed: saveFailed,
      }}
      onSave={() => void handleSave()}
      onDiscard={handleDiscard}
    >
      <div className="tv-model-settings-grid" data-testid="tarven-model-settings">
        <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
          <span style={{ fontSize: 13, opacity: 0.85 }}>
            各角色模型配置（选择「沿用默认」将继承当前对话或父会话选用的模型）
          </span>
          <Button
            variant="outline"
            size="sm"
            icon={<IconRefreshOutlineRegular size={14} />}
            disabled={catalogLoading}
            onClick={() => void loadCatalog()}
          >
            {catalogLoading ? '刷新中…' : '刷新模型列表'}
          </Button>
        </div>

        {catalogError && <div className="tv-dock-banner-error">{catalogError}</div>}

        {failures.map((f) => (
          <div key={f.id} style={{ fontSize: 12, opacity: 0.8 }}>
            供应商 {f.name || f.id} 暂不可用：{f.message}
          </div>
        ))}

        {roleKeys.map((role) => {
          const current = effectiveSelection(role);
          const selectedId = current?.provider && current?.model
            ? encodeSelection(current.provider, current.model)
            : INHERIT_ITEM_ID;
          const isOpen = openMenuRole === role;

          return (
            <div key={role} className="tv-model-settings-row" data-role={role}>
              <span style={{ fontSize: 13, fontWeight: 500 }}>{MODEL_ROLES[role]}</span>
              <Menu
                open={isOpen}
                portal
                align="end"
                items={menuItems}
                selectedId={selectedId}
                onClose={() => {
                  if (openMenuRole === role) setOpenMenuRole(null);
                }}
                onSelect={(itemId) => {
                  handleStageRole(role, decodeSelection(itemId));
                  setOpenMenuRole(null);
                }}
                anchor={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!writable}
                    onClick={() => {
                      setOpenToneMenuRole(null);
                      setOpenSceneMenu(false);
                      setOpenMenuRole(isOpen ? null : role);
                    }}
                  >
                    {displayLabelFor(current)}
                  </Button>
                }
              />
            </div>
          );
        })}

        <div
          style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.24))',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
          data-testid="tarven-tone-settings"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ fontSize: 13, fontWeight: 500 }}>
              引导与叙事语气（Tone）
            </span>
            <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.85 }}>
              可为开篇共创引导与正式叙事选择预设口吻，或直接填写自定义的一句话语气描述（留空保持默认中性语气）。
            </span>
          </div>

          {toneRoleKeys.map((toneRole) => {
            const rawTone = effectiveToneRaw(toneRole);
            const normalized = normalizeSingleLine(rawTone);
            const matchedPreset = findTonePreset(normalized);
            const isToneOpen = openToneMenuRole === toneRole;
            const selectedToneId = !normalized
              ? DEFAULT_TONE_ITEM_ID
              : matchedPreset
                ? matchedPreset.id
                : undefined;
            const customInputValue = matchedPreset ? '' : rawTone;

            return (
              <div
                key={toneRole}
                data-tone-role={toneRole}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: '10px 0',
                  borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.16))',
                }}
              >
                <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{TONE_ROLES[toneRole]}</span>
                  <div className="tv-chip-row">
                    {normalized && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!writable}
                        data-testid={`tarven-tone-clear-btn-${toneRole}`}
                        onClick={() => handleStageTone(toneRole, null)}
                      >
                        恢复默认
                      </Button>
                    )}
                    <Menu
                      open={isToneOpen}
                      portal
                      align="end"
                      items={toneMenuItems}
                      selectedId={selectedToneId}
                      onClose={() => {
                        if (openToneMenuRole === toneRole) setOpenToneMenuRole(null);
                      }}
                      onSelect={(itemId) => {
                        handleStageTone(toneRole, itemId === DEFAULT_TONE_ITEM_ID ? null : itemId);
                        setOpenToneMenuRole(null);
                      }}
                      anchor={
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!writable}
                          data-testid={`tarven-tone-preset-btn-${toneRole}`}
                          onClick={() => {
                            setOpenMenuRole(null);
                            setOpenSceneMenu(false);
                            setOpenToneMenuRole(isToneOpen ? null : toneRole);
                          }}
                        >
                          {displayToneButtonLabel(rawTone)}
                        </Button>
                      }
                    />
                  </div>
                </div>

                {matchedPreset && (
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-secondary, inherit)',
                      lineHeight: 1.5,
                    }}
                    data-testid={`tarven-tone-preview-${toneRole}`}
                  >
                    <span className="tv-badge" style={{ marginRight: 6 }}>
                      {matchedPreset.category}
                    </span>
                    <span>{matchedPreset.personaHint} —— {matchedPreset.prompt}</span>
                  </div>
                )}

                <input
                  type="text"
                  className="tv-input"
                  data-testid={`tarven-tone-custom-input-${toneRole}`}
                  disabled={!writable}
                  placeholder={
                    matchedPreset
                      ? '输入自定义一句话语气可替换当前所选预设…'
                      : '或输入自定义一句话语气（例如：语气松弛幽默，像熟稔老友般自然接话）'
                  }
                  value={customInputValue}
                  onChange={(e) => handleStageTone(toneRole, e.target.value)}
                />
              </div>
            );
          })}
        </div>

        <div
          style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.24))',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
          data-testid="tarven-scene-settings"
        >
          <div className="tv-chip-row" style={{ justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 500 }}>
                共创对话场景（Chat Scene）
              </span>
              <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.85 }}>
                独立设定开篇共创的聊天媒介与对话习惯（如线上即时私聊、社区版聊或线下房间交谈）。
              </span>
            </div>
            <div className="tv-chip-row">
              {normalizedScene && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!writable}
                  data-testid="tarven-scene-clear-btn"
                  onClick={() => handleStageScene(null)}
                >
                  恢复默认
                </Button>
              )}
              <Menu
                open={openSceneMenu}
                portal
                align="end"
                items={sceneMenuItems}
                selectedId={selectedSceneId}
                onClose={() => setOpenSceneMenu(false)}
                onSelect={(itemId) => {
                  handleStageScene(itemId === DEFAULT_SCENE_ITEM_ID ? null : itemId);
                  setOpenSceneMenu(false);
                }}
                anchor={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!writable}
                    data-testid="tarven-scene-preset-btn"
                    onClick={() => {
                      setOpenMenuRole(null);
                      setOpenToneMenuRole(null);
                      setOpenSceneMenu((prev) => !prev);
                    }}
                  >
                    {displaySceneButtonLabel(effectiveSceneRaw)}
                  </Button>
                }
              />
            </div>
          </div>

          {matchedScenePreset && (
            <div
              style={{
                fontSize: 12,
                color: 'var(--dsw-alias-label-secondary, inherit)',
                lineHeight: 1.5,
              }}
              data-testid="tarven-scene-preview"
            >
              <span>{matchedScenePreset.scene} —— {matchedScenePreset.traits}</span>
            </div>
          )}

          <input
            type="text"
            className="tv-input"
            data-testid="tarven-scene-custom-input"
            disabled={!writable}
            placeholder={
              matchedScenePreset
                ? '输入自定义场景描述可替换当前所选预设…'
                : '或输入自定义对话场景与特征（例如：我们在放学后的安静教室靠窗闲聊，语速轻缓随性）'
            }
            value={customSceneInputValue}
            onChange={(e) => handleStageScene(e.target.value)}
          />
        </div>
      </div>
    </SettingsForm>
  );
}
