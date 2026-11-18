import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

    const wish = sectionOf(doc, ['玩家心愿']).trim();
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
