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
import {
  DEFAULT_STORY_PRESET,
  isStoryPresetId,
  type StoryPresetId,
} from '../agents/story/presets.ts';
import {
  MODEL_ROLES,
  MODEL_ROLE_DESCRIPTIONS,
  type ModelRole,
  type ModelRoute,
  type ModelRoutes,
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
  readOnly: '当前配置文件为只读状态，无法保存模型设置。',
  saveFailed: '保存配置失败，请刷新后重试。',
  save: '保存设置',
  saving: '保存中…',
};

const INHERIT_ITEM_ID = '__inherit_default__';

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

function extractStoredPreset(raw: unknown): StoryPresetId {
  if (!raw || typeof raw !== 'object') return DEFAULT_STORY_PRESET;
  const value = (raw as Record<string, unknown>).storyPreset;
  return isStoryPresetId(value) ? value : DEFAULT_STORY_PRESET;
}

const PRESET_MENU_ITEMS: MenuEntry[] = [
  { type: 'label', id: 'preset-sfw', text: '全年龄' },
  { id: 'SFW·AI助手', label: 'SFW·AI助手' },
  { id: 'SFW·搭子', label: 'SFW·搭子' },
  { type: 'separator', id: 'preset-scale' },
  { type: 'label', id: 'preset-nsfw', text: '成人向' },
  { id: 'NSFW·AI助手', label: 'NSFW·AI助手' },
  { id: 'NSFW·成熟姐姐', label: 'NSFW·成熟姐姐' },
];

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
  const [stagedRevision, setStagedRevision] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [openMenuRole, setOpenMenuRole] = useState<ModelRole | null>(null);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [stagedPreset, setStagedPreset] = useState<StoryPresetId | undefined>(undefined);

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
        为共创、叙事、整理、走向、判定、构思与五类偏好观察分别指定模型或沿用会话默认。叙述预设也在此页选择。
      </span>
    );
  }

  void fallbackTick;
  const activeSnapshot = form?.state ?? fallbackForm?.getSnapshot();
  const mutateFn = form?.mutate ?? fallbackForm?.mutate.bind(fallbackForm);

  const rawSettings = activeSnapshot?.user ?? activeSnapshot?.value;
  const acceptedModels = extractStoredModels(rawSettings);
  const storedPreset = extractStoredPreset(rawSettings);
  const effectivePreset = stagedPreset ?? storedPreset;
  const presetDirty = stagedPreset !== undefined && stagedPreset !== storedPreset;
  const roleKeys = Object.keys(MODEL_ROLES) as ModelRole[];

  const effectiveSelection = (role: ModelRole): ModelRoute | null => {
    if (role in staged) return staged[role] ?? null;
    return acceptedModels[role] ?? null;
  };

  const dirtyRoles = roleKeys.filter((role) => {
    if (!(role in staged)) return false;
    const target = staged[role] ?? null;
    const base = acceptedModels[role] ?? null;
    return (
      (target?.provider ?? '') !== (base?.provider ?? '') ||
      (target?.model ?? '') !== (base?.model ?? '')
    );
  });

  const isDirty = dirtyRoles.length > 0 || presetDirty;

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

  const displayLabelFor = (sel: ModelRoute | null): string => {
    if (!sel?.provider || !sel?.model) return '沿用默认';
    const grp = groups.find((g) => g.id === sel.provider);
    const mdl = grp?.models.find((m) => m.id === sel.model);
    if (grp && mdl) return `${grp.name} / ${mdl.name}`;
    return `${sel.provider} / ${sel.model}`;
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

  const handleStagePreset = (next: StoryPresetId) => {
    ensureRevisionCaptured();
    setSaveFailed(false);
    setStagedPreset(next);
  };

  const handleDiscard = () => {
    setStaged({});
    setStagedPreset(undefined);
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
      const ops: SettingsFormPathOp[] = [
        ...(presetDirty && stagedPreset ? [{ op: 'set' as const, path: ['storyPreset'], value: stagedPreset }] : []),
        ...modelOps,
      ];
      const accepted = await mutateFn(
        ops,
        stagedRevision ?? activeSnapshot?.revision,
      );
      if (!accepted) {
        setStagedRevision(undefined);
        setSaveFailed(true);
        return;
      }
      setStaged({});
      setStagedPreset(undefined);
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
      <div className="tv-model-settings-grid" data-testid="tavern-model-settings">
        <div className="tv-model-settings-row" data-testid="tavern-story-preset">
          <span>
            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' }}>
              叙述预设
            </span>
            <span
              style={{
                display: 'block',
                fontSize: 12,
                color: 'var(--dsw-alias-label-secondary, inherit)',
                opacity: 0.8,
              }}
            >
              全年龄：SFW·AI助手、SFW·搭子。成人向：NSFW·AI助手、NSFW·成熟姐姐。保存后从下一轮对话生效。
            </span>
          </span>
          <Menu
            open={presetMenuOpen}
            portal
            align="end"
            items={PRESET_MENU_ITEMS}
            selectedId={effectivePreset}
            onClose={() => setPresetMenuOpen(false)}
            onSelect={(itemId) => {
              if (isStoryPresetId(itemId)) handleStagePreset(itemId);
              setPresetMenuOpen(false);
            }}
            anchor={
              <Button
                variant="outline"
                size="sm"
                disabled={!writable}
                onClick={() => {
                  setOpenMenuRole(null);
                  setPresetMenuOpen((open) => !open);
                }}
              >
                {effectivePreset}
              </Button>
            }
          />
        </div>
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
          const description = MODEL_ROLE_DESCRIPTIONS[role];

          return (
            <div key={role} className="tv-model-settings-row" data-role={role}>
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' }}>
                  {MODEL_ROLES[role]}
                </span>
                {description && (
                  <span
                    style={{
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-secondary, inherit)',
                      opacity: 0.8,
                    }}
                  >
                    {description}
                  </span>
                )}
              </span>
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
                      setPresetMenuOpen(false);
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
      </div>
    </SettingsForm>
  );
}
