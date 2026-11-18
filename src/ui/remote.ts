import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';

// DSH scopes browser request IDs to the session and persists them on message sources.
export const TARVEN_OPENING_REQUEST_ID = 'tarven-session-opening';

export const OBSERVER_DOMAINS = ['character', 'plot', 'world', 'scene', 'writing'] as const;
export type ObserverDomain = (typeof OBSERVER_DOMAINS)[number];

export const MODEL_ROLES = {
  coCreation: '开篇共创 Agent',
  story: '故事正文 Agent',
  archive: '章节整理 SubAgent',
  wishAssistant: '愿望助手 SubAgent',
  character: '人物设计 SubAgent',
  scene: '场景构思 SubAgent',
  flow: '剧情流向设计 SubAgent',
  flowObserver: '剧情流向观察 Agent',
  characterObserver: '人物偏好分析 Agent',
  plotObserver: '情节偏好分析 Agent',
  worldObserver: '世界偏好分析 Agent',
  sceneObserver: '场景偏好分析 Agent',
  writingObserver: '文笔偏好分析 Agent',
} as const;

export type ModelRole = keyof typeof MODEL_ROLES;

export interface ModelRoute {
  provider?: string;
  model?: string;
}

export type ModelRoutes = Partial<Record<ModelRole, ModelRoute>>;

