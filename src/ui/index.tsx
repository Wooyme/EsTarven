import { TarvenChapterSetupView } from './ChapterSetupView.tsx';
import { TarvenCodexTabView } from './CodexView.tsx';
import { ConsultationCard, ConsultationComposer } from './ConsultationUi.tsx';
import { TarvenDeleteSaveModal } from './DeleteSaveModal.tsx';
import { TarvenQuietDockBar } from './DockBar.tsx';
import { TarvenFlowToolbarButton } from './FlowWishModal.tsx';
import { TarvenAssistantMessageActions } from './MessageActions.tsx';
import { ModelSettings } from './ModelSettings.tsx';
import { TarvenNewStoryLauncherPanel, TarvenNewStorySidebarIcon } from './NewStoryPanel.tsx';
import { TarvenPreferencesTabView } from './PreferencesView.tsx';
import remote, { type TarvenRemoteClient } from './remote.ts';
import { type PendingReviewInteraction, TarvenUiController } from './store.ts';
import { ensureStylesInjected } from './styles.ts';
import { TarvenTimelineTabView } from './TimelineView.tsx';
import { storyVisibilityDefinition, storyVisibilityView, TarvenStoryVisibility } from './story-visibility.tsx';

export const name = 'dsh-tarven-plugin';

export const inject = [
  'uiSession',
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

function mountTarvenUi(uiCtx: any): void {
  const publishPendingReview = uiCtx.uiSession?.registerPendingInteraction
    ? uiCtx.uiSession.registerPendingInteraction((_interaction: PendingReviewInteraction) => 10)
    : undefined;

  const optionalConversation =
    uiCtx && typeof uiCtx === 'object' && Object.hasOwn(uiCtx, 'conversation')
      ? uiCtx.conversation
      : uiCtx.get?.('conversation');

  const controller = new TarvenUiController({
    remoteTarven: uiCtx.remote.tarven as TarvenRemoteClient,
    sessions: uiCtx.sessions,
    workspaces: uiCtx.workspaces,
    uiWorkspace: uiCtx.uiWorkspace,
    uiConversation: uiCtx.uiConversation,
    conversation: optionalConversation,
    layout: uiCtx.layout,
    publishPendingReview,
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
    { id: 'tarven-codex', order: 20, label: () => '设定集' },
    (props: any) => (
      <TarvenCodexTabView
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
    { id: 'tarven-timeline', order: 30, label: () => '故事脉络' },
    (props: any) => (
      <TarvenTimelineTabView
        sessionId={String(props.sessionId ?? '')}
        controller={controller}
        openView={props.openView}
      />
    ),
  );

  registerInSlot(
    uiCtx,
    'conversation.view',
    { id: 'tarven-preferences', order: 40, label: () => '阅读偏好' },
    (props: any) => (
      <TarvenPreferencesTabView
        sessionId={String(props.sessionId ?? '')}
        controller={controller}
      />
    ),
  );

  // 2. Left Sidebar `开启新篇` (`sidebar.panellist` + `main`)
  registerInSlot(
    uiCtx,
    'sidebar.panellist',
    { id: 'tarven-new-story', order: -10, label: () => '开启新篇' },
    TarvenNewStorySidebarIcon,
  );

  registerInSlot(
    uiCtx,
    'main',
    { key: 'tarven-new-story' },
    () => <TarvenNewStoryLauncherPanel controller={controller} />,
  );

  // 3. Episode (`单元剧`) full-page chapter setup (`main` key `'tarven-chapter-setup'`)
  registerInSlot(
    uiCtx,
    'main',
    { key: 'tarven-chapter-setup' },
    () => <TarvenChapterSetupView controller={controller} />,
  );

  registerInSlot(
    uiCtx,
    'shell.overlay',
    { id: 'tarven-delete-save' },
    () => <TarvenDeleteSaveModal controller={controller} />,
  );

  // 4. Workspace right-click actions
  if (uiCtx.contextMenus?.register) {
    const disposeMenu = uiCtx.contextMenus.register({
      id: 'tarven.chapters',
      target: 'workspace',
      order: 50,
      observe: () => [controller],
      resolve: ({ workspaceId, displayTitle }: { workspaceId: string; displayTitle: string }) => {
        const snapshot = controller.getSnapshot();
        const gameId = snapshot.workspaceGames.get(workspaceId);
        if (!gameId) return [];
        const deleteSave = {
          id: 'tarven.delete-save',
          label: '删除存档',
          icon: { key: 'workspace.delete' },
          danger: true,
          run: () => controller.requestDeleteSave({ gameId, workspaceId, title: displayTitle }),
        };
        return snapshot.deletingWorkspaces.has(workspaceId) ? [deleteSave] : [
          {
            id: 'tarven.new-mainline',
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
            id: 'tarven.new-episode',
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
    { id: 'tarven-dock', order: 15 },
    (props: any) => (
      <TarvenQuietDockBar sessionId={String(props.sessionId ?? '')} controller={controller} />
    ),
  );

  registerInSlot(
    uiCtx,
    'conversation.input.dock',
    { id: 'tarven-story-visibility', order: 16 },
    TarvenStoryVisibility,
  );

  registerInSlot(
    uiCtx,
    'conversation.input.left',
    { id: 'tarven-flow-wish', order: 20 },
    (props: any) => (
      <TarvenFlowToolbarButton sessionId={String(props.sessionId ?? '')} controller={controller} />
    ),
  );

  // 6. Assistant Message Actions (`conversation.chat.assistant-actions`)
  registerInSlot(
    uiCtx,
    'conversation.chat.assistant-actions',
    { id: 'tarven-assistant-actions', order: 35 },
    (props: any) => (
      <TarvenAssistantMessageActions
        sessionId={String(props.sessionId ?? '')}
        messageId={String(props.messageId ?? '')}
        inputActions={props.inputActions}
        controller={controller}
      />
    ),
  );

  // 7. Inline Designer Proposal Cards (`tool.call.toolview`) & Composer Gate (`conversation.composer`)
  for (const toolKey of ['design_character', 'consult_scene'] as const) {
    registerInSlot(
      uiCtx,
      'tool.call.toolview',
      { key: toolKey },
      (props: any) => (
        <ConsultationCard
          sessionId={String(props.sessionId ?? '')}
          callId={String(props.callId ?? props.block?.callId ?? '')}
          toolName={String(props.toolName ?? props.block?.name ?? toolKey)}
          block={props.block}
          controller={controller}
        />
      ),
    );
  }

  registerInSlot(
    uiCtx,
    'conversation.composer',
    {
      select: (owner: { pendingInteraction?: PendingReviewInteraction }) =>
        owner?.pendingInteraction?.kind === 'tarven-review' ? owner.pendingInteraction : null,
    },
    (props: any) => (
      <ConsultationComposer
        sessionId={String(props.sessionId ?? '')}
        matched={props.matched}
        controller={controller}
      />
    ),
  );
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
      fallbackForm={settingsCtx.configForms?.get?.('dsh-tarven-plugin')}
      fetchModelCatalog={fetchCatalog}
    />
  );
  registerInSlot(
    settingsCtx,
    'plugins.bundle.config',
    { key: 'dsh-tarven-plugin' },
    renderSettings,
  );
  registerInSlot(
    settingsCtx,
    'plugins.row.config',
    { key: 'dsh-tarven-plugin#dsh-tarven-plugin' },
    renderSettings,
  );
}

export async function apply(ctx: any): Promise<void> {
  dismissDefaultOnboarding();
  const removeStyles = ensureStylesInjected();
  ctx.effect?.(() => removeStyles);

  await ctx.remote.$mount(remote);

  // `remote.tarven` is provided as a separate Cordis service by `$mount(remote)`;
  // reading `ctx.remote.tarven` directly on the outer `ctx` without `ctx.inject(['remote.tarven'], ...)`
  // throws `Error: cannot get property "remote.tarven" without inject` in Cordis.
  if (typeof ctx.inject === 'function') {
    await ctx.inject(['remote.tarven'], (uiCtx: any) => {
      mountTarvenUi(uiCtx);
    });
    ctx.inject(['configForms', 'remote.session'], (settingsCtx: any) => {
      mountModelSettings(settingsCtx);
    });
  } else {
    mountTarvenUi(ctx);
  }
}
