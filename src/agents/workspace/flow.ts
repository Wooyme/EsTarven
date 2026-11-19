import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LEAK_CATEGORIES,
  stripMetadataLeaks,
} from '../../validators/index.ts';
import {
  formatFlowNodesSection,
  parseFlowNodesSection,
  parseMarkdownDocument,
  sectionOf,
  serializeMarkdownDocument,
  writeFileAtomic,
} from './markdown.ts';
import { assertSafeId, type WorkspacePaths } from './paths.ts';
import type { ChapterFlowState, FlowNodeRecord, FlowProposalRecord } from './types.ts';

export type DirectionLeadAction = 'set' | 'keep' | 'switch';

export interface ChapterDirectionInput {
  chapterLead: string;
  leadAction: DirectionLeadAction;
  relationshipArc: string;
  curiosityHook: string;
  selfActualization: string;
  freshnessNote: string;
  directionBrief: string;
}

export interface ChapterDirection extends ChapterDirectionInput {
  version: number;
  updatedAt: string;
}

export interface StageCueState {
  cue: string;
  remainingTurns: number;
  setAt: string;
}

export interface DirectionChannelState {
  sessionId?: string;
  lastWakeSeq: number;
  lastWakeTurn: number;
  wakeCount: number;
  activeCue?: StageCueState;
}

export interface ArcLedgerEntry {
  chapterTitle: string;
  chapterLead: string;
  relationshipChange: string;
  selfActualization: string;
  usedTropes: string;
}

export const MAX_STAGE_CUE_CHARS = 50;
export const MAX_STORY_PULL_BLOCK_CHARS = 160;
export const MAX_ARC_LEDGER_ENTRY_CHARS = 150;
export const MAX_ARC_LEDGER_CHAPTERS = 10;

export function writeFlowProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
  proposal: FlowProposalRecord,
): string {
  const dir = paths.stagingDir(gameId, reviewId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'PROPOSAL.md');
  writeFileAtomic(
    file,
    serializeMarkdownDocument({
      title: '剧情流向节点方案',
      sections: [
        ['剧情情绪比较', proposal.emotionalComparison.trim()],
        ['剧情逻辑比较', proposal.logicalComparison.trim()],
        ['节点序列', formatFlowNodesSection(proposal.nodes)],
      ],
    }),
  );
  return file;
}

export function parseFlowProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
): FlowProposalRecord {
  const file = path.join(paths.stagingDir(gameId, reviewId), 'PROPOSAL.md');
  if (!fs.existsSync(file)) {
    throw new Error('未找到剧情流向提案文件 PROPOSAL.md，请先在当前目录写入 PROPOSAL.md');
  }
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  const emotionalComparison = sectionOf(doc, ['剧情情绪比较', '剧情情绪']).trim();
  const logicalComparison = sectionOf(doc, ['剧情逻辑比较', '剧情逻辑']).trim();
  const nodes = parseFlowNodesSection(sectionOf(doc, ['节点序列', '过渡节点']));

  if (!emotionalComparison) {
    throw new Error('PROPOSAL.md 必须包含非空的「## 剧情情绪比较」章节');
  }
  if (!logicalComparison) {
    throw new Error('PROPOSAL.md 必须包含非空的「## 剧情逻辑比较」章节');
  }
  if (nodes.length === 0) {
    throw new Error(
      'PROPOSAL.md 的「## 节点序列」必须包含至少一个节点（格式如：### [node-1] maxTurns: 3 | owners: 主体名称）',
    );
  }

  const seenIds = new Set<string>();
  const normalizedNodes: FlowNodeRecord[] = nodes.map((node, idx) => {
    const id = node.id.trim() || `node-${idx + 1}`;
    if (seenIds.has(id)) {
      throw new Error(`PROPOSAL.md 包含重复的节点编号：${id}`);
    }
    seenIds.add(id);
    if (node.ownerNames.length === 0) {
      throw new Error(
        `节点 ${id} 必须显式指定至少一个关联主体（owners: 具体人物/组织/造物/自然主体名称）`,
      );
    }
    if (!node.summary.trim()) {
      throw new Error(`节点 ${id} 的描述内容不能为空`);
    }
    return {
      id,
      maxTurns: node.maxTurns,
      ownerNames: node.ownerNames,
      summary: node.summary.trim(),
    };
  });

  return {
    emotionalComparison,
    logicalComparison,
    nodes: normalizedNodes,
  };
}

