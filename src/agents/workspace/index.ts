import type {
  ChapterKind,
  ChapterRecord,
  CharacterCard,
  DashboardState,
  EntityCard,
  EventLogRecord,
  FeedbackFailureNotice,
  FeedbackPolarity,
  FeedbackTarget,
  FeedbackUiEntry,
  GameInfo,
  GamePhase,
  GameSummary,
  ObserverDomain,
  PlayerCharacter,
  SceneCard,
  ScenePositionState,
  SceneProposalPublic,
  SubjectRecord,
  TurnCheckpoint,
  WorldSettingCard,
} from '../../ui/remote.ts';
import {
  editArchivedChapter,
  listArchivedEvents,
  parseArchiveDraft,
  publishChapterArchive,
  readArchiveDraftState,
  validateEventsAgainstSource,
  writeArchiveDraft,
} from './archives.ts';
import {
  appendTurnCheckpoint,
  bindChapterSession,
  createChapter,
  enterScene,
  getScenePosition,
  listChapters,
  listTurnCheckpoints,
  readChapter,
  readChapterSource,
  rewindScenePosition,
  snapshotChapterTranscript,
  updateChapter,
} from './chapters.ts';
import {
  advanceChapterFlowNode,
  appendArcLedger,
  arcLedgerFilePath,
  buildStoryDirectionPullBlock,
  chapterDirectionDir,
  chapterDirectionFilePath,
  consumeStageCue,
  decrementChapterFlowTurn,
  directionChannelStatePath,
  ensureChapterFlowSummary,
  formatArcLedgerEntry,
  incrementChapterFlowTurn,
  parseFlowProposal,
  promoteFlowProposal,
  readArcLedger,
  readChapterDirection,
  readChapterFlow,
  readChapterFlowSummary,
  readDirectionChannelState,
  readStoryDirectionPullBlock,
  resetChapterFlowTimer,
  writeChapterDirection,
  writeChapterFlow,
  writeChapterFlowSummary,
  writeDirectionChannelState,
  writeFlowProposal,
  type ArcLedgerEntry,
  type ChapterDirection,
  type ChapterDirectionInput,
  type DirectionChannelState,
  type DirectionLeadAction,
  type StageCueState,
} from './flow.ts';
import {
  appendObservationEvent,
  ensureObserverDirectories,
  inheritPlayerPreferences,
  listObservationEvents,
  readAllObserverSummaries,
  readObserverDocs,
  readProfileMd,
  readTextSnapshot,
  rebuildProfileMd,
  recordFeedback,
  saveTextSnapshot,
} from './observers.ts';
import { WorkspacePaths } from './paths.ts';
import {
  parseCharacterProposal,
  parseSceneProposal,
  promoteCharacterProposal,
  promoteSceneProposal,
  writeCharacterProposal,
  writeSceneProposal,
} from './staging.ts';
import type {
  ArchiveDraftState,
  ChapterFlowState,
  ChapterSourceSnapshot,
  CharacterProposalRecord,
  FlowNodeRecord,
  FlowProposalRecord,
  ObservationEnvelope,
  TranscriptTurnInput,
} from './types.ts';
import {
  confirmCoCreation,
  createGame,
  getCharacter,
  getGame,
  getScene,
  getSubject,
  hasCharacter,
  hasGame,
  hasSubject,
  listCharacters,
  listEntityCards,
  listGames,
  listScenes,
  listSubjects,
  listWorldSettings,
  readDirectionMd,
  readOpeningMd,
  readPlayerCharacter,
  readWorldMd,
  sceneRevision,
  transferSubjectReferences,
  updateGameMeta,
  updatePlayerCharacter,
  upsertSubject,
  upsertWorldSetting,
  writeDirectionMd,
  writeWorldMd,
  type CreateGameOptions,
} from './world.ts';

