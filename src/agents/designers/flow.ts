import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { createSceneContextTool } from '../../tools/designer-tools.ts';
import {
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertNoMetadataLeak,
} from '../../validators/index.ts';
import {
  MAX_FLOW_NODE_MAX_TURNS,
  MIN_FLOW_NODE_MAX_TURNS,
  type ChapterFlowState,
  type FlowProposalRecord,
  type TranscriptTurnInput,
} from '../workspace.ts';
import type { ChapterDirection } from '../workspace/flow.ts';
import { DesignerAgent } from './base.ts';

export interface FlowGenerationInput {
  reviewId?: string;
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  /** Tier-1 chapter direction from DirectionDesigner (optional when manual `wish` is provided). */
  chapterDirection?: ChapterDirection;
  /** Optional manual player wish (at least one of `chapterDirection` or `wish` must be provided). */
  wish?: string;
  wishId?: string;
  wishStartSeq?: number;
  lastDesignSeq?: number;
  recentTurns: readonly TranscriptTurnInput[];
  observerSummary?: string;
  signal?: AbortSignal;
  beforePromote?: () => void;
}

export type FlowGenerateRequest = FlowGenerationInput;

export function assertValidFlowProposal(proposal: FlowProposalRecord): void {
  assertNoMetadataLeak(proposal.emotionalComparison, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'PROPOSAL.md「## 剧情情绪比较」',
  });
  assertNoMetadataLeak(proposal.logicalComparison, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'PROPOSAL.md「## 剧情逻辑比较」',
  });
  if (proposal.nodes.length === 0) {
    throw new Error('PROPOSAL.md 必须包含至少一个过渡节点');
  }
  for (const node of proposal.nodes) {
    if (
      !Number.isInteger(node.maxTurns) ||
      node.maxTurns < MIN_FLOW_NODE_MAX_TURNS ||
      node.maxTurns > MAX_FLOW_NODE_MAX_TURNS
    ) {
      throw new Error(
        `节点 ${node.id} 的 maxTurns (${node.maxTurns}) 必须为 ${MIN_FLOW_NODE_MAX_TURNS}..${MAX_FLOW_NODE_MAX_TURNS} 之间的整数`,
      );
    }
    if (node.ownerNames.length === 0) {
      throw new Error(`节点 ${node.id} 必须指定至少一个关联主体名称 (owners)`);
    }
    for (const ownerName of node.ownerNames) {
      assertNoMetadataLeak(ownerName, {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
        label: `节点 ${node.id} 关联主体`,
      });
    }
    assertNoMetadataLeak(node.summary, {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      label: `节点 ${node.id} 描述`,
    });
  }
}

function formatDialogueExcerpt(turns: readonly TranscriptTurnInput[]): string {
  if (turns.length === 0) {
    return '（当前章节尚无已完成的对话轮次，处于开篇阶段）';
  }
  return turns
    .map((t) => `${t.role === 'user' ? '【玩家】' : '【叙述】'}\n${t.text.trim()}`)
    .join('\n\n');
}

function formatChapterDirectionSection(direction: ChapterDirection): string {
  return [
    '上层章节走向方案（请据此拆解阶段节点）：',
    `- 本章核心主角：${direction.chapterLead}（动作：${direction.leadAction}）`,
    ...(direction.relationshipArc ? [`- 关系深化：${direction.relationshipArc}`] : []),
    ...(direction.curiosityHook ? [`- 好奇心钩子：${direction.curiosityHook}`] : []),
    ...(direction.selfActualization ? [`- 自我实现舞台：${direction.selfActualization}`] : []),
    `- 走向简报：${direction.directionBrief}`,
  ].join('\n');
}

function resolveFlowGoalSummary(input: FlowGenerationInput): string {
  const wish = input.wish?.trim() ?? '';
  const dir = input.chapterDirection;
  if (wish) return wish;
  if (dir?.directionBrief?.trim()) {
    const lead = dir.chapterLead?.trim();
    return lead ? `${lead}｜${dir.directionBrief.trim()}` : dir.directionBrief.trim();
  }
  throw new Error('生成剧情流向方案需要提供章节走向（chapterDirection）或玩家心愿（wish）');
}

/**
 * Tier-2 Middle Flow Designer SubAgent (`tarven-flow`).
 *
 * Translates Tier-1 `ChapterDirection` (`chapterLead` + `directionBrief`) and/or a manual player `wish`
 * against the current dialogue along two axes — 剧情情绪比较 & 剧情逻辑比较 — into 1–4 progressive,
 * style-free, subject-grounded blind-box nodes (`FlowNodeRecord[]`) with dynamic `maxTurns` budgets.
 */
