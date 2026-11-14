/**
 * Tarven — Unified Preference Observation Protocol (POP v1) & Core Domain Types
 */

export const OBSERVER_DOMAINS = [
  'character',
  'plot',
  'world',
  'scene',
  'writing',
] as const;

export type ObserverDomain = (typeof OBSERVER_DOMAINS)[number];
export type EventDomain = ObserverDomain | 'shared';

export type ObservationKind =
  | 'Hypothesis'
  | 'Exposure'
  | 'Feedback'
  | 'Inference';

export type TargetType =
  | 'character'
  | 'location'
  | 'world_fact'
  | 'story_message'
  | 'game';

export interface ObservationTarget {
  type: TargetType;
  id: string;
  version?: string;
}

export type PreferenceMeaning =
  | 'like'
  | 'dislike'
  | 'uninterested'
  | 'want_more'
  | 'continuity_sensitive'
  | 'undetermined';

export interface HypothesisPayload {
  hypothesisId: string;
  feature: string;
  category?: 'appearance' | 'personality';
  keywords: string[];
  aliases?: string[];
  parentConcept?: string;
  explanation: string;
  applicableConditions: string[];
  counterExamples: string[];
  evidenceRefs: string[];
  alternativeExplanations: string[];
  questionsToTest: string[];
  status: 'active' | 'revised' | 'retracted';
  relatedHypothesisIds?: string[];
}

export type ExposureStatus = 'shown' | 'accepted' | 'rejected' | 'superseded';

export interface ExposurePayload {
  exposureId: string;
  messageId: string;
  contentVersion: string;
  contentExcerpt: string;
  status: ExposureStatus;
  toolCallId?: string;
  plannedKeywords?: string[];
  actualKeywords?: string[];
  annotatedByObserver?: boolean;
  annotatedAt?: string;
}

export interface FeedbackPayload {
  feedbackId: string;
  /** UI entry type that generated this feedback; determines target domain without semantic routing */
  uiEntry:
    | 'character_card'
    | 'location_card'
    | 'world_fact_card'
    | 'message_plot'
    | 'message_writing'
    | 'rollback'
    | 'co_creation'
    | 'preference_correction';
  polarity: PreferenceMeaning;
  /** Specifically for character cards: hating a villain != not wanting them in the story */
  continueSeeingRating?: 'high' | 'medium' | 'low';
  /** Specifically for location cards: desire for further exploration */
  exploreMore?: boolean;
  freeText: string;
  scope?: 'current_game' | 'long_term';
  rejectedVersionId?: string;
  acceptedVersionId?: string;
}

export interface InferencePayload {
  inferenceId: string;
  judgment: PreferenceMeaning;
  summary: string;
  applicableConditions: string[];
  counterExamples: string[];
  uncertainty: 'low' | 'medium' | 'high' | 'insufficient_evidence';
  relationToPrior: 'new' | 'confirms' | 'refines' | 'contradicts' | 'retracts' | 'undetermined';
  priorInferenceId?: string;
  evidenceRefs: string[];
}

export type ObservationPayload =
  | HypothesisPayload
  | ExposurePayload
  | FeedbackPayload
  | InferencePayload;

export interface ObservationEnvelope<P = ObservationPayload> {
  schemaVersion: 1;
  eventId: string;
  kind: ObservationKind;
  domain: EventDomain;
  playerId: string;
  gameId?: string;
  branchId?: string;
  chapterId?: string;
  turnId?: string;
  createdAt: string;
  sourceRefs: string[];
  target: ObservationTarget;
  payload: P;
}

export interface CrossDomainHint {
  targetDomain: ObserverDomain;
  hint: string;
  sourceEventId: string;
  createdAt: string;
}

/**
 * Minimum output contract for every Observer execution
 */
export interface ObserverRunResult {
  domain: ObserverDomain;
  sessionId: string;
  sessionRotated: boolean;
  processedEventIds: string[];
  updatedHypotheses: string[];
  newInferences: string[];
  crossDomainHints: CrossDomainHint[];
  summaryChanged: boolean;
  result: 'updated' | 'no_update' | 'needs_more_evidence' | 'failed';
  errorMessage?: string;
}

/**
 * Tool Contracts for Story Agent -> Observer active consultation
 */