export * from './types.ts';
export * from './paths.ts';
export * from './markdown.ts';
export {
  MAX_ARC_LEDGER_CHAPTERS,
  MAX_ARC_LEDGER_ENTRY_CHARS,
  MAX_STAGE_CUE_CHARS,
  MAX_STORY_PULL_BLOCK_CHARS,
  appendArcLedger,
  arcLedgerFilePath,
  buildStoryDirectionPullBlock,
  chapterDirectionDir,
  chapterDirectionFilePath,
  consumeStageCue,
  directionChannelStatePath,
  formatArcLedgerEntry,
  readArcLedger,
  readChapterDirection,
  readDirectionChannelState,
  readStoryDirectionPullBlock,
  writeChapterDirection,
  writeDirectionChannelState,
  type ArcLedgerEntry,
  type ChapterDirection,
  type ChapterDirectionInput,
  type DirectionChannelState,
  type DirectionLeadAction,
  type StageCueState,
} from './flow.ts';
export {
  DEFAULT_PROFILE_MD,
  DEFAULT_WRITING_SUMMARY_MD,
  isDefaultOnlyProfileMd,
} from './observers.ts';
export {
  CHARACTER_PROPOSAL_SECTIONS,
  type CharacterProposal,
  type CharacterProposalPublicFields,
  type CharacterProposalSection,
} from './staging.ts';

/**
 * Markdown-first persistence layer for all games under `<workspaceRoot>/games/<gameId>/`.
 */
export class GameWorkspace extends WorkspacePaths {
  // ── Game Lifecycle & Co-Creation ─────────────────────────────────────────────

  createGame(options: CreateGameOptions = {}): GameInfo {
    return createGame(this, options);
  }

  hasGame(gameId: string): boolean {
    return hasGame(this, gameId);
  }

  listGames(): GameSummary[] {
    return listGames(this);
  }

  getGame(gameId: string): GameInfo {
    return getGame(this, gameId);
  }

  updateGameMeta(
    gameId: string,
    patch: {
      title?: string;
      workspaceId?: string;
      phase?: GamePhase;
      coCreationConfirmed?: boolean;
      coCreationSessionId?: string;
    },
  ): GameInfo {
    return updateGameMeta(this, gameId, patch);
  }

  confirmCoCreation(gameId: string): { game: GameInfo; chapter: ChapterRecord } {
    return confirmCoCreation(this, gameId);
  }

  // ── World Files & Player Character ───────────────────────────────────────────

  readWorldMd(gameId: string): string {
    return readWorldMd(this, gameId);
  }

  writeWorldMd(gameId: string, content: string): void {
    writeWorldMd(this, gameId, content);
  }

  readDirectionMd(gameId: string): string {
    return readDirectionMd(this, gameId);
  }

  writeDirectionMd(gameId: string, directive: string, action: 'append' | 'replace' = 'append'): string {
    return writeDirectionMd(this, gameId, directive, action);
  }

  readOpeningMd(gameId: string): string {
    return readOpeningMd(this, gameId);
  }

  readPlayerCharacter(gameId: string): PlayerCharacter | null {
    return readPlayerCharacter(this, gameId);
  }

  updatePlayerCharacter(
    gameId: string,
    input: { revision: number; name: string; description: string },
  ): PlayerCharacter {
    return updatePlayerCharacter(this, gameId, input);
  }

  // ── Subjects (`world/subjects/*.md`) ─────────────────────────────────────────

  hasSubject(gameId: string, subjectId: string): boolean {
    return hasSubject(this, gameId, subjectId);
  }

  getSubject(gameId: string, subjectId: string): SubjectRecord {
    return getSubject(this, gameId, subjectId);
  }

  listSubjects(gameId: string): SubjectRecord[] {
    return listSubjects(this, gameId);
  }

  upsertSubject(gameId: string, subject: SubjectRecord): SubjectRecord {
    return upsertSubject(this, gameId, subject);
  }

