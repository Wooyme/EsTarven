import type { DecisionEngine } from './engine.ts';
import type {
  ChoiceVerdict,
  DecisionContext,
  DecisionThreshold,
  NoulVerdict,
  ScoreVerdict,
} from './types.ts';

export const DEFAULT_STORY_DECISION_IDS = [
  'lead_shift',
  'arc_stale_or_pivoted',
  'flow_node_reached',
  'flow_derailed',
  'padding_check',
  'style_check',
] as const;

export type DefaultStoryDecisionId = (typeof DEFAULT_STORY_DECISION_IDS)[number];

export const LEAD_SHIFT_STAY_KEY = 'stay_current';
export const LEAD_SHIFT_NONE_KEY = 'none';

export interface LeadShiftEvent {
  targetCharacterId: string;
  targetCharacterName: string;
  previousLeadId?: string;
  previousLeadName?: string;
  verdict: ChoiceVerdict;
  ctx: DecisionContext;
}

export interface ArcPivotEvent {
  verdict: NoulVerdict;
  ctx: DecisionContext;
}

export interface FlowNodeReachedEvent {
  nodeIndex: number;
  goal: string;
  verdict: NoulVerdict;
  ctx: DecisionContext;
}

export interface FlowDerailedEvent {
  nodeIndex: number;
  goal: string;
  turnCounter: number;
  verdict: NoulVerdict;
  ctx: DecisionContext;
}

export interface PaddingDetectedEvent {
  score: number;
  /** True when padding score crosses severe threshold (default `>= 2.7`). */
  severe: boolean;
  verdict: ScoreVerdict;
  ctx: DecisionContext;
}

export interface StyleViolationEvent {
  verdict: NoulVerdict;
  ctx: DecisionContext;
}

export interface DefaultStoryDecisionCallbacks {
  onLeadShift?: (event: LeadShiftEvent) => Promise<void> | void;
  onArcPivot?: (event: ArcPivotEvent) => Promise<void> | void;
  onFlowNodeReached?: (event: FlowNodeReachedEvent) => Promise<void> | void;
  onFlowDerailed?: (event: FlowDerailedEvent) => Promise<void> | void;
  onPaddingDetected?: (event: PaddingDetectedEvent) => Promise<void> | void;
  onStyleViolation?: (event: StyleViolationEvent) => Promise<void> | void;
}

export interface DefaultStoryDecisionOptions {
  /** Override thresholds per rule ID. */
  thresholds?: Partial<Record<DefaultStoryDecisionId, DecisionThreshold>>;
  /** Override cooldown turns per rule ID. */
  cooldowns?: Partial<Record<DefaultStoryDecisionId, number>>;
  /** Minimum turns spent on active flow node before checking `flow_derailed`. Defaults to `2`. */
  flowDerailedMinTurns?: number;
  /** Score at or above which `padding_check` marks `severe: true`. Defaults to `2.7`. */
  severePaddingScore?: number;
  /** Max dynamic candidate characters listed in `lead_shift`. Defaults to `20`. */
  maxLeadCandidates?: number;
}

function isCurrentLead(
  character: { id: string; name: string },
  ctx: DecisionContext,
): boolean {
  const dir = ctx.activeDirection;
  if (!dir) return false;
  if (dir.leadId && character.id === dir.leadId) return true;
  if (dir.leadName && character.name === dir.leadName) return true;
  return false;
}

/**
 * Register the 6 built-in Story Decision rules onto `engine` using compact System-1 criteria
 * (zero CoT, directly observable boundaries). Returns an unregister disposer for all 6 rules.
 */
