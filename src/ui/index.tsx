import { TavernChapterSetupView } from './ChapterSetupView.tsx';
import { TavernCodexTabView } from './CodexView.tsx';
import { ConsultationCard } from './ConsultationUi.tsx';
import { TavernDeleteSaveModal } from './DeleteSaveModal.tsx';
import { TavernQuietDockBar } from './DockBar.tsx';
import { TavernFlowToolbarButton } from './FlowWishModal.tsx';
import { TavernAssistantMessageActions } from './MessageActions.tsx';
import { ModelSettings } from './ModelSettings.tsx';
import { TavernNewStoryLauncherPanel, TavernNewStorySidebarIcon } from './NewStoryPanel.tsx';
import { TavernPreferencesTabView } from './PreferencesView.tsx';
import remote, { type TavernRemoteClient } from './remote.ts';
import { TavernUiController } from './store.ts';
import { ensureStylesInjected } from './styles.ts';
import { TavernTimelineTabView } from './TimelineView.tsx';
import { storyVisibilityDefinition, storyVisibilityView, TavernStoryVisibility } from './story-visibility.tsx';

export const name = 'dsh-tavern-plugin';

export const inject = [
  'remote',
  'slots',
  'uiConversation',
  'layout',
  'sessions',
  'workspaces',
  'uiWorkspace',
  'contextMenus',
];

function registerInSlot(ctx: any, slotName: string, options: Record<string, unknown>, component: any): void {
  if (typeof ctx.slots?.inject === 'function') {
    ctx.slots.inject(slotName, () => ctx.slots.register({ name: slotName, ...options }, component));
  } else {
    const dispose = ctx.slots.register({ name: slotName, ...options }, component);
    ctx.effect?.(() => dispose);
  }
}

function dismissDefaultOnboarding(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('dsh.welcome-notice-dismissed', 'true');
      localStorage.setItem('dsh.desktop-onboarding-dismissed', 'true');
    }
  } catch {
    // Ignore storage restriction in private/headless environments
  }
}