  // ── Characters (`world/characters/*.md`) ─────────────────────────────────────

  hasCharacter(gameId: string, charId: string): boolean {
    return hasCharacter(this, gameId, charId);
  }

  listCharacters(gameId: string): CharacterCard[] {
    return listCharacters(this, gameId);
  }

  getCharacter(gameId: string, charId: string): CharacterCard {
    return getCharacter(this, gameId, charId);
  }

  // ── Scenes (`world/scenes/*.md`) ─────────────────────────────────────────────

  listScenes(gameId: string): SceneCard[] {
    return listScenes(this, gameId);
  }

  getScene(gameId: string, sceneId: string): SceneCard {
    return getScene(this, gameId, sceneId);
  }

  sceneRevision(gameId: string): number {
    return sceneRevision(this, gameId);
  }

  // ── World Settings (`world/settings/*.md`) ───────────────────────────────────

  listWorldSettings(gameId: string): WorldSettingCard[] {
    return listWorldSettings(this, gameId);
  }

  upsertWorldSetting(
    gameId: string,
    input: { id?: string; title: string; ownerIds: string[]; content: string },
  ): WorldSettingCard {
    return upsertWorldSetting(this, gameId, input);
  }

  listEntityCards(gameId: string): EntityCard[] {
    return listEntityCards(this, gameId);
  }

  // ── Staging Proposals (`CharacterDesigner` & `SceneDesigner`) ───────────────

  writeCharacterProposal(gameId: string, reviewId: string, proposal: CharacterProposalRecord): string {
    return writeCharacterProposal(this, gameId, reviewId, proposal);
  }

  parseCharacterProposal(gameId: string, reviewId: string): CharacterProposalRecord {
    return parseCharacterProposal(this, gameId, reviewId);
  }

  promoteCharacterProposal(
    gameId: string,
    reviewId: string,
    options: {
      charId?: string;
      fromSubjectId?: string;
      expectedSubjectSnapshot?: SubjectRecord;
    } = {},
  ): CharacterCard {
    return promoteCharacterProposal(this, gameId, reviewId, options);
  }

  writeSceneProposal(gameId: string, reviewId: string, proposal: SceneProposalPublic): string {
    return writeSceneProposal(this, gameId, reviewId, proposal);
  }

  parseSceneProposal(gameId: string, reviewId: string): SceneProposalPublic {
    return parseSceneProposal(this, gameId, reviewId);
  }

  promoteSceneProposal(
    gameId: string,
    reviewId: string,
    options: {
      chapterId: string;
      sceneId?: string;
      expectedSceneRevision?: number;
      operationSeq?: number;
    },
  ): SceneCard {
    return promoteSceneProposal(this, gameId, reviewId, options);
  }

  transferSubjectReferences(gameId: string, fromSubjectId: string, toCharacterId: string): void {
    transferSubjectReferences(this, gameId, fromSubjectId, toCharacterId);
  }

  // ── Chapters, Scene Trail & Transcript Snapshot ─────────────────────────────

  listChapters(gameId: string): ChapterRecord[] {
    return listChapters(this, gameId);
  }

  readChapter(gameId: string, chapterId: string): ChapterRecord {
    return readChapter(this, gameId, chapterId);
  }

  createChapter(
    gameId: string,
    input: {
      kind: ChapterKind;
      title?: string;
      characterIds?: string[];
      locationId?: string;
      opening?: string;
    },
  ): ChapterRecord {
    return createChapter(this, gameId, input);
  }

  updateChapter(
    gameId: string,
    chapterId: string,
    mutator: (chapter: ChapterRecord) => ChapterRecord | void,
  ): ChapterRecord {
    return updateChapter(this, gameId, chapterId, mutator);
  }

  bindChapterSession(gameId: string, chapterId: string, sessionId: string): ChapterRecord {
    return bindChapterSession(this, gameId, chapterId, sessionId);
  }