export function registerDefaultStoryDecisions(
  engine: DecisionEngine,
  callbacks: DefaultStoryDecisionCallbacks,
  options: DefaultStoryDecisionOptions = {},
): () => void {
  const flowDerailedMinTurns = options.flowDerailedMinTurns ?? 2;
  const severePaddingScore = options.severePaddingScore ?? 2.7;
  const maxLeadCandidates = options.maxLeadCandidates ?? 20;

  const disposers: Array<() => void> = [];

  // 1. lead_shift (onPlayerInput, choice: stay vs dynamic character list vs none)
  disposers.push(
    engine.register({
      id: 'lead_shift',
      hook: 'onPlayerInput',
      mode: 'async',
      stateFields: ['playerInput', 'recentTurns', 'activeDirection', 'characters'],
      when: (ctx) => Boolean(ctx.playerInput?.trim()) && (ctx.characters?.length ?? 0) > 0,
      buildQuestion: (ctx) => {
        const candidates = (ctx.characters ?? [])
          .filter((c) => c.id && c.name && !isCurrentLead(c, ctx))
          .slice(0, maxLeadCandidates);
        if (candidates.length === 0) return null;

        const leadName = ctx.activeDirection?.leadName;
        const criteria: Record<string, string> = {
          [LEAD_SHIFT_STAY_KEY]: leadName
            ? `继续围绕「${leadName}」互动，或未转向他人`
            : '未将焦点集中到任何特定角色',
        };
        for (const candidate of candidates) {
          criteria[candidate.id] = `玩家主动搭话、追问、试探或转向「${candidate.name}」`;
        }
        criteria[LEAD_SHIFT_NONE_KEY] = '转向环境独处，或明确回避在场角色';

        return {
          type: 'choice',
          instructions: '判断玩家本轮是否将关注焦点转向其他角色',
          criteria,
        };
      },
      threshold: options.thresholds?.lead_shift ?? { minProb: 0.75, minConfidence: 0.70 },
      cooldownTurns: options.cooldowns?.lead_shift ?? 3,
      onVerdict: async (verdict, ctx) => {
        if (verdict.choice === LEAD_SHIFT_STAY_KEY || verdict.choice === LEAD_SHIFT_NONE_KEY) {
          return false;
        }
        const target = (ctx.characters ?? []).find((c) => c.id === verdict.choice);
        if (!target) return false;
        await callbacks.onLeadShift?.({
          targetCharacterId: target.id,
          targetCharacterName: target.name,
          previousLeadId: ctx.activeDirection?.leadId,
          previousLeadName: ctx.activeDirection?.leadName,
          verdict,
          ctx,
        });
        return true;
      },
    }),
  );

  // 2. arc_stale_or_pivoted (onPlayerInput, noul)
  disposers.push(
    engine.register({
      id: 'arc_stale_or_pivoted',
      hook: 'onPlayerInput',
      mode: 'async',
      stateFields: ['playerInput', 'recentTurns', 'activeDirection'],
      when: (ctx) =>
        Boolean(ctx.playerInput?.trim())
        && Boolean(
          ctx.activeDirection?.directionBrief
          || ctx.activeDirection?.relationshipArc
          || ctx.activeDirection?.leadName,
        ),
      buildQuestion: () => ({
        type: 'noul',
        instructions: '判断玩家是否偏离当前章节走向或流露乏味抵触',
        criteria: {
          true: '明确转向新目标、拒绝当前线索或表现敷衍不耐',
          false: '仍在顺着或配合当前章节走向互动探索',
        },
      }),
      threshold: options.thresholds?.arc_stale_or_pivoted ?? { minProb: 0.78, minConfidence: 0.70 },
      cooldownTurns: options.cooldowns?.arc_stale_or_pivoted ?? 3,
      onVerdict: async (verdict, ctx) => {
        await callbacks.onArcPivot?.({ verdict, ctx });
      },
    }),
  );

  // 3. flow_node_reached (onAgentOutput, noul)
  disposers.push(
    engine.register({
      id: 'flow_node_reached',
      hook: 'onAgentOutput',
      mode: 'async',
      stateFields: ['agentOutput', 'recentTurns', 'activeFlow'],
      when: (ctx) => Boolean(ctx.agentOutput?.trim()) && Boolean(ctx.activeFlow?.goal?.trim()),
      buildQuestion: () => ({
        type: 'noul',
        instructions: '判断本轮故事回复是否已自然达成当前节点目标',
        criteria: {
          true: '正文已交付该节点的核心事件、信息或情绪落点',
          false: '仍在铺垫过渡中，尚未达成节点目标',
        },
      }),
      threshold: options.thresholds?.flow_node_reached ?? { minProb: 0.75, minConfidence: 0.70 },
      cooldownTurns: options.cooldowns?.flow_node_reached ?? 0,
      onVerdict: async (verdict, ctx) => {
        if (!ctx.activeFlow) return false;
        await callbacks.onFlowNodeReached?.({
          nodeIndex: ctx.activeFlow.index,
          goal: ctx.activeFlow.goal,
          verdict,
          ctx,
        });
        return true;
      },
    }),
  );

  // 4. flow_derailed (onAgentOutput, noul)
  disposers.push(
    engine.register({
      id: 'flow_derailed',
      hook: 'onAgentOutput',
      mode: 'async',
      stateFields: ['agentOutput', 'recentTurns', 'activeFlow'],
      when: (ctx) =>
        Boolean(ctx.agentOutput?.trim())
        && Boolean(ctx.activeFlow?.goal?.trim())
        && (ctx.activeFlow?.turnCounter ?? 0) >= flowDerailedMinTurns,
      buildQuestion: () => ({
        type: 'noul',
        instructions: '判断当前剧情是否已明显偏离激活节点轨道',
        criteria: {
          true: '局势与行动已脱离节点目标，难以自然回轨',
          false: '仍在围绕节点铺垫或小幅绕行，未脱轨',
        },
      }),
      threshold: options.thresholds?.flow_derailed ?? { minProb: 0.78, minConfidence: 0.70 },
      cooldownTurns: options.cooldowns?.flow_derailed ?? 2,
      onVerdict: async (verdict, ctx) => {
        if (!ctx.activeFlow) return false;
        await callbacks.onFlowDerailed?.({
          nodeIndex: ctx.activeFlow.index,
          goal: ctx.activeFlow.goal,
          turnCounter: ctx.activeFlow.turnCounter ?? 0,
          verdict,
          ctx,
        });
        return true;
      },
    }),
  );

  // 5. padding_check (onAgentOutput, score 0..3 rubric for "水文章")
  disposers.push(
    engine.register({
      id: 'padding_check',
      hook: 'onAgentOutput',
      mode: 'async',
      stateFields: ['agentOutput', 'recentTurns'],
      when: (ctx) => Boolean(ctx.agentOutput?.trim()),
      buildQuestion: () => ({
        type: 'score',
        instructions: '评估本轮正文是否存在水字数或无效拖沓',
        criteria: [
          '信息、关系或冲突明显推进，节奏紧凑',
          '正常推进，含少量必要氛围铺垫',
          '推进微弱，有复述玩家动作、空洞抒情或琐碎收尾',
          '明显水字数：原地打转、清点道具或无实质进展',
        ],
      }),
      threshold: options.thresholds?.padding_check ?? { minScore: 2.0, minConfidence: 0.65 },
      cooldownTurns: options.cooldowns?.padding_check ?? 0,
      onVerdict: async (verdict, ctx) => {
        await callbacks.onPaddingDetected?.({
          score: verdict.score,
          severe: verdict.score >= severePaddingScore,
          verdict,
          ctx,
        });
      },
    }),
  );

  // 6. style_check (onAgentOutput, noul, when writingPrefs exist)
  disposers.push(
    engine.register({
      id: 'style_check',
      hook: 'onAgentOutput',
      mode: 'async',
      stateFields: ['agentOutput', 'writingPrefs'],
      when: (ctx) => Boolean(ctx.agentOutput?.trim()) && Boolean(ctx.writingPrefs?.trim()),
      buildQuestion: () => ({
        type: 'noul',
        instructions: '判断本轮正文是否明显违背玩家的文笔偏好',
        criteria: {
          true: '文风、句式或表达明显触犯 writingPrefs 要求或忌讳',
          false: '整体符合玩家文笔偏好，或仅有轻微偏差',
        },
      }),
      threshold: options.thresholds?.style_check ?? { minProb: 0.80, minConfidence: 0.70 },
      cooldownTurns: options.cooldowns?.style_check ?? 0,
      onVerdict: async (verdict, ctx) => {
        await callbacks.onStyleViolation?.({ verdict, ctx });
      },
    }),
  );

  return () => {
    for (const dispose of disposers) {
      dispose();
    }
  };
}