export function ensureChapterFlowSummary(paths: WorkspacePaths, gameId: string, chapterId: string): string {
  const dir = paths.chapterFlowDir(gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  const summaryPath = path.join(dir, 'FLOW_SUMMARY.md');
  if (!fs.existsSync(summaryPath)) {
    writeFileAtomic(summaryPath, '# 本章心愿流向观察总结\n');
  }
  return summaryPath;
}

export function readChapterFlowSummary(paths: WorkspacePaths, gameId: string, chapterId: string): string {
  const summaryPath = path.join(paths.chapterFlowDir(gameId, chapterId), 'FLOW_SUMMARY.md');
  if (!fs.existsSync(summaryPath)) return '';
  return fs.readFileSync(summaryPath, 'utf-8');
}

export function writeChapterFlowSummary(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  content: string,
): void {
  const dir = paths.chapterFlowDir(gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, 'FLOW_SUMMARY.md'), content);
}

export function readChapterFlow(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ChapterFlowState | null {
  const flowPath = path.join(paths.chapterFlowDir(gameId, chapterId), 'FLOW.md');
  if (!fs.existsSync(flowPath)) return null;
  try {
    const doc = parseMarkdownDocument(fs.readFileSync(flowPath, 'utf-8'));
    const fm = doc.frontmatter;
    const wishId = typeof fm.wishId === 'string' && fm.wishId.trim() ? fm.wishId.trim() : 'wish-1';
    const status: 'active' | 'completed' = fm.status === 'completed' ? 'completed' : 'active';
    const createdAt =
      typeof fm.createdAt === 'string' && fm.createdAt.trim()
        ? fm.createdAt.trim()
        : new Date(0).toISOString();
    const wishStartSeq = typeof fm.wishStartSeq === 'number' ? fm.wishStartSeq : 0;
    const lastDesignSeq = typeof fm.lastDesignSeq === 'number' ? fm.lastDesignSeq : wishStartSeq;
    const lastAdvanceSeq = typeof fm.lastAdvanceSeq === 'number' ? fm.lastAdvanceSeq : undefined;
    const currentNodeIndex =
      typeof fm.currentNodeIndex === 'number' && fm.currentNodeIndex >= 0 ? fm.currentNodeIndex : 0;
    const turnCounter =
      typeof fm.turnCounter === 'number' && fm.turnCounter >= 0 ? fm.turnCounter : 0;
    const designVersion =
      typeof fm.designVersion === 'number' && fm.designVersion >= 1 ? fm.designVersion : 1;

    const wish = sectionOf(doc, ['玩家心愿', '章节走向目标']).trim();
    const emotionalComparison = sectionOf(doc, ['剧情情绪比较', '剧情情绪']).trim();
    const logicalComparison = sectionOf(doc, ['剧情逻辑比较', '剧情逻辑']).trim();
    const nodes = parseFlowNodesSection(sectionOf(doc, ['节点序列', '过渡节点']));
    if (!wish || nodes.length === 0) return null;

    return {
      wishId,
      wish,
      status,
      createdAt,
      wishStartSeq,
      lastDesignSeq,
      ...(lastAdvanceSeq !== undefined ? { lastAdvanceSeq } : {}),
      currentNodeIndex: Math.min(currentNodeIndex, Math.max(0, nodes.length - 1)),
      turnCounter,
      designVersion,
      emotionalComparison,
      logicalComparison,
      nodes,
    };
  } catch {
    return null;
  }
}

export function writeChapterFlow(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  state: ChapterFlowState,
): ChapterFlowState {
  const dir = paths.chapterFlowDir(gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  ensureChapterFlowSummary(paths, gameId, chapterId);
  const flowPath = path.join(dir, 'FLOW.md');
  writeFileAtomic(
    flowPath,
    serializeMarkdownDocument({
      frontmatter: {
        wishId: state.wishId,
        status: state.status,
        createdAt: state.createdAt,
        wishStartSeq: state.wishStartSeq,
        lastDesignSeq: state.lastDesignSeq,
        lastAdvanceSeq: state.lastAdvanceSeq ?? null,
        currentNodeIndex: state.currentNodeIndex,
        turnCounter: state.turnCounter,
        designVersion: state.designVersion,
      },
      title: '本章剧情流向节点',
      sections: [
        ['玩家心愿', state.wish.trim()],
        ['剧情情绪比较', state.emotionalComparison.trim()],
        ['剧情逻辑比较', state.logicalComparison.trim()],
        ['节点序列', formatFlowNodesSection(state.nodes)],
      ],
    }),
  );
  return readChapterFlow(paths, gameId, chapterId)!;
}

export function promoteFlowProposal(
  paths: WorkspacePaths,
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
  const proposal = parseFlowProposal(paths, gameId, reviewId);
  const existing = readChapterFlow(paths, gameId, chapterId);
  const isRedesign = Boolean(options.wishId && existing && existing.wishId === options.wishId);

  const wishId = isRedesign
    ? existing!.wishId
    : assertSafeId(options.wishId ?? `wish-${crypto.randomUUID().slice(0, 8)}`, '心愿 ID');
  const createdAt = isRedesign ? existing!.createdAt : new Date().toISOString();
  const wishStartSeq = isRedesign ? existing!.wishStartSeq : (options.wishStartSeq ?? 0);
  const lastDesignSeq = options.lastDesignSeq ?? options.wishStartSeq ?? wishStartSeq;
  const designVersion = isRedesign ? existing!.designVersion + 1 : 1;

  const saved = writeChapterFlow(paths, gameId, chapterId, {
    wishId,
    wish: options.wish.trim(),
    status: 'active',
    createdAt,
    wishStartSeq,
    lastDesignSeq,
    currentNodeIndex: 0,
    turnCounter: 0,
    designVersion,
    emotionalComparison: proposal.emotionalComparison,
    logicalComparison: proposal.logicalComparison,
    nodes: proposal.nodes,
  });

  fs.rmSync(paths.stagingDir(gameId, reviewId), { recursive: true, force: true });
  return saved;
}

export function advanceChapterFlowNode(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  operationSeq?: number,
): {
  status: 'advanced' | 'completed';
  completedNode: FlowNodeRecord;
  currentNode: FlowNodeRecord | null;
  flow: ChapterFlowState;
} {
  const current = readChapterFlow(paths, gameId, chapterId);
  if (!current || current.status !== 'active') {
    throw new Error('当前章节没有进行中的剧情流向节点');
  }
  const completedNode = current.nodes[current.currentNodeIndex]!;
  const nextIdx = current.currentNodeIndex + 1;

  if (nextIdx >= current.nodes.length) {
    const updated = writeChapterFlow(paths, gameId, chapterId, {
      ...current,
      status: 'completed',
      turnCounter: 0,
      ...(operationSeq !== undefined ? { lastAdvanceSeq: operationSeq } : {}),
    });
    return {
      status: 'completed',
      completedNode,
      currentNode: null,
      flow: updated,
    };
  }

  const updated = writeChapterFlow(paths, gameId, chapterId, {
    ...current,
    currentNodeIndex: nextIdx,
    turnCounter: 0,
    ...(operationSeq !== undefined ? { lastAdvanceSeq: operationSeq } : {}),
  });
  return {
    status: 'advanced',
    completedNode,
    currentNode: updated.nodes[nextIdx]!,
    flow: updated,
  };
}

export function incrementChapterFlowTurn(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  userSeq?: number,
): { timedOut: boolean; flow: ChapterFlowState | null } {
  const current = readChapterFlow(paths, gameId, chapterId);
  if (!current || current.status !== 'active') {
    return { timedOut: false, flow: current };
  }
  if (userSeq !== undefined && current.lastAdvanceSeq === userSeq) {
    return { timedOut: false, flow: current };
  }
  const activeNode = current.nodes[current.currentNodeIndex];
  if (!activeNode) {
    return { timedOut: false, flow: current };
  }
  const nextCounter = current.turnCounter + 1;
  const updated = writeChapterFlow(paths, gameId, chapterId, {
    ...current,
    turnCounter: nextCounter,
  });
  return {
    timedOut: nextCounter >= activeNode.maxTurns,
    flow: updated,
  };
}

export function decrementChapterFlowTurn(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ChapterFlowState | null {
  const current = readChapterFlow(paths, gameId, chapterId);
  if (!current || current.status !== 'active' || current.turnCounter <= 0) {
    return current;
  }
  return writeChapterFlow(paths, gameId, chapterId, {
    ...current,
    turnCounter: Math.max(0, current.turnCounter - 1),
  });
}

export function resetChapterFlowTimer(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ChapterFlowState | null {
  const current = readChapterFlow(paths, gameId, chapterId);
  if (!current || current.status !== 'active') {
    return current;
  }
  return writeChapterFlow(paths, gameId, chapterId, {
    ...current,
    turnCounter: 0,
  });
}

// ── Tier-1 Direction Channel Persistence (`chapters/<chapterId>/direction/` & `world/ARC_LEDGER.md`) ──

function truncateSingleLine(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;
  if (maxChars === 1) return '…';
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function sanitizeDirectionText(raw: string): string {
  return stripMetadataLeaks(raw, {
    categories: DEFAULT_LEAK_CATEGORIES,
    collapseBlankLines: false,
  })
    .replace(/\s+/g, ' ')
    .trim();
}

export function chapterDirectionDir(paths: WorkspacePaths, gameId: string, chapterId: string): string {
  return path.join(paths.chapterDir(gameId, chapterId), 'direction');
}

export function chapterDirectionFilePath(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): string {
  return path.join(chapterDirectionDir(paths, gameId, chapterId), 'CHAPTER_DIRECTION.md');
}

export function directionChannelStatePath(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): string {
  return path.join(chapterDirectionDir(paths, gameId, chapterId), 'CHANNEL_STATE.json');
}

export function arcLedgerFilePath(paths: WorkspacePaths, gameId: string): string {
  return path.join(paths.worldDir(gameId), 'ARC_LEDGER.md');
}

export function readChapterDirection(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): ChapterDirection | null {
  const filePath = chapterDirectionFilePath(paths, gameId, chapterId);
  if (!fs.existsSync(filePath)) return null;
  try {
    const doc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
    const fm = doc.frontmatter;
    const chapterLead = typeof fm.chapterLead === 'string' ? fm.chapterLead.trim() : '';
    const leadAction: DirectionLeadAction =
      fm.leadAction === 'set' || fm.leadAction === 'keep' || fm.leadAction === 'switch'
        ? fm.leadAction
        : 'set';
    const version = typeof fm.version === 'number' && fm.version >= 1 ? fm.version : 1;
    const updatedAt =
      typeof fm.updatedAt === 'string' && fm.updatedAt.trim()
        ? fm.updatedAt.trim()
        : new Date(0).toISOString();

    const relationshipArc = sectionOf(doc, ['关系深化', '关系走向']).trim();
    const curiosityHook = sectionOf(doc, ['好奇心钩子', '好奇心']).trim();
    const selfActualization = sectionOf(doc, ['自我实现舞台', '自我实现']).trim();
    const freshnessNote = sectionOf(doc, ['新鲜感校验', '新鲜感']).trim();
    const directionBrief = sectionOf(doc, ['走向简报', '方向简报']).trim();

    if (!chapterLead || !directionBrief) return null;

    return {
      chapterLead,
      leadAction,
      relationshipArc,
      curiosityHook,
      selfActualization,
      freshnessNote,
      directionBrief,
      version,
      updatedAt,
    };
  } catch {
    return null;
  }
}

export function writeChapterDirection(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  input: ChapterDirectionInput & { updatedAt?: string },
): ChapterDirection {
  const existing = readChapterDirection(paths, gameId, chapterId);
  const version = (existing?.version ?? 0) + 1;
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const leadAction: DirectionLeadAction =
    input.leadAction === 'set' || input.leadAction === 'keep' || input.leadAction === 'switch'
      ? input.leadAction
      : 'set';

  const normalized: ChapterDirection = {
    chapterLead: input.chapterLead.trim(),
    leadAction,
    relationshipArc: input.relationshipArc.trim(),
    curiosityHook: input.curiosityHook.trim(),
    selfActualization: input.selfActualization.trim(),
    freshnessNote: input.freshnessNote.trim(),
    directionBrief: input.directionBrief.trim(),
    version,
    updatedAt,
  };

  if (!normalized.chapterLead) {
    throw new Error('本章走向必须指定核心主角（chapterLead）');
  }
  if (!normalized.directionBrief) {
    throw new Error('本章走向必须包含非空的走向简报（directionBrief）');
  }

  const dir = chapterDirectionDir(paths, gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(
    chapterDirectionFilePath(paths, gameId, chapterId),
    serializeMarkdownDocument({
      frontmatter: {
        chapterLead: normalized.chapterLead,
        leadAction: normalized.leadAction,
        version: normalized.version,
        updatedAt: normalized.updatedAt,
      },
      title: '本章剧情走向',
      sections: [
        ['关系深化', normalized.relationshipArc],
        ['好奇心钩子', normalized.curiosityHook],
        ['自我实现舞台', normalized.selfActualization],
        ['新鲜感校验', normalized.freshnessNote],
        ['走向简报', normalized.directionBrief],
      ],
    }),
  );

  return readChapterDirection(paths, gameId, chapterId)!;
}

function normalizeChannelState(raw: unknown): DirectionChannelState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const sessionId =
    typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : undefined;
  const lastWakeSeq =
    typeof obj.lastWakeSeq === 'number' && Number.isFinite(obj.lastWakeSeq) && obj.lastWakeSeq >= 0
      ? Math.floor(obj.lastWakeSeq)
      : 0;
  const lastWakeTurn =
    typeof obj.lastWakeTurn === 'number' && Number.isFinite(obj.lastWakeTurn) && obj.lastWakeTurn >= 0
      ? Math.floor(obj.lastWakeTurn)
      : 0;
  const wakeCount =
    typeof obj.wakeCount === 'number' && Number.isFinite(obj.wakeCount) && obj.wakeCount >= 0
      ? Math.floor(obj.wakeCount)
      : 0;

  let activeCue: StageCueState | undefined;
  if (obj.activeCue && typeof obj.activeCue === 'object') {
    const rawCue = obj.activeCue as Record<string, unknown>;
    const cueText = typeof rawCue.cue === 'string' ? truncateSingleLine(rawCue.cue, MAX_STAGE_CUE_CHARS) : '';
    const remainingTurns =
      typeof rawCue.remainingTurns === 'number' && Number.isFinite(rawCue.remainingTurns)
        ? Math.floor(rawCue.remainingTurns)
        : 0;
    const setAt =
      typeof rawCue.setAt === 'string' && rawCue.setAt.trim()
        ? rawCue.setAt.trim()
        : new Date(0).toISOString();
    if (cueText && remainingTurns > 0) {
      activeCue = { cue: cueText, remainingTurns, setAt };
    }
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    lastWakeSeq,
    lastWakeTurn,
    wakeCount,
    ...(activeCue ? { activeCue } : {}),
  };
}

export function readDirectionChannelState(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): DirectionChannelState {
  const filePath = directionChannelStatePath(paths, gameId, chapterId);
  if (!fs.existsSync(filePath)) {
    return { lastWakeSeq: 0, lastWakeTurn: 0, wakeCount: 0 };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return normalizeChannelState(parsed);
  } catch {
    return { lastWakeSeq: 0, lastWakeTurn: 0, wakeCount: 0 };
  }
}

export function writeDirectionChannelState(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  state: DirectionChannelState,
): DirectionChannelState {
  const normalized = normalizeChannelState(state);
  const dir = chapterDirectionDir(paths, gameId, chapterId);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(
    directionChannelStatePath(paths, gameId, chapterId),
    `${JSON.stringify(normalized, null, 2)}\n`,
  );
  return normalized;
}

/**
 * Passively consume one turn of TTL from the chapter's stage cue (`CHANNEL_STATE.json`).
 * Returns the cue text to render for the current turn (or `null` when absent/expired),
 * decrements `remainingTurns`, and removes `activeCue` cleanly once it reaches 0.
 * Never mutates Story Agent's session.
 */
export function consumeStageCue(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
): { cue: string | null; remainingTurns: number; state: DirectionChannelState } {
  const current = readDirectionChannelState(paths, gameId, chapterId);
  if (!current.activeCue || current.activeCue.remainingTurns <= 0) {
    if (current.activeCue) {
      const cleaned = writeDirectionChannelState(paths, gameId, chapterId, {
        ...current,
        activeCue: undefined,
      });
      return { cue: null, remainingTurns: 0, state: cleaned };
    }
    return { cue: null, remainingTurns: 0, state: current };
  }

  const cue = current.activeCue.cue;
  const nextRemaining = Math.max(0, current.activeCue.remainingTurns - 1);
  const updated = writeDirectionChannelState(paths, gameId, chapterId, {
    ...current,
    activeCue:
      nextRemaining > 0
        ? { ...current.activeCue, remainingTurns: nextRemaining }
        : undefined,
  });

  return { cue, remainingTurns: nextRemaining, state: updated };
}

/**
 * Render a compact ≤160-char `@D0` pull block for Story Agent combining:
 * 1. Chapter Lead + concise relationship arc (from Tier-1 `ChapterDirection`)
 * 2. Active Flow blind-box node + owners (from Tier-2 `ChapterFlowState`)
 * 3. Optional passive Stage Cue (from `DirectionChannelState.activeCue`)
 */
export function buildStoryDirectionPullBlock(params: {
  direction?: ChapterDirection | null;
  flow?: ChapterFlowState | null;
  stageCue?: string | null;
  maxChars?: number;
}): string {
  const maxChars = Math.max(40, params.maxChars ?? MAX_STORY_PULL_BLOCK_CHARS);
  const activeNode =
    params.flow && params.flow.status === 'active'
      ? params.flow.nodes[params.flow.currentNodeIndex]
      : undefined;
  const cleanCue = params.stageCue ? sanitizeDirectionText(params.stageCue) : '';

  const hasDir = Boolean(params.direction?.chapterLead?.trim());
  const hasNode = Boolean(activeNode?.summary?.trim());
  const hasCue = Boolean(cleanCue);
  const lineCount = (hasDir ? 1 : 0) + (hasNode ? 1 : 0) + (hasCue ? 1 : 0);
  if (lineCount === 0) return '';

  const available = maxChars - (lineCount - 1); // reserve `\n` separators
  const dirWeight = hasDir ? 38 : 0;
  const nodeWeight = hasNode ? 82 : 0;
  const cueWeight = hasCue ? 38 : 0;
  const totalWeight = dirWeight + nodeWeight + cueWeight;

  const alloc = (weight: number): number =>
    weight === 0 ? 0 : Math.max(16, Math.floor((available * weight) / totalWeight));

  let dirBudget = alloc(dirWeight);
  let nodeBudget = alloc(nodeWeight);
  let cueBudget = alloc(cueWeight);

  // Redistribute rounding remainder to the highest-priority active line
  let remainder = available - (dirBudget + nodeBudget + cueBudget);
  if (remainder > 0) {
    if (hasNode) nodeBudget += remainder;
    else if (hasDir) dirBudget += remainder;
    else cueBudget += remainder;
    remainder = 0;
  }

  const lines: string[] = [];

  if (hasDir && params.direction) {
    const prefix = '[当前焦点] 主角：';
    const lead = sanitizeDirectionText(params.direction.chapterLead);
    const rel = sanitizeDirectionText(params.direction.relationshipArc);
    const leadMax = Math.min(10, Math.max(2, dirBudget - prefix.length));
    const trimmedLead = truncateSingleLine(lead, leadMax);
    const relSpace = dirBudget - prefix.length - trimmedLead.length - 2; // `（...）`
    const line =
      rel && relSpace >= 4
        ? `${prefix}${trimmedLead}（${truncateSingleLine(rel, relSpace)}）`
        : `${prefix}${trimmedLead}`;
    lines.push(truncateSingleLine(line, dirBudget));
  }

  if (hasNode && activeNode) {
    const prefix = '[阶段节点] ';
    const cleanOwners = activeNode.ownerNames
      .map((name) => sanitizeDirectionText(name))
      .filter(Boolean)
      .slice(0, 3)
      .join('、');
    const suffix = cleanOwners
      ? `（关联：${truncateSingleLine(cleanOwners, 14)}；达成调advance_flow_node）`
      : '（达成调advance_flow_node）';
    const cleanSummary = sanitizeDirectionText(activeNode.summary);
    const summarySpace = nodeBudget - prefix.length - suffix.length;
    if (summarySpace >= 8) {
      lines.push(`${prefix}${truncateSingleLine(cleanSummary, summarySpace)}${suffix}`);
    } else {
      const compactSuffix = '（调advance_flow_node）';
      const fallbackSpace = Math.max(6, nodeBudget - prefix.length - compactSuffix.length);
      lines.push(
        truncateSingleLine(
          `${prefix}${truncateSingleLine(cleanSummary, fallbackSpace)}${compactSuffix}`,
          nodeBudget,
        ),
      );
    }
  }

  if (hasCue) {
    const prefix = '[本轮微调] ';
    const cueSpace = Math.max(4, Math.min(MAX_STAGE_CUE_CHARS, cueBudget - prefix.length));
    lines.push(`${prefix}${truncateSingleLine(cleanCue, cueSpace)}`);
  }

  const joined = lines.join('\n');
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Convenience reader that pulls `CHAPTER_DIRECTION.md`, active `FLOW.md`, and optional
 * passive Stage Cue for a chapter and renders the ≤160-char `@D0` block.
 */
export function readStoryDirectionPullBlock(
  paths: WorkspacePaths,
  gameId: string,
  chapterId: string,
  options: { consumeCue?: boolean; maxChars?: number } = {},
): string {
  const direction = readChapterDirection(paths, gameId, chapterId);
  const flow = readChapterFlow(paths, gameId, chapterId);
  const stageCue = options.consumeCue
    ? consumeStageCue(paths, gameId, chapterId).cue
    : (readDirectionChannelState(paths, gameId, chapterId).activeCue?.cue ?? null);
  return buildStoryDirectionPullBlock({
    direction,
    flow,
    stageCue,
    maxChars: options.maxChars,
  });
}

export function readArcLedger(paths: WorkspacePaths, gameId: string): string[] {
  const filePath = arcLedgerFilePath(paths, gameId);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
  const entries: string[] = [];
  for (const line of raw.split('\n')) {
    const m = /^-\s+(.+)$/.exec(line.trim());
    if (m && m[1]?.trim()) {
      entries.push(m[1].trim());
    }
  }
  return entries.slice(-MAX_ARC_LEDGER_CHAPTERS);
}

export function formatArcLedgerEntry(entry: string | ArcLedgerEntry): string {
  const raw =
    typeof entry === 'string'
      ? entry
      : [
          entry.chapterTitle.trim(),
          entry.chapterLead.trim() ? `主角：${entry.chapterLead.trim()}` : '',
          entry.relationshipChange.trim() ? `关系：${entry.relationshipChange.trim()}` : '',
          entry.selfActualization.trim() ? `自我实现：${entry.selfActualization.trim()}` : '',
          entry.usedTropes.trim() ? `桥段：${entry.usedTropes.trim()}` : '',
        ]
          .filter(Boolean)
          .join('｜');
  const sanitized = sanitizeDirectionText(raw);
  return truncateSingleLine(sanitized, MAX_ARC_LEDGER_ENTRY_CHARS);
}

export function appendArcLedger(
  paths: WorkspacePaths,
  gameId: string,
  entry: string | ArcLedgerEntry,
): string[] {
  const formatted = formatArcLedgerEntry(entry);
  if (!formatted) {
    return readArcLedger(paths, gameId);
  }
  const existing = readArcLedger(paths, gameId);
  const next = [...existing, formatted].slice(-MAX_ARC_LEDGER_CHAPTERS);
  const body = next.map((item) => `- ${item}`).join('\n');
  writeFileAtomic(
    arcLedgerFilePath(paths, gameId),
    `# 历章走向手账\n\n${body}\n`,
  );
  return next;
}