  enterScene(gameId: string, chapterId: string, sceneId: string, operationSeq = 0): ScenePositionState {
    return enterScene(this, gameId, chapterId, sceneId, operationSeq);
  }

  rewindScenePosition(gameId: string, chapterId: string, fromSeq: number): ScenePositionState {
    return rewindScenePosition(this, gameId, chapterId, fromSeq);
  }

  getScenePosition(gameId: string, chapterId: string): ScenePositionState {
    return getScenePosition(this, gameId, chapterId);
  }

  snapshotChapterTranscript(
    gameId: string,
    chapterId: string,
    turns: readonly TranscriptTurnInput[],
  ): ChapterSourceSnapshot {
    return snapshotChapterTranscript(this, gameId, chapterId, turns);
  }

  readChapterSource(
    gameId: string,
    chapterId: string,
    sourceId?: string,
  ): { id: string; text: string; lineCount: number; ranges: ChapterSourceSnapshot['ranges'] } {
    return readChapterSource(this, gameId, chapterId, sourceId);
  }

  // ── Chapter Archive Draft / Publish & Checkpoints ───────────────────────────

  writeArchiveDraft(gameId: string, chapterId: string, draft: ArchiveDraftState): string {
    return writeArchiveDraft(this, gameId, chapterId, draft);
  }

  readArchiveDraftState(gameId: string, chapterId: string): ArchiveDraftState | null {
    return readArchiveDraftState(this, gameId, chapterId);
  }

  parseArchiveDraft(
    gameId: string,
    chapterId: string,
    options?: { enforceConciseLength?: boolean },
  ): ArchiveDraftState {
    return parseArchiveDraft(this, gameId, chapterId, options);
  }

  validateEventsAgainstSource(
    events: readonly EventLogRecord[],
    validSubjectIds: ReadonlySet<string>,
    lineCount: number,
    options?: { enforceConciseLength?: boolean; sourceText?: string },
  ): void {
    validateEventsAgainstSource(events, validSubjectIds, lineCount, options);
  }

  publishChapterArchive(gameId: string, chapterId: string, expectedRevision?: number): ChapterRecord {
    return publishChapterArchive(this, gameId, chapterId, expectedRevision);
  }

  editArchivedChapter(
    gameId: string,
    chapterId: string,
    input: { revision: number; events: EventLogRecord[]; continuation: string },
  ): ChapterRecord {
    return editArchivedChapter(this, gameId, chapterId, input);
  }

  listArchivedEvents(
    gameId: string,
    filter: { subjectId?: string; chapterId?: string } = {},
  ): EventLogRecord[] {
    return listArchivedEvents(this, gameId, filter);
  }

  appendTurnCheckpoint(gameId: string, checkpoint: TurnCheckpoint): void {
    appendTurnCheckpoint(this, gameId, checkpoint);
  }

  listTurnCheckpoints(gameId: string, chapterId?: string): TurnCheckpoint[] {
    return listTurnCheckpoints(this, gameId, chapterId);
  }

  // ── Observer Persistence, POP v1 Event Log & 16-File Inheritance ────────────

  ensureObserverDirectories(gameId: string): void {
    ensureObserverDirectories(this, gameId);
  }

  readObserverDocs(
    gameId: string,
    domain: ObserverDomain,
  ): { memoryMd: string; hypothesesMd: string; summaryMd: string } {
    return readObserverDocs(this, gameId, domain);
  }

  readAllObserverSummaries(gameId: string): Record<ObserverDomain, string> {
    return readAllObserverSummaries(this, gameId);
  }

  readProfileMd(gameId: string): string {
    return readProfileMd(this, gameId);
  }

  rebuildProfileMd(gameId: string): string {
    return rebuildProfileMd(this, gameId);
  }

  inheritPlayerPreferences(sourceGameId: string, targetGameId: string): void {
    inheritPlayerPreferences(this, (id) => this.hasGame(id), sourceGameId, targetGameId);
  }

