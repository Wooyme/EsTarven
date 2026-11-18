import type {
  ArchiveDraftData,
  CharacterProposalPublic,
  FeedbackTarget,
  ObserverDomain,
} from '../../ui/remote.ts';
import {
  DEFAULT_MIN_PROPORTIONAL_UNITS,
  countNonWhitespaceChars,
  stripSourceSpeakerPrefix,
} from '../../validators/index.ts';

export interface ParsedMarkdownDoc {
  frontmatter: Record<string, unknown>;
  title: string;
  preamble: string;
  sections: Map<string, string>;
  body: string;
}

export interface CharacterProposalRecord extends CharacterProposalPublic {
  candidateKeywords: string[];
  explorationKeywords: string[];
  rationale: string;
}

export interface ObservationEnvelope {
  schemaVersion: 1;
  eventId: string;
  kind: 'Hypothesis' | 'Exposure' | 'Feedback' | 'Inference' | 'Processed';
  domain: ObserverDomain | 'shared';
  gameId: string;
  chapterId?: string;
  turnId?: string;
  createdAt: string;
  sourceRefs: string[];
  target?: FeedbackTarget;
  payload: Record<string, unknown>;
}

export interface TranscriptTurnInput {
  role: 'user' | 'assistant';
  text: string;
  messageId?: string;
  seq?: number;
}

export interface ChapterSourceSnapshot {
  id: string;
  text: string;
  lineCount: number;
  ranges: { role: 'user' | 'assistant'; messageId?: string; seq?: number; startLine: number; endLine: number }[];
}

export interface ArchiveDraftState extends ArchiveDraftData {
  title?: string;
}

export interface SceneTrailEntry {
  seq: number;
  sceneId: string | null;
}

export const DEFAULT_FLOW_NODE_MAX_TURNS = 3;
export const MIN_FLOW_NODE_MAX_TURNS = 1;
export const MAX_FLOW_NODE_MAX_TURNS = 10;

export interface FlowNodeRecord {
  id: string;
  maxTurns: number;
  ownerNames: string[];
  summary: string;
}

export interface FlowProposalRecord {
  emotionalComparison: string;
  logicalComparison: string;
  nodes: FlowNodeRecord[];
}

export interface ChapterFlowState {
  wishId: string;
  wish: string;
  status: 'active' | 'completed';
  createdAt: string;
  wishStartSeq: number;
  lastDesignSeq: number;
  lastAdvanceSeq?: number;
  currentNodeIndex: number;
  turnCounter: number;
  designVersion: number;
  emotionalComparison: string;
  logicalComparison: string;
  nodes: FlowNodeRecord[];
}

export const MIN_EVENT_LOG_CHARS = DEFAULT_MIN_PROPORTIONAL_UNITS;

export { countNonWhitespaceChars, stripSourceSpeakerPrefix };