export const SUBJECT_KINDS = ['individual', 'collective', 'mystic', 'construct'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export type GamePhase = 'co_creation' | 'playing';
export type ChapterKind = 'mainline' | 'episode';
export type ChapterStatus = 'playing' | 'archived';

export interface GameSummary {
  gameId: string;
  title: string;
  createdAt: string;
  workspaceId?: string;
  phase: GamePhase;
}

export interface GameInfo extends GameSummary {
  coCreationSessionId?: string;
  coCreationConfirmed: boolean;
  readyToStart: boolean;
  openingSummary: string;
}

export interface PlayerCharacter {
  name: string;
  description: string;
  revision: number;
}

export interface SubjectRecord {
  id: string;
  name: string;
  kind: SubjectKind;
  knownFacts: string;
  heldItemsAndInfo?: string;
}

export interface CharacterCard {
  id: string;
  type: 'character';
  name: string;
  gender: string;
  affiliations: string[];
  content: string;
}

export interface SceneCard {
  id: string;
  type: 'location';
  name: string;
  spaceType: string;
  parentSceneId: string | null;
  ownerId: string;
  ownerName: string;
  structure: string;
  atmosphere: string;
  content: string;
}

export interface WorldSettingCard {
  id: string;
  type: 'world_setting';
  title: string;
  name: string;
  ownerIds: string[];
  content: string;
}

export type EntityCard = CharacterCard | SceneCard | WorldSettingCard;

export interface SourceRange {
  startLine: number;
  endLine: number;
}

export interface EventLogRecord {
  id: string;
  chapterId: string;
  text: string;
  ownerIds: string[];
  participantIds?: string[];
  sourceRanges: SourceRange[];
}

export interface ChapterWishPublic {
  wishId: string;
  wish: string;
  status: 'active' | 'completed';
  createdAt: string;
}

export interface ChapterRecord {
  id: string;
  number: number;
  kind: ChapterKind;
  title: string;
  status: ChapterStatus;
  revision: number;
  sessionId?: string;
  summarySessionId?: string;
  wishAssistantSessionId?: string;
  currentSceneId?: string | null;
  characterIds: string[];
  nextCharacterIds?: string[];
  locationId?: string | null;
  opening?: string;
  sourceId?: string;
  continuation: string;
  events: EventLogRecord[];
  activeWish?: ChapterWishPublic | null;
}

export interface ScenePositionState {
  currentSceneId: string | null;
  currentScene: SceneCard | null;
  path: SceneCard[];
  children: SceneCard[];
  siblings: SceneCard[];
  revision: number;
}

export interface TurnCheckpoint {
  turnId: string;
  chapterId: string;
  sessionId: string;
  nativeTurn: string;
  sessionSeq: number;
  assistantMessageId: string;
}

export interface FeedbackFailureNotice {
  feedbackEventId: string;
  gameId: string;
  sessionId: string;
  message: string;
}

export interface ArchiveEventTransfer {
  fromSubjectId: string;
  toCharacterId: string;
}

export interface ArchiveSettingChange {
  type: 'world' | 'character' | 'location' | 'world_setting';
  id: string;
  title?: string;
  ownerIds?: string[];
  content?: string;
  structure?: string;
  atmosphere?: string;
}

export interface ArchiveDraftData {
  sourceId: string;
  continuation: string;
  events: EventLogRecord[];
  subjects: SubjectRecord[];
  eventTransfers: ArchiveEventTransfer[];
  changes: ArchiveSettingChange[];
  nextCharacterIds?: string[];
}

export interface SummaryDraftView {
  sessionId: string;
  version: number;
  ready: boolean;
  draft?: ArchiveDraftData;
}

export interface WishAssistantView {
  suggestions: string[];
  unread: boolean;
  draft?: { text: string; version: string };
}

export interface DashboardState {
  wishAssistant?: WishAssistantView;
  game: GameInfo | null;
  games: GameSummary[];
  cards: EntityCard[];
  worldFiles: {
    worldMd: string;
    directionMd: string;
  };
  playerCharacter: PlayerCharacter | null;
  summaries: Record<ObserverDomain, string>;
  profileMd: string;
  checkpoints: TurnCheckpoint[];
  feedbackFailures: FeedbackFailureNotice[];
  subjects: SubjectRecord[];
  eventLogs: EventLogRecord[];
  sceneState: ScenePositionState | null;
  chapters: ChapterRecord[];
  chapter?: ChapterRecord;
  summary?: SummaryDraftView;
  activeWish?: ChapterWishPublic | null;
}

export interface CharacterProposalPublic {
  name: string;
  gender: string;
  identity: string;
  appearance: string;
  personality: string;
  heldItemsAndInfo?: string;
  affiliations: string[];
  content: string;
}

export interface SceneProposalPublic {
  name: string;
  spaceType: string;
  parentSceneId: string | null;
  structure: string;
  atmosphere: string;
  ownerId?: string;
  ownerName?: string;
  newSubject?: {
    name: string;
    kind: SubjectKind;
    knownFacts: string;
  };
}

export type ConsultationToolName = 'design_character' | 'consult_scene';
export type ConsultationStatus = 'generating' | 'pending' | 'accepted' | 'rejected' | 'failed';

export interface ConsultationHistoryItem {
  version: number;
  output: CharacterProposalPublic | SceneProposalPublic;
  preference?: string;
}

export interface ConsultationReviewRow {
  id: string;
  gameId: string;
  sessionId: string;
  callId: string;
  tool: ConsultationToolName;
  version: number;
  status: ConsultationStatus;
  output: CharacterProposalPublic | SceneProposalPublic | null;
  error?: string;
  history: ConsultationHistoryItem[];
  preference?: string;
  processingPreference?: boolean;
}

export type FeedbackPolarity =
  | 'like'
  | 'dislike'
  | 'uninterested'
  | 'want_more'
  | 'continuity_sensitive'
  | 'undetermined';

export type FeedbackUiEntry =
  | 'message_plot'
  | 'message_writing'
  | 'character_card'
  | 'location_card'
  | 'world_setting'
  | 'preference_tab'
  | 'regenerate'
  | 'consultation_review'
  | 'flow_archive';

export interface FeedbackTarget {
  type: 'character' | 'location' | 'world_setting' | 'story_message' | 'game';
  id: string;
}

export interface FeedbackInput {
  dshSessionId?: string;
  gameId: string;
  chapterId?: string;
  turnId?: string;
  uiEntry: FeedbackUiEntry;
  target: FeedbackTarget;
  polarity: FeedbackPolarity;
  continueSeeingRating?: 'more' | 'normal' | 'less';
  exploreMore?: boolean;
  freeText?: string;
  scope?: 'current_game' | 'long_term';
  explicitDomain?: ObserverDomain;
}

export interface PreferenceCorrectionInput {
  dshSessionId?: string;
  gameId: string;
  domain?: ObserverDomain;
  scope: 'current_game' | 'long_term';
  action?: 'append' | 'replace';
  directive: string;
}

export const TARVEN_RPC_METHODS = [
  'gamesList',
  'workspaceGames',
  'gamesDelete',
  'workspaceState',
  'state',
  'bind',
  'gamesCoCreateStart',
  'gamesConfirmCoCreation',
  'chaptersCreate',
  'chaptersEnd',
  'chaptersConfirm',
  'chaptersCancel',
  'sessionEdit',
  'archivesEdit',
  'archivesSource',
  'consultationsState',
  'consultationsDecide',
  'playerCharacterUpdate',
  'feedback',
  'preferenceCorrection',
  'flowWishSubmit',
  'wishAssistantOpen',
  'wishAssistantConfirm',
] as const;

export type TarvenRpcMethod = (typeof TARVEN_RPC_METHODS)[number];

export interface TarvenRpcMap {
  gamesList: {
    input: Record<string, never>;
    output: GameSummary[];
  };
  workspaceGames: {
    input: Record<string, never>;
    output: { workspaceId: string; gameId: string; deleting?: boolean }[];
  };
  gamesDelete: {
    input: { workspaceId: string; gameId: string };
    output: { deleted: true; sessionIds: string[] };
  };
  workspaceState: {
    input: { workspaceId: string };
    output: DashboardState | null;
  };
  state: {
    input: { gameId?: string; dshSessionId?: string };
    output: DashboardState;
  };
  bind: {
    input: { dshSessionId: string; gameId: string; chapterId?: string };
    output: { ok: true };
  };
  gamesCoCreateStart: {
    input: {
      gameId?: string;
      inheritFromGameId?: string;
      inheritSetupFromGameId?: string;
      dshSessionId?: string;
    };
    output: { game: GameInfo };
  };
  gamesConfirmCoCreation: {
    input: { gameId: string };
    output: { game: GameInfo; chapter: ChapterRecord };
  };
  chaptersCreate: {
    input: {
      gameId: string;
      kind: ChapterKind;
      characterIds?: string[];
      locationId?: string;
      opening?: string;
    };
    output: { chapter: ChapterRecord };
  };
  chaptersEnd: {
    input: { dshSessionId: string; chapterId?: string };
    output: { parentSessionId: string; childSessionId: string; mode: 'continuable' };
  };
  chaptersConfirm: {
    input: { dshSessionId: string; version: number };
    output: ChapterRecord;
  };
  chaptersCancel: {
    input: { dshSessionId: string };
    output: { sessionId?: string };
  };
  sessionEdit: {
    input: {
      dshSessionId: string;
      action: 'undo' | 'regenerate';
      expectedMessageId?: string;
      domain?: ObserverDomain;
      reason?: string;
    };
    output: { draft: string };
  };
  archivesEdit: {
    input: {
      gameId: string;
      chapterId: string;
      revision: number;
      events: EventLogRecord[];
      continuation: string;
    };
    output: ChapterRecord;
  };
  archivesSource: {
    input: { gameId: string; chapterId: string };
    output: { id: string; text: string; lineCount: number };
  };
  consultationsState: {
    input: { dshSessionId: string };
    output: ConsultationReviewRow[];
  };
  consultationsDecide: {
    input: {
      dshSessionId: string;
      id: string;
      version: number;
      action: 'accept' | 'retry' | 'reject';
      preference?: string;
    };
    output: ConsultationReviewRow;
  };
  playerCharacterUpdate: {
    input: {
      dshSessionId?: string;
      gameId?: string;
      revision: number;
      name: string;
      description: string;
    };
    output: PlayerCharacter;
  };
  feedback: {
    input: FeedbackInput;
    output: { accepted: true; feedbackEventId: string };
  };
  preferenceCorrection: {
    input: PreferenceCorrectionInput;
    output: { ok: true; feedbackEventId?: string };
  };
  wishAssistantOpen: {
    input: { dshSessionId: string };
    output: { childSessionId: string };
  };
  wishAssistantConfirm: {
    input: { dshSessionId: string; version: string; expectedActiveWishId: string | null };
    output: ChapterWishPublic;
  };
  flowWishSubmit: {
    input: {
      dshSessionId: string;
      wish: string;
    };
    output: ChapterWishPublic;
  };
}

export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message: string } };

export type TarvenRemoteClient = {
  [K in TarvenRpcMethod]: (input: TarvenRpcMap[K]['input']) => Promise<RemoteResult<TarvenRpcMap[K]['output']>>;
};

const codec = {
  mode: 'strict' as const,
  typeSymbol: 'dsh-tarven-plugin#JsonValue',
  create: () => z.json(),
};

export const remote = createTypertRemoteInfo(
  {
    package: 'dsh-tarven-plugin',
    methods: Object.fromEntries(
      TARVEN_RPC_METHODS.map((method) => [
        `tarven/${method}`,
        {
          service: 'tarven',
          description: `Tarven ${method}`,
          invocation: { kind: 'direct' },
          parameters: [{ name: 'input', source: 'json', codec, strictCodec: codec }],
          result: codec,
        },
      ]),
    ),
  } as Parameters<typeof createTypertRemoteInfo>[0],
  z,
);

export default remote;
