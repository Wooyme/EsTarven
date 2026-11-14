/**
 * Tarven — Preference Observation Protocol (POP v1) Append-Only Event Store
 *
 * Implements:
 * - Four unified envelope types: Hypothesis, Exposure, Feedback, Inference
 * - Append-only JSONL persistence in workspace/players/<player-id>/observer-events/
 * - Idempotent event recording & cursor tracking per Observer
 * - Explicit UI entry -> Observer domain binding (ZERO semantic routing)
 * - Cross-branch Exposure lifecycle (shown -> accepted / rejected / superseded)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  EventDomain,
  ExposurePayload,
  ExposureStatus,
  FeedbackPayload,
  HypothesisPayload,
  InferencePayload,
  ObservationEnvelope,
  ObservationKind,
  ObservationPayload,
  ObservationTarget,
  ObserverDomain,
} from './types.ts';

export function resolveExplicitDomainFromUiEntry(
  uiEntry: FeedbackPayload['uiEntry'],
  explicitDomain?: EventDomain,
): EventDomain {
  switch (uiEntry) {
    case 'character_card':
      return 'character';
    case 'location_card':
      return 'scene';
    case 'world_fact_card':
    case 'co_creation':
      return 'world';
    case 'message_plot':
      return 'plot';
    case 'message_writing':
      return 'writing';
    case 'rollback':
      // Unclassified rollback MUST stay 'shared' — never infer domain from story text
      return explicitDomain ?? 'shared';
    case 'preference_correction':
      return explicitDomain ?? 'shared';
  }
}

export class ProtocolEventStore {
  constructor(private readonly workspaceRoot: string) {}

  private eventsDir(playerId: string): string {
    return path.join(this.workspaceRoot, 'players', playerId, 'observer-events');
  }

  private eventsFilePath(playerId: string): string {
    return path.join(this.eventsDir(playerId), 'events.jsonl');
  }

  private snapshotsFilePath(playerId: string): string {
    return path.join(this.eventsDir(playerId), 'text-snapshots.jsonl');
  }

  ensureDirs(playerId: string): void {
    fs.mkdirSync(this.eventsDir(playerId), { recursive: true });
  }

  /**
   * Save an immutable text snapshot so rolled-back / rejected branch messages remain inspectable
   */
  saveTextSnapshot(params: {
    playerId: string;
    snapshotId: string;
    gameId: string;
    branchId: string;
    chapterId?: string;
    turnId: string;
    messageId: string;
    text: string;
    createdAt?: string;
  }): void {
    this.ensureDirs(params.playerId);
    const file = this.snapshotsFilePath(params.playerId);
    const existing = this.readTextSnapshot(params.playerId, params.snapshotId);
    if (existing) return;
    const record = {
      snapshotId: params.snapshotId,
      gameId: params.gameId,
      branchId: params.branchId,
      chapterId: params.chapterId,
      turnId: params.turnId,
      messageId: params.messageId,
      text: params.text,
      createdAt: params.createdAt ?? new Date().toISOString(),
    };
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  }

  readTextSnapshot(
    playerId: string,
    snapshotIdOrMessageId: string,
  ): {
    snapshotId: string;
    gameId: string;
    branchId: string;
    chapterId?: string;
    turnId: string;
    messageId: string;
    text: string;
    createdAt: string;
  } | null {
    const file = this.snapshotsFilePath(playerId);
    if (!fs.existsSync(file)) return null;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (
          parsed.snapshotId === snapshotIdOrMessageId ||
          parsed.messageId === snapshotIdOrMessageId
        ) {
          return parsed;
        }
      } catch {
        // ignore malformed line
      }
    }
    return null;
  }

  /**
   * Idempotently append an ObservationEnvelope to events.jsonl.
   * If an event with the same eventId already exists, returns the existing envelope without duplicating.
   */
  append<P extends ObservationPayload>(
    input: Omit<ObservationEnvelope<P>, 'schemaVersion' | 'eventId' | 'createdAt'> & {
      eventId?: string;
      createdAt?: string;
    },
  ): ObservationEnvelope<P> {
    this.ensureDirs(input.playerId);
    const deterministicId =
      input.eventId ??
      `evt-${input.kind.toLowerCase()}-${crypto.randomUUID().slice(0, 12)}`;

    const existing = this.getById<P>(input.playerId, deterministicId);
    if (existing) {
      return existing;
    }

    const envelope: ObservationEnvelope<P> = {
      schemaVersion: 1,
      eventId: deterministicId,
      kind: input.kind,
      domain: input.domain,
      playerId: input.playerId,
      ...(input.gameId ? { gameId: input.gameId } : {}),
      ...(input.chapterId ? { chapterId: input.chapterId } : {}),
      ...(input.branchId ? { branchId: input.branchId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      createdAt: input.createdAt ?? new Date().toISOString(),
      sourceRefs: [...input.sourceRefs],
      target: { ...input.target },
      payload: input.payload,
    };

    fs.appendFileSync(
      this.eventsFilePath(input.playerId),
      JSON.stringify(envelope) + '\n',
      'utf8',
    );
    return envelope;
  }

  /**
   * Read all raw appended envelopes for a player
   */
  readAllRaw(playerId: string): ObservationEnvelope[] {
    const file = this.eventsFilePath(playerId);
    if (!fs.existsSync(file)) return [];
    const content = fs.readFileSync(file, 'utf8');
    const result: ObservationEnvelope[] = [];
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        result.push(JSON.parse(trimmed) as ObservationEnvelope);
      } catch {
        // skip corrupted line
      }
    }
    return result;
  }

  /**
   * Read folded envelopes where later Exposure status / actualKeywords updates
   * update the effective view while keeping the raw JSONL log append-only and immutable.
   */
  listEvents(
    playerId: string,
    filter?: {
      kind?: ObservationKind;
      domain?: EventDomain;
      gameId?: string;
      branchId?: string;
    chapterId?: string;
      targetId?: string;
    },
  ): ObservationEnvelope[] {
    const raw = this.readAllRaw(playerId);
    const byId = new Map<string, ObservationEnvelope>();

    for (const evt of raw) {
      if (evt.kind === 'Exposure') {
        const expPayload = evt.payload as ExposurePayload;
        const prior = Array.from(byId.values()).find(
          (e) =>
            e.kind === 'Exposure' &&
            (e.payload as ExposurePayload).exposureId === expPayload.exposureId,
        );
        if (prior) {
          // Fold status/actualKeywords update onto the exposure view while keeping both in raw JSONL
          byId.set(prior.eventId, {
            ...prior,
            sourceRefs: Array.from(new Set([...prior.sourceRefs, ...evt.sourceRefs])),
            payload: {
              ...(prior.payload as ExposurePayload),
              ...expPayload,
            },
          });
          continue;
        }
      }
      byId.set(evt.eventId, evt);
    }

    let list = Array.from(byId.values());
    if (filter?.kind) list = list.filter((e) => e.kind === filter.kind);
    if (filter?.domain) list = list.filter((e) => e.domain === filter.domain);
    if (filter?.gameId) list = list.filter((e) => e.gameId === filter.gameId);
    if (filter?.branchId) list = list.filter((e) => e.branchId === filter.branchId);
    if (filter?.targetId) list = list.filter((e) => e.target.id === filter.targetId);
    return list;
  }

  getById<P extends ObservationPayload = ObservationPayload>(
    playerId: string,
    eventId: string,
  ): ObservationEnvelope<P> | null {
    const raw = this.readAllRaw(playerId);
    const found = raw.find((e) => e.eventId === eventId);
    return (found as ObservationEnvelope<P> | undefined) ?? null;
  }

  /**
   * Record an Exposure when Story Agent presents content or calls a design tool.
   * Does NOT invoke an LLM immediately to extract actualKeywords — actualKeywords are extracted
   * lazily when UI feedback arrives or when an Observer reviews the exposure.
   */
  recordExposure(params: {
    eventId?: string;
    exposureId?: string;
    playerId: string;
    domain: EventDomain;
    gameId: string;
    branchId: string;
    chapterId?: string;
    turnId: string;
    messageId: string;
    contentVersion: string;
    contentExcerpt: string;
    fullText?: string;
    status?: ExposureStatus;
    toolCallId?: string;
    plannedKeywords?: string[];
    actualKeywords?: string[];
    sourceRefs?: string[];
    target?: ObservationTarget;
  }): ObservationEnvelope<ExposurePayload> {
    const exposureId = params.exposureId ?? `exp-${crypto.randomUUID().slice(0, 10)}`;
    if (params.fullText) {
      this.saveTextSnapshot({
        playerId: params.playerId,
        snapshotId: params.contentVersion,
        gameId: params.gameId,
        branchId: params.branchId,
      chapterId: params.chapterId,
        turnId: params.turnId,
        messageId: params.messageId,
        text: params.fullText,
      });
    }

    return this.append<ExposurePayload>({
      ...(params.eventId ? { eventId: params.eventId } : {}),
      kind: 'Exposure',
      domain: params.domain,
      playerId: params.playerId,
      gameId: params.gameId,
      branchId: params.branchId,
      chapterId: params.chapterId,
      turnId: params.turnId,
      sourceRefs: params.sourceRefs ?? [params.messageId],
      target: params.target ?? {
        type: 'story_message',
        id: params.messageId,
        version: params.contentVersion,
      },
      payload: {
        exposureId,
        messageId: params.messageId,
        contentVersion: params.contentVersion,
        contentExcerpt: params.contentExcerpt.slice(0, 360),
        status: params.status ?? 'shown',
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        ...(params.plannedKeywords ? { plannedKeywords: params.plannedKeywords } : {}),
        ...(params.actualKeywords ? { actualKeywords: params.actualKeywords } : {}),
      },
    });
  }

  /**
   * Append an immutable status / actualKeywords transition for an existing Exposure
   * (e.g., marking exposures as 'rejected' on rollback, or adding actualKeywords after Observer analysis)
   */
  updateExposure(params: {
    playerId: string;
    exposureId: string;
    status?: ExposureStatus;
    actualKeywords?: string[];
    annotatedByObserver?: boolean;
    sourceRef?: string;
  }): ObservationEnvelope<ExposurePayload> | null {
    const existing = this.listEvents(params.playerId, { kind: 'Exposure' }).find(
      (e) => (e.payload as ExposurePayload).exposureId === params.exposureId,
    ) as ObservationEnvelope<ExposurePayload> | undefined;

    if (!existing) return null;

    const nextPayload: ExposurePayload = {
      ...existing.payload,
      ...(params.status ? { status: params.status } : {}),
      ...(params.actualKeywords ? { actualKeywords: params.actualKeywords } : {}),
      ...(params.annotatedByObserver !== undefined
        ? {
            annotatedByObserver: params.annotatedByObserver,
            annotatedAt: new Date().toISOString(),
          }
        : {}),
    };

    const updateEvent: ObservationEnvelope<ExposurePayload> = {
      schemaVersion: 1,
      eventId: `evt-exp-upd-${crypto.randomUUID().slice(0, 10)}`,
      kind: 'Exposure',
      domain: existing.domain,
      playerId: params.playerId,
      ...(existing.gameId ? { gameId: existing.gameId } : {}),
      ...(existing.branchId ? { branchId: existing.branchId } : {}),
      ...(existing.turnId ? { turnId: existing.turnId } : {}),
      createdAt: new Date().toISOString(),
      sourceRefs: params.sourceRef
        ? Array.from(new Set([...existing.sourceRefs, params.sourceRef]))
        : existing.sourceRefs,
      target: existing.target,
      payload: nextPayload,
    };

    fs.appendFileSync(
      this.eventsFilePath(params.playerId),
      JSON.stringify(updateEvent) + '\n',
      'utf8',
    );
    return updateEvent;
  }

  /**
   * Mark all exposures on a branch after a rollback point as 'rejected'
   */
  markExposuresRejectedAfterTurn(params: {
    playerId: string;
    gameId: string;
    branchId: string;
    chapterId?: string;
    rejectedTurnIds: string[];
    rollbackEventId?: string;
  }): ObservationEnvelope<ExposurePayload>[] {
    const turnSet = new Set(params.rejectedTurnIds);
    const exposures = this.listEvents(params.playerId, {
      kind: 'Exposure',
      gameId: params.gameId,
      branchId: params.branchId,
      chapterId: params.chapterId,
    }) as ObservationEnvelope<ExposurePayload>[];

    const updated: ObservationEnvelope<ExposurePayload>[] = [];
    for (const exp of exposures) {
      if (exp.turnId && turnSet.has(exp.turnId) && exp.payload.status !== 'rejected') {
        const res = this.updateExposure({
          playerId: params.playerId,
          exposureId: exp.payload.exposureId,
          status: 'rejected',
          sourceRef: params.rollbackEventId,
        });
        if (res) updated.push(res);
      }
    }
    return updated;
  }

  /**
   * Record explicit player Feedback from WebUI.
   * Domain is strictly bound from the UI entry type — never inferred from content semantics.
   */
  recordFeedback(params: {
    eventId?: string;
    feedbackId?: string;
    playerId: string;
    gameId?: string;
    branchId?: string;
    chapterId?: string;
    turnId?: string;
    target: ObservationTarget;
    uiEntry: FeedbackPayload['uiEntry'];
    explicitDomain?: EventDomain;
    polarity: FeedbackPayload['polarity'];
    continueSeeingRating?: FeedbackPayload['continueSeeingRating'];
    exploreMore?: boolean;
    freeText: string;
    scope?: FeedbackPayload['scope'];
    rejectedVersionId?: string;
    acceptedVersionId?: string;
    sourceRefs?: string[];
  }): ObservationEnvelope<FeedbackPayload> {
    const domain = resolveExplicitDomainFromUiEntry(params.uiEntry, params.explicitDomain);
    const feedbackId = params.feedbackId ?? `fb-${crypto.randomUUID().slice(0, 10)}`;

    return this.append<FeedbackPayload>({
      ...(params.eventId ? { eventId: params.eventId } : {}),
      kind: 'Feedback',
      domain,
      playerId: params.playerId,
      ...(params.gameId ? { gameId: params.gameId } : {}),
      ...(params.chapterId ? { chapterId: params.chapterId } : {}),
      ...(params.branchId ? { branchId: params.branchId } : {}),
      ...(params.turnId ? { turnId: params.turnId } : {}),
      sourceRefs: params.sourceRefs ?? [params.target.id],
      target: params.target,
      payload: {
        feedbackId,
        uiEntry: params.uiEntry,
        polarity: params.polarity,
        ...(params.continueSeeingRating
          ? { continueSeeingRating: params.continueSeeingRating }
          : {}),
        ...(params.exploreMore !== undefined ? { exploreMore: params.exploreMore } : {}),
        freeText: params.freeText,
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.rejectedVersionId ? { rejectedVersionId: params.rejectedVersionId } : {}),
        ...(params.acceptedVersionId ? { acceptedVersionId: params.acceptedVersionId } : {}),
      },
    });
  }

  recordHypothesis(params: {
    eventId?: string;
    playerId: string;
    domain: ObserverDomain;
    gameId?: string;
    branchId?: string;
    chapterId?: string;
    turnId?: string;
    sourceRefs: string[];
    target: ObservationTarget;
    payload: HypothesisPayload;
  }): ObservationEnvelope<HypothesisPayload> {
    return this.append<HypothesisPayload>({
      ...(params.eventId ? { eventId: params.eventId } : {}),
      kind: 'Hypothesis',
      domain: params.domain,
      playerId: params.playerId,
      ...(params.gameId ? { gameId: params.gameId } : {}),
      ...(params.chapterId ? { chapterId: params.chapterId } : {}),
      ...(params.branchId ? { branchId: params.branchId } : {}),
      ...(params.turnId ? { turnId: params.turnId } : {}),
      sourceRefs: params.sourceRefs,
      target: params.target,
      payload: params.payload,
    });
  }

  recordInference(params: {
    eventId?: string;
    playerId: string;
    domain: ObserverDomain;
    gameId?: string;
    branchId?: string;
    chapterId?: string;
    turnId?: string;
    sourceRefs: string[];
    target: ObservationTarget;
    payload: InferencePayload;
  }): ObservationEnvelope<InferencePayload> {
    return this.append<InferencePayload>({
      ...(params.eventId ? { eventId: params.eventId } : {}),
      kind: 'Inference',
      domain: params.domain,
      playerId: params.playerId,
      ...(params.gameId ? { gameId: params.gameId } : {}),
      ...(params.chapterId ? { chapterId: params.chapterId } : {}),
      ...(params.branchId ? { branchId: params.branchId } : {}),
      ...(params.turnId ? { turnId: params.turnId } : {}),
      sourceRefs: params.sourceRefs,
      target: params.target,
      payload: params.payload,
    });
  }
}
