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
import { DesignerAgent } from './base.ts';

export interface FlowGenerationInput {
  reviewId?: string;
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  wish: string;
  wishId?: string;
  wishStartSeq?: number;
  lastDesignSeq?: number;
  recentTurns: readonly TranscriptTurnInput[];
  observerSummary?: string;
  signal?: AbortSignal;
  beforePromote?: () => void;
}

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

/**
 * Flow Designer SubAgent (`tarven-flow`).
 *
 * The ONLY module in the system permitted to plan a future sequence of narrative milestones.
 * Compares the current plot dialogue excerpt with the player's wish along two axes:
 * 1. 剧情情绪 (Emotional Arc)
 * 2. 剧情逻辑 (Causal / Situational Logic)
 * and outputs a sequence of concise, style-free, subject-grounded nodes (`FlowNodeRecord[]`)
 * with dynamic per-node `maxTurns` budgets.
 */
export class FlowDesignerAgent extends DesignerAgent<FlowProposalRecord> {
  readonly role = 'flow' as const;
  readonly presetId = 'tarven-flow';

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createSceneContextTool(this.runtime)];
  }

  buildSystemPrompt(): string {
    return [
      '你是剧情流向设计师。你的职责是将当下正在发生的剧情片段与玩家提出的「心愿」在「剧情情绪」与「剧情逻辑」两个方向上进行对比，规划出一组自然渐进的阶段性情境节点（1～4 个节点），供故事叙述者逐个盲盒推进。',
      '',
      '【核心设计原则】',
      '1. 双维度对比铺垫：',
      '   - 剧情情绪比较：分析当前现场的情绪基调、人际冷暖或紧张度与玩家心愿目标状态之间的情绪落差，设计自然可信的情绪递进梯度，避免突兀转折。',
      '   - 剧情逻辑比较：分析当前所处空间、在场人物处境及已知事实与玩家心愿之间的因果距离，设计合乎常理的现场契机与行动链条。',
      '2. 显式绑定具体主体（硬性要求）：',
      '   - 每一个节点的演进都必须落实到具体的人、店铺/家户/组织群体、智慧造物或自然现象等具有主观能动性的对象上（在节点标题 `owners` 中填写具体主体的自然名称，如 `owners: 阿瑟, 林深`）。',
      '   - 若玩家心愿涉及引入新角色，先在前期节点铺垫与现有主体或现场环境相关的出场契机，并在对应节点的 `owners` 中注明该新角色的客观身份称呼（如「新到访的修钟学徒」）。',
      '   - 严禁使用「Root」「Owner」「群体意志」「神秘意志」等元术语，也严禁暴露内部文件名（如 `FLOW.md`、`PROPOSAL.md`）、内部机器编号（如 `char-...`、`subj-...`）、哈希值或数值置信度。',
      '3. 动态轮次上限（`maxTurns`）：',
      `   - 根据每个节点的情境复杂度动态指定玩家行动轮次上限 \`maxTurns\`（${MIN_FLOW_NODE_MAX_TURNS}～${MAX_FLOW_NODE_MAX_TURNS} 之间的整数，简单铺垫填 2～3，复杂互动填 3～5）。`,
      '4. 去文风与单阶段里程碑规范：',
      '   - 节点正文只用直白、简短的词条或短句写明「本阶段需要自然达成的现场情境状态与互动契机」，绝不编写具体台词、文学化环境渲染或替玩家做决定。',
      '   - 每个节点只描述当前这一步的目标，不在前置节点正文里提前剧透后续节点的内容。',
      '',
      '【输出格式要求】',
      '请在当前工作目录直接写入 `PROPOSAL.md`，严格遵循以下章节与节点头部格式（不要增设其他二级章节）：',
      '```markdown',
      '# 剧情流向节点方案',
      '',
      '## 剧情情绪比较',
      '',
      '- 当前情绪基调与目标心愿的情绪差距及过渡梯度说明',
      '',
      '## 剧情逻辑比较',
      '',
      '- 当前现场事实与目标心愿的因果衔接及参与对象说明',
      '',
      '## 节点序列',
      '',
      '### [node-1] maxTurns: 3 | owners: 在场人物或相关主体自然名称',
      '',
      '本阶段需自然呈现的现场契机与互动状态简述',
      '',
      '### [node-2] maxTurns: 3 | owners: 在场人物或相关主体自然名称',
      '',
      '下一阶段自然推进并兑现心愿的情境状态简述',
      '```',
      '不要修改当前目录以外的任何文件。',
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
      `玩家情节节奏偏好摘要：\n${plotSummary}`,
      `近期剧情对话记录：\n${formatDialogueExcerpt(input.recentTurns)}`,
      ...(input.observerSummary?.trim()
        ? [`此前节点推进观察分析（请结合该分析重新调整过渡节点）：\n${input.observerSummary.trim()}`]
        : []),
      `玩家提出的剧情心愿：\n${input.wish.trim()}`,
      '请将当前剧情与玩家心愿在「剧情情绪」和「剧情逻辑」两个方向上做比较，并在当前工作目录写入完整的 `PROPOSAL.md`（包含 `## 剧情情绪比较`、`## 剧情逻辑比较`、`## 节点序列`，每个节点以 `### [node-序号] maxTurns: 轮数 | owners: 自然名称` 开头，严禁暴露内部编号或文件名）。',
    ].join('\n\n');

    await this.runOneShotSubagent({
      parentSessionId: input.parentSessionId,
      namePrefix: 'flow',
      label: `心愿流向设计：${input.wish.slice(0, 16)}`,
      cwd,
      prompt,
      signal: input.signal,
    });

    input.beforePromote?.();
    if (input.wishId) {
      const current = ws.readChapterFlow(input.gameId, input.chapterId);
      if (current?.wishId !== input.wishId || current.status !== 'active') {
        throw new Error('心愿已变更，旧的流向方案已失效');
      }
    }
    return ws.promoteFlowProposal(input.gameId, input.chapterId, reviewId, {
      wish: input.wish,
      ...(input.wishId ? { wishId: input.wishId } : {}),
      ...(input.wishStartSeq !== undefined ? { wishStartSeq: input.wishStartSeq } : {}),
      ...(input.lastDesignSeq !== undefined ? { lastDesignSeq: input.lastDesignSeq } : {}),
    });
  }
}