export interface DesignCharacterInput {
  /** Exact native caller; used to attach a managed design child to its Story session. */
  /** Internal: native review defers publication until acceptance. */
  deferPersistence?: boolean;
  revisionContext?: string;
  parentSessionId?: string;
  signal?: AbortSignal;
  entityId?: string;
  confirmedName?: string;
  knownFacts?: string;
  playerId?: string;
  gameId?: string;
  branchId?: string;
  chapterId?: string;
  turnId?: string;
  worldContext: string;
  roleInStory: string;
  constraints?: string;
}

export interface DesignCharacterOutput {
  toolCallId: string;
  exposureId: string;
  template: {
    suggestedName: string;
    gender: string;
    identity: string;
    appearance: string;
    personality: string;
    relationshipDynamic: string;
    narrativeHook: string;
  };
  candidateKeywords: string[];
  explorationKeywords: string[];
  rationale: string;
  hypothesisRefs: string[];
  freeformNotes: string;
}

export interface ConsultWorldInput {
  /** Internal: native review defers publication until acceptance. */
  deferPersistence?: boolean;
  revisionContext?: string;
  parentSessionId?: string;
  signal?: AbortSignal;
  storyContext?: string;
  playerId?: string;
  gameId?: string;
  branchId?: string;
  chapterId?: string;
  context: string;
  themeOverride?: string;
}

export interface ConsultWorldOutput {
  toolCallId: string;
  proposals: Array<{
    id: string;
    title: string;
    genre: string;
    coreConflict: string;
    openingHook: string;
    matchedKeywords: string[];
    explorationElement: string;
  }>;
  rationale: string;
  hypothesisRefs: string[];
  freeformNotes: string;
}

export interface ConsultSceneInput {
  /** Internal: native review defers publication until acceptance. */
  deferPersistence?: boolean;
  revisionContext?: string;
  parentSessionId?: string;
  signal?: AbortSignal;
  storyContext?: string;
  playerId?: string;
  gameId?: string;
  branchId?: string;
  chapterId?: string;
  locationId?: string;
  locationName?: string;
  scenePurpose: string;
  participatingCharacters?: string[];
}

export interface ConsultSceneOutput {
  toolCallId: string;
  sceneTemplate: {
    suggestedLocation: string;
    atmosphere: string;
    sensoryDetails: string[];
    stagingDynamic: string;
  };
  candidateKeywords: string[];
  rationale: string;
  hypothesisRefs: string[];
  freeformNotes: string;
}

/**
 * Turn Evidence & Game Lifecycle Types
 */
export interface TurnCheckpoint {
  chapterId?: string;
  nativeTurn?: string;
  checkpointId: string;
  gameId: string;
  branchId: string;
  turnId: string;
  turnNumber: number;
  sessionSeq: number;
  userMessageId?: string;
  assistantMessageId: string;
  assistantText: string;
  toolCallIds: string[];
  createdAt: string;
}

export interface CoCreationDraft {
  coCreationSessionId?: string;
  proposals: ConsultWorldOutput['proposals'];
  selectedProposalId?: string;
  customGenre?: string;
  customDirection: string;
  customOpening: string;
  worldSummary?: string;
  playerName?: string;
  protagonistSummary?: string;
  openingSummary?: string;
  toneNotes?: string;
  readyToStart?: boolean;
  suggestedReplies?: string[];
  negotiationHistory: Array<{
    role: 'player' | 'story_agent' | 'co_creation_agent';
    text: string;
    createdAt: string;
  }>;
  confirmed: boolean;
}

export interface GameMetadata {
  playerCharacter?: { name: string; description: string; revision: number };
  workspaceId?: string;
  gameId: string;
  playerId: string;
  title: string;
  phase: 'co_creation' | 'playing';
  createdAt: string;
  updatedAt: string;
  coCreation: CoCreationDraft;
}

export interface PromptContextSnapshot {
  version: number;
  hash: string;
  gameId: string;
  branchId: string;
  assembledAt: string;
  plotSummary: string;
  writingSummary: string;
  sceneSummary: string;
  directionSummary: string;
  renderedText: string;
}

export interface ObserverSessionState {
  domain: ObserverDomain;
  sessionId: string;
  generation: number;
  turnCount: number;
  contextBytes: number;
  maxTurns: number;
  maxContextBytes: number;
  lastCursorEventId?: string;
  rotatedAt?: string;
  rotationHistory: Array<{
    oldSessionId: string;
    newSessionId: string;
    reason: 'max_turns' | 'max_bytes' | 'batch_compaction' | 'manual';
    memoryCommittedAt: string;
  }>;
}