function mountTavernUi(uiCtx: any): void {
  const optionalConversation =
    uiCtx && typeof uiCtx === 'object' && Object.hasOwn(uiCtx, 'conversation')
      ? uiCtx.conversation
      : uiCtx.get?.('conversation');

  const controller = new TavernUiController({
    remoteTavern: uiCtx.remote.tavern as TavernRemoteClient,
    sessions: uiCtx.sessions,
    workspaces: uiCtx.workspaces,
    uiWorkspace: uiCtx.uiWorkspace,
    uiConversation: uiCtx.uiConversation,
    conversation: optionalConversation,
    layout: uiCtx.layout,
  });

  // Register target-neutral shell view activation (`ConversationViewDefinition` contract)
  if (uiCtx.uiConversation?.views?.register) {
    const disposeViewDef = uiCtx.uiConversation.views.register(storyVisibilityView);
    uiCtx.effect?.(() => disposeViewDef);
    const disposeEvents = uiCtx.uiConversation.events.register(storyVisibilityDefinition);
    uiCtx.effect?.(() => disposeEvents);
  }

  // Poll workspace <-> game mapping every 2s for workspace right-click context menu
  void controller.refreshWorkspaceGames();
  const workspacePoll = setInterval(() => {
    void controller.refreshWorkspaceGames();
  }, 2000);

  uiCtx.effect?.(() => () => {
    clearInterval(workspacePoll);
    controller.dispose();
  });

  // 1. Peer View Tabs (`conversation.view`) — full workspace width (`AGENTS.md` #2)
  registerInSlot(
    uiCtx,
    'conversation.view',
    { id: 'tavern-codex', order: 20, label: () => '设定集' },
    (props: any) => (
      <TavernCodexTabView
        sessionId={String(props.sessionId ?? '')}
        controller={controller}
        viewRequest={props.viewRequest}
        completeViewRequest={props.completeViewRequest}
      />
    ),
  );

  registerInSlot(
    uiCtx,
    'conversation.view',
    { id: 'tavern-timeline', order: 30, label: () => '故事脉络' },
    (props: any) => (
      <TavernTimelineTabView
        sessionId={String(props.sessionId ?? '')}
        controller={controller}
        openView={props.openView}
      />
    ),
  );

  registerInSlot(
    uiCtx,
    'conversation.view',
    { id: 'tavern-preferences', order: 40, label: () => '阅读偏好' },
    (props: any) => (
      <TavernPreferencesTabView
        sessionId={String(props.sessionId ?? '')}
        controller={controller}
      />
    ),
  );

  // 2. Left Sidebar `开启新篇` (`sidebar.panellist` + `main`)
  registerInSlot(
    uiCtx,
    'sidebar.panellist',
    { id: 'tavern-new-story', order: -10, label: () => '开启新篇' },
    TavernNewStorySidebarIcon,
  );

  registerInSlot(
    uiCtx,
    'main',
    { key: 'tavern-new-story' },
    () => <TavernNewStoryLauncherPanel controller={controller} />,
  );

  // 3. Episode (`单元剧`) full-page chapter setup (`main` key `'tavern-chapter-setup'`)
  registerInSlot(
    uiCtx,
    'main',
    { key: 'tavern-chapter-setup' },
    () => <TavernChapterSetupView controller={controller} />,
  );

  registerInSlot(
    uiCtx,
    'shell.overlay',
    { id: 'tavern-delete-save' },
    () => <TavernDeleteSaveModal controller={controller} />,
  );

  // 4. Workspace right-click actions
  if (uiCtx.contextMenus?.register) {
    const disposeMenu = uiCtx.contextMenus.register({
      id: 'tavern.chapters',
      target: 'workspace',
      order: 50,
      observe: () => [controller],
      resolve: ({ workspaceId, displayTitle }: { workspaceId: string; displayTitle: string }) => {
        const snapshot = controller.getSnapshot();
        const gameId = snapshot.workspaceGames.get(workspaceId);
        if (!gameId) return [];
        const deleteSave = {
          id: 'tavern.delete-save',
          label: '删除存档',
          icon: { key: 'workspace.delete' },
          danger: true,
          run: () => controller.requestDeleteSave({ gameId, workspaceId, title: displayTitle }),
        };
        return snapshot.deletingWorkspaces.has(workspaceId) ? [deleteSave] : [
          {
            id: 'tavern.new-mainline',
            label: '开启新主线章节',
            failureLabel: '未能开启主线章节，请重试。',
            run: () => {
              void controller
                .requestNextMainlineChapter(gameId, workspaceId)
                .catch((err) => {
                  controller.setToastError(err instanceof Error ? err.message : '开启主线章节失败');
                });
            },
          },
          {
            id: 'tavern.new-episode',
            label: '开启新单元剧',
            failureLabel: '未能开启单元剧，请重试。',
            run: () => {
              controller.openChapterSetup(gameId, workspaceId, 'episode');
            },
          },
          deleteSave,
        ];
      },
    });
    uiCtx.effect?.(() => disposeMenu);
  }

  // 5. Chat Input Quiet Dock (`conversation.input.dock`)
  registerInSlot(
    uiCtx,
    'conversation.input.dock',
    { id: 'tavern-dock', order: 15 },
    (props: any) => (
      <TavernQuietDockBar sessionId={String(props.sessionId ?? '')} controller={controller} />
    ),
  );

  registerInSlot(
    uiCtx,
    'conversation.input.dock',
    { id: 'tavern-story-visibility', order: 16 },
    (props: any) => <TavernStoryVisibility {...props} controller={controller} />,
  );

  registerInSlot(
    uiCtx,
    'conversation.input.left',
    { id: 'tavern-flow-wish', order: 20 },
    (props: any) => (
      <TavernFlowToolbarButton sessionId={String(props.sessionId ?? '')} controller={controller} />
    ),
  );

  // 6. Assistant Message Actions (`conversation.chat.assistant-actions`)
  registerInSlot(
    uiCtx,
    'conversation.chat.assistant-actions',
    { id: 'tavern-assistant-actions', order: 35 },
    (props: any) => (
      <TavernAssistantMessageActions
        sessionId={String(props.sessionId ?? '')}
        messageId={String(props.messageId ?? '')}
        inputActions={props.inputActions}
        controller={controller}
      />
    ),
  );

  // 7. Inline Designer Proposal Cards (`tool.call.toolview`); the decision itself uses DSH's question composer.
  for (const toolKey of ['design_character', 'consult_scene'] as const) {
    registerInSlot(
      uiCtx,
      'tool.call.toolview',
      { key: toolKey },
      (props: any) => <ConsultationCard toolName={toolKey} phase={props.phase} block={props.block} />,
    );
  }
}

function mountModelSettings(settingsCtx: any): void {
  const fetchCatalog = async () => {
    const res = await settingsCtx.remote.session.modelCatalog();
    if (!res.ok) {
      throw new Error(res.error?.message || '读取模型目录失败');
    }
    return res.value;
  };
  const renderSettings = (props: any) => (
    <ModelSettings
      view={props.view ?? 'page'}
      form={props.form}
      fallbackForm={settingsCtx.configForms?.get?.('dsh-tavern-plugin')}
      fetchModelCatalog={fetchCatalog}
    />
  );
  registerInSlot(
    settingsCtx,
    'plugins.bundle.config',
    { key: 'dsh-tavern-plugin' },
    renderSettings,
  );
  registerInSlot(
    settingsCtx,
    'plugins.row.config',
    { key: 'dsh-tavern-plugin#dsh-tavern-plugin' },
    renderSettings,
  );
}

export async function apply(ctx: any): Promise<void> {
  dismissDefaultOnboarding();
  const removeStyles = ensureStylesInjected();
  ctx.effect?.(() => removeStyles);

  await ctx.remote.$mount(remote);

  // `remote.tavern` is provided as a separate Cordis service by `$mount(remote)`;
  // reading `ctx.remote.tavern` directly on the outer `ctx` without `ctx.inject(['remote.tavern'], ...)`
  // throws `Error: cannot get property "remote.tavern" without inject` in Cordis.
  if (typeof ctx.inject === 'function') {
    await ctx.inject(['remote.tavern'], (uiCtx: any) => {
      mountTavernUi(uiCtx);
    });
    ctx.inject(['configForms', 'remote.session'], (settingsCtx: any) => {
      mountModelSettings(settingsCtx);
    });
  } else {
    mountTavernUi(ctx);
  }
}