  appendObservationEvent(
    gameId: string,
    input: Omit<ObservationEnvelope, 'schemaVersion' | 'eventId' | 'gameId' | 'createdAt'> & { eventId?: string },
  ): ObservationEnvelope {
    return appendObservationEvent(this, gameId, input);
  }

  listObservationEvents(gameId: string): ObservationEnvelope[] {
    return listObservationEvents(this, gameId);
  }

  recordFeedback(input: {
    gameId: string;
    chapterId?: string;
    turnId?: string;
    uiEntry: FeedbackUiEntry;
    target: FeedbackTarget;
    domain: ObserverDomain | 'shared';
    polarity: FeedbackPolarity;
    continueSeeingRating?: 'more' | 'normal' | 'less';
    exploreMore?: boolean;
    freeText?: string;
    scope?: 'current_game' | 'long_term';
  }): ObservationEnvelope {
    return recordFeedback(this, input);
  }

  saveTextSnapshot(
    gameId: string,
    snapshot: { messageId: string; chapterId?: string; turnId?: string; text: string },
  ): void {
    saveTextSnapshot(this, gameId, snapshot);
  }

  readTextSnapshot(gameId: string, messageId: string): string | undefined {
    return readTextSnapshot(this, gameId, messageId);
  }

  // ── Chapter Flow State (`chapters/<chapterId>/flow/`) & Staging Proposals ────

  writeFlowProposal(gameId: string, reviewId: string, proposal: FlowProposalRecord): string {
    return writeFlowProposal(this, gameId, reviewId, proposal);
  }

  parseFlowProposal(gameId: string, reviewId: string): FlowProposalRecord {
    return parseFlowProposal(this, gameId, reviewId);
  }

  ensureChapterFlowSummary(gameId: string, chapterId: string): string {
    return ensureChapterFlowSummary(this, gameId, chapterId);
  }

  readChapterFlowSummary(gameId: string, chapterId: string): string {
    return readChapterFlowSummary(this, gameId, chapterId);
  }

  writeChapterFlowSummary(gameId: string, chapterId: string, content: string): void {
    writeChapterFlowSummary(this, gameId, chapterId, content);
  }

  readChapterFlow(gameId: string, chapterId: string): ChapterFlowState | null {
    return readChapterFlow(this, gameId, chapterId);
  }

  writeChapterFlow(gameId: string, chapterId: string, state: ChapterFlowState): ChapterFlowState {
    return writeChapterFlow(this, gameId, chapterId, state);
  }

  promoteFlowProposal(
    gameId: string,
    chapterId: string,
    reviewId: string,
    options: {
      wish: string;
      wishId?: string;
      wishStartSeq?: number;
      lastDesignSeq?: number;
    },
  ): ChapterFlowState {
    return promoteFlowProposal(this, gameId, chapterId, reviewId, options);
  }

  advanceChapterFlowNode(
    gameId: string,
    chapterId: string,
    operationSeq?: number,
  ): {
    status: 'advanced' | 'completed';
    completedNode: FlowNodeRecord;
    currentNode: FlowNodeRecord | null;
    flow: ChapterFlowState;
  } {
    return advanceChapterFlowNode(this, gameId, chapterId, operationSeq);
  }

  incrementChapterFlowTurn(
    gameId: string,
    chapterId: string,
    userSeq?: number,
  ): { timedOut: boolean; flow: ChapterFlowState | null } {
    return incrementChapterFlowTurn(this, gameId, chapterId, userSeq);
  }

  decrementChapterFlowTurn(gameId: string, chapterId: string): ChapterFlowState | null {
    return decrementChapterFlowTurn(this, gameId, chapterId);
  }

  resetChapterFlowTimer(gameId: string, chapterId: string): ChapterFlowState | null {
    return resetChapterFlowTimer(this, gameId, chapterId);
  }