export class FlowDesignerAgent extends DesignerAgent<FlowProposalRecord> {
  readonly role = 'flow' as const;
  readonly presetId = 'tarven-flow';

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createSceneContextTool(this.runtime)];
  }

  buildSystemPrompt(): string {
    return [
      '<role>',
      '你是中层剧情流向设计师。将上层章节走向（主角与走向简报）或玩家心愿，与近期对话在「剧情情绪」和「剧情逻辑」两轴对比，拆解为 1～4 个渐进盲盒节点供正文推进。',
      '</role>',
      '',
      '<rules>',
      '1. 双轴对比：情绪轴写清氛围落差与递进梯度；逻辑轴写清现场事实到目标的因果契机与行动链，忌突兀跳变。',
      '2. 主体锚定：每节 `owners` 必写具体在场人物（优先锚定本章主角）、组织、造物或自然对象的自然名称；若需新人物先铺出场契机。禁元术语、内部文件名、机器编号、哈希或置信度。',
      `3. 轮次预算：设整数 \`maxTurns\`（${MIN_FLOW_NODE_MAX_TURNS}～${MAX_FLOW_NODE_MAX_TURNS}，铺垫 2～3，复杂互动 3～5）。`,
      '4. 去文风盲盒：仅用直白短句写明本阶段需达成的现场契机，禁台词、文学渲染、替玩家决定或剧透后续节点。',
      '</rules>',
      '',
      '<output>',
      '仅在当前目录写入 `PROPOSAL.md`，严格保持三节结构：',
      '```markdown',
      '# 剧情流向节点方案',
      '',
      '## 剧情情绪比较',
      '- 当前情绪与目标差距及递进梯度',
      '',
      '## 剧情逻辑比较',
      '- 现场事实与目标的因果衔接及参与对象',
      '',
      '## 节点序列',
      '',
      '### [node-1] maxTurns: 3 | owners: 具体人物自然名称',
      '本阶段需达成的现场契机与互动状态',
      '```',
      '</output>',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): FlowProposalRecord {
    const proposal = this.runtime().workspace.parseFlowProposal(gameId, reviewId);
    assertValidFlowProposal(proposal);
    return proposal;
  }

  toPublicProposal(record: FlowProposalRecord): FlowProposalRecord {
    return record;
  }

  async generateFlow(input: FlowGenerationInput): Promise<ChapterFlowState> {
    const effectiveGoal = resolveFlowGoalSummary(input);
    const host = this.runtime();
    const ws = host.workspace;
    const reviewId = input.reviewId ?? `rev-flow-${crypto.randomUUID().slice(0, 8)}`;
    const cwd = this.resolveCwd({ gameId: input.gameId, reviewId });

    const chapter = ws.readChapter(input.gameId, input.chapterId);
    const player = ws.readPlayerCharacter(input.gameId);
    const scenePos = ws.getScenePosition(input.gameId, input.chapterId);
    const subjects = ws
      .listSubjects(input.gameId)
      .slice(0, 30)
      .map((s) => ({ name: s.name, kind: s.kind, knownFacts: s.knownFacts }));
    const plotSummary = ws.readObserverDocs(input.gameId, 'plot').summaryMd.trim();

    const episodeConstraint =
      chapter.kind === 'episode'
        ? '【单元剧边界约束】本章为单元剧，仅限已选定登场人物在当前固定场所内互动，严禁规划新增人物或切换至其他新场所。'
        : '';

    const prompt = [
      `当前章节：${chapter.title}（类型：${chapter.kind === 'episode' ? '单元剧' : '主线章节'}）`,
      ...(episodeConstraint ? [episodeConstraint] : []),
      ...(player?.name ? [`玩家角色：${player.name}（${player.description}）`] : []),
      `当前所在场所：${scenePos.currentScene ? `${scenePos.currentScene.name}（${scenePos.currentScene.spaceType}）` : '尚未进入已建档场所'}`,
      `已确认世界背景节选：\n${ws.readWorldMd(input.gameId).trim()}`,
      `当前已知人物与相关对象（自然名称）：\n${JSON.stringify(subjects)}`,
      ...(plotSummary ? [`玩家情节节奏偏好摘要：\n${plotSummary}`] : []),
      `近期剧情对话记录：\n${formatDialogueExcerpt(input.recentTurns)}`,
      ...(input.observerSummary?.trim()
        ? [`此前节点推进观察分析（请结合该分析重新调整过渡节点）：\n${input.observerSummary.trim()}`]
        : []),
      ...(input.chapterDirection ? [formatChapterDirectionSection(input.chapterDirection)] : []),
      ...(input.wish?.trim() ? [`玩家提出的剧情心愿：\n${input.wish.trim()}`] : []),
      '请将当前剧情与上述目标在「剧情情绪」和「剧情逻辑」两个方向上做比较，并在当前工作目录写入完整的 `PROPOSAL.md`（包含 `## 剧情情绪比较`、`## 剧情逻辑比较`、`## 节点序列`，每个节点以 `### [node-序号] maxTurns: 轮数 | owners: 自然名称` 开头，严禁暴露内部编号或文件名）。',
    ].join('\n\n');

    await this.runOneShotSubagent({
      parentSessionId: input.parentSessionId,
      namePrefix: 'flow',
      label: `流向节点设计：${effectiveGoal.slice(0, 16)}`,
      cwd,
      prompt,
      signal: input.signal,
    });

    input.beforePromote?.();
    if (input.wishId) {
      const current = ws.readChapterFlow(input.gameId, input.chapterId);
      if (current?.wishId !== input.wishId || current.status !== 'active') {
        throw new Error('目标已变更，旧的流向方案已失效');
      }
    }
    return ws.promoteFlowProposal(input.gameId, input.chapterId, reviewId, {
      wish: effectiveGoal,
      ...(input.wishId ? { wishId: input.wishId } : {}),
      ...(input.wishStartSeq !== undefined ? { wishStartSeq: input.wishStartSeq } : {}),
      ...(input.lastDesignSeq !== undefined ? { lastDesignSeq: input.lastDesignSeq } : {}),
    });
  }
}