  // ── Tier-1 Chapter Direction Channel (`chapters/<chapterId>/direction/`) & Arc Ledger ──

  chapterDirectionDir(gameId: string, chapterId: string): string {
    return chapterDirectionDir(this, gameId, chapterId);
  }

  readChapterDirection(gameId: string, chapterId: string): ChapterDirection | null {
    return readChapterDirection(this, gameId, chapterId);
  }

  writeChapterDirection(
    gameId: string,
    chapterId: string,
    input: ChapterDirectionInput & { updatedAt?: string },
  ): ChapterDirection {
    return writeChapterDirection(this, gameId, chapterId, input);
  }

  readDirectionChannelState(gameId: string, chapterId: string): DirectionChannelState {
    return readDirectionChannelState(this, gameId, chapterId);
  }

  writeDirectionChannelState(
    gameId: string,
    chapterId: string,
    state: DirectionChannelState,
  ): DirectionChannelState {
    return writeDirectionChannelState(this, gameId, chapterId, state);
  }

  consumeStageCue(
    gameId: string,
    chapterId: string,
  ): { cue: string | null; remainingTurns: number; state: DirectionChannelState } {
    return consumeStageCue(this, gameId, chapterId);
  }

  readStoryDirectionPullBlock(
    gameId: string,
    chapterId: string,
    options?: { consumeCue?: boolean; maxChars?: number },
  ): string {
    return readStoryDirectionPullBlock(this, gameId, chapterId, options);
  }

  readArcLedger(gameId: string): string[] {
    return readArcLedger(this, gameId);
  }

  appendArcLedger(gameId: string, entry: string | ArcLedgerEntry): string[] {
    return appendArcLedger(this, gameId, entry);
  }

  // ── Dashboard State Aggregation ─────────────────────────────────────────────

  buildDashboardState(
    options: {
      gameId?: string;
      chapterId?: string;
      feedbackFailures?: FeedbackFailureNotice[];
      effectiveMessageIds?: ReadonlySet<string>;
    } = {},
  ): DashboardState {
    const games = this.listGames();
    const selectedId = options.gameId ?? games[0]?.gameId;
    if (!selectedId || !this.hasGame(selectedId)) {
      return {
        game: null,
        games,
        cards: [],
        worldFiles: { worldMd: '', directionMd: '' },
        playerCharacter: null,
        summaries: { character: '', plot: '', world: '', scene: '', writing: '' },
        profileMd: '',
        checkpoints: [],
        feedbackFailures: [],
        subjects: [],
        eventLogs: [],
        sceneState: null,
        chapters: [],
      };
    }

    const game = this.getGame(selectedId);
    const chapters = this.listChapters(selectedId);
    const chapter = options.chapterId ? chapters.find((c) => c.id === options.chapterId) : undefined;
    let checkpoints = this.listTurnCheckpoints(selectedId, chapter?.id);
    if (options.effectiveMessageIds) {
      checkpoints = checkpoints.filter((c) => options.effectiveMessageIds!.has(c.assistantMessageId));
    }

    return {
      game,
      games,
      cards: this.listEntityCards(selectedId),
      worldFiles: {
        worldMd: this.readWorldMd(selectedId),
        directionMd: this.readDirectionMd(selectedId),
      },
      playerCharacter: this.readPlayerCharacter(selectedId),
      summaries: this.readAllObserverSummaries(selectedId),
      profileMd: this.readProfileMd(selectedId),
      checkpoints,
      feedbackFailures: options.feedbackFailures ?? [],
      subjects: this.listSubjects(selectedId),
      eventLogs: this.listArchivedEvents(selectedId),
      sceneState: chapter ? this.getScenePosition(selectedId, chapter.id) : null,
      chapters,
      ...(chapter ? { chapter } : {}),
      ...(chapter?.activeWish ? { activeWish: chapter.activeWish } : {}),
    };
  }
}
