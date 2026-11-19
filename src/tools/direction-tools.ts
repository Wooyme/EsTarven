import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { DirectorWakeReason } from '../agents/designers/direction.ts';
import {
  MIN_FLOW_NODE_MAX_TURNS, MAX_FLOW_NODE_MAX_TURNS, type FlowNodeRecord,
  type GameWorkspace, type TranscriptTurnInput,
} from '../agents/workspace.ts';
import { readChapterDirection, MAX_STAGE_CUE_CHARS, type ChapterDirectionInput } from '../agents/workspace/flow.ts';
import { STRICT_NARRATIVE_LEAK_CATEGORIES, assertNoMetadataLeak } from '../validators/index.ts';

const MAX_DIALOGUE_SUMMARY_CHARS = 400;

type FlowPlan = {
  nodes: Omit<FlowNodeRecord, 'id'>[];
  emotionalComparison: string;
  logicalComparison: string;
  direction?: ChapterDirectionInput;
};

type FlowAction =
  | { kind: 'set_flow_nodes'; plan: FlowPlan }
  | { kind: 'keep_flow_nodes'; cue?: string; ttl: number };

export interface ActiveWakeContext {
  gameId: string;
  chapterId: string;
  reason: DirectorWakeReason;
  turns: readonly TranscriptTurnInput[];
  turn?: number;
  summarized: boolean;
  dialogueSummary?: string;
  answerSeq?: number;
  pacingObservation?: string;
  action?: FlowAction;
}

export function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return '…';
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function checkedText(value: string, label: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error(`${label}不能为空`);
  assertNoMetadataLeak(text, { categories: STRICT_NARRATIVE_LEAK_CATEGORIES, label });
  return text;
}

function latestAnswer(agent: Agent, turn: number) {
  return agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message' &&
    event.data.turn === turn && event.data.message.content.some(block => block.type === 'text' && block.text.trim()));
}

/** Keep one text note per wake in the model's history; DSH retains the original events. */
export function compactPreviousWake(agent: Agent, summary?: string, answerSeq?: number): void {
  const { session } = agent;
  const nodes = session.surface.nodes;
  const events = session.snapshotEvents();
  const wake = events.findLast(event => event.type === 'user/message' && event.surfaceOp === 'append' &&
    event.data.content.some(block => block.type === 'text' && block.text.startsWith('<wake_packet ')));
  if (!wake) return;
  // Native compaction can already have replaced the wake packet with a checkpoint.
  const packetIndex = nodes.indexOf(wake.seq);
  const start = packetIndex >= 0 ? packetIndex : nodes.findIndex(seq => seq > wake.seq &&
    session.eventAt(seq)?.type !== 'system/message');
  if (start < 0) return;
  const span = nodes.slice(start);
  const reply = answerSeq !== undefined && answerSeq > wake.seq
    ? session.eventAt(SessionSeq(answerSeq))
    : events.findLast(event => event.seq > wake.seq && event.type === 'assistant/message' &&
        event.data.message.content.some(block => block.type === 'text' && block.text.trim()));
  const answer = reply?.type === 'assistant/message'
    ? reply.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    : '';
  const text = [answer, summary && `对白摘要：${summary}`].filter(Boolean).join('\n');
  session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: text || '本轮无文字记录。' }],
  }), {
    surfaceOp: { op: 'replace', startSeq: span[0]!, endSeq: span.at(-1)! },
    sourceEventSeqs: span,
  });
}

export function createDirectionTools(
  workspace: GameWorkspace,
  wakes: ReadonlyMap<string, ActiveWakeContext>,
): ToolDefinition[] {
  const active = (agent?: Agent): ActiveWakeContext => {
    const wake = agent && wakes.get(agent.id);
    if (wake) return wake;
    throw new Error('当前没有可操作的剧情走向任务');
  };
  const ready = (agent?: Agent): ActiveWakeContext => {
    const wake = active(agent);
    if (!wake.summarized) throw new Error('请先调用 summarize_recent_turns');
    if (wake.action) throw new Error('本轮已经提交节点决策');
    return wake;
  };
  const requiredText = { type: 'string', required: true } as const;
  const output = {
    schema: { type: 'string' },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  } as const;

  const readChapterTurns = defineTool({
    name: 'read_chapter_turns',
    description: '按消息序号范围顺序阅读本章玩家行动与正文。省略范围从章首读取，按返回的 next 继续翻页。',
    parameters: {
      startSeq: { type: 'integer', description: '首条序号（含）' },
      endSeq: { type: 'integer', description: '末条序号（含）；读单条时与 startSeq 相同' },
      offset: { type: 'integer', description: '第一页从 0 开始，续页使用 next.offset' },
    },
    output,
    isConcurrencySafe: () => true,
    execute: async ({ startSeq = 0, endSeq = Number.MAX_SAFE_INTEGER, offset = 0 }, { agent }) => {
      if (startSeq < 0 || endSeq < startSeq || offset < 0) throw new Error('请提供有效的序号范围与页内偏移');
      const turns = active(agent).turns.filter(t => t.seq! >= startSeq && t.seq! <= endSeq);
      const items = [];
      let remaining = 8000;
      for (const turn of turns) {
        if (!remaining) return JSON.stringify({ items, next: { startSeq: turn.seq, endSeq, offset: 0 } });
        const text = turn.text.slice(offset, offset + remaining);
        items.push({ seq: turn.seq, role: turn.role, text });
        offset += text.length;
        if (offset < turn.text.length) return JSON.stringify({ items, next: { startSeq: turn.seq, endSeq, offset } });
        remaining -= text.length;
        offset = 0;
      }
      return JSON.stringify({ items, next: null });
    },
  });

  const summarizeRecentTurns = defineTool({
    name: 'summarize_recent_turns',
    description: '先在回复正文逐项回答本轮三问，然后提交本章滚动对白摘要。',
    parameters: {
      summary: { ...requiredText, description: '400 字以内的滚动摘要，涵盖行动主体、现场变化、玩家意图及节点相关事实' },
      pacingObservation: { type: 'string', description: '仅在节点超时时填写，结合已有观察归纳有实际依据的玩家节奏偏好' },
    },
    output,
    isConcurrencySafe: () => false,
    execute: async ({ summary, pacingObservation }, { agent }) => {
      const wake = active(agent);
      if (wake.summarized) throw new Error('本轮已经提交摘要');
      const reply = agent && wake.turn !== undefined && latestAnswer(agent, wake.turn);
      if (!reply) throw new Error('请先在回复正文回答本轮三个问题');
      const recap = checkedText(summary, '近期对白摘要');
      if (recap.length > MAX_DIALOGUE_SUMMARY_CHARS) throw new Error('请将近期对白摘要压缩至 400 字以内');
      const pacing = wake.reason === 'flow_timeout' && pacingObservation?.trim()
        ? clipText(checkedText(pacingObservation, '节奏观察'), MAX_DIALOGUE_SUMMARY_CHARS)
        : undefined;
      wake.answerSeq = reply.seq;
      wake.dialogueSummary = recap;
      wake.summarized = true;
      wake.pacingObservation = pacing;
      return '已保存摘要，请提交节点决策。';
    },
  });

  const setFlowNodes = defineTool({
    name: 'set_flow_nodes',
    description: '提交新节点。开章时同时提供章节走向，超时时替换尚未完成的节点。',
    parameters: {
      emotionalComparison: requiredText,
      logicalComparison: requiredText,
      nodes: {
        type: 'array',
        required: true,
        description: '1～4 个依次推进的节点',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { ...requiredText, description: '可观察的达成条件' },
            ownerNames: { type: 'array', items: { type: 'string' }, required: true, description: '具体关联主体的自然名称' },
            maxTurns: { type: 'integer', required: true, description: `轮次预算 ${MIN_FLOW_NODE_MAX_TURNS}～${MAX_FLOW_NODE_MAX_TURNS}` },
          },
        },
      },
      direction: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chapterLead: requiredText,
          leadAction: { type: 'string', enum: ['set', 'keep', 'switch'], required: true },
          relationshipArc: requiredText,
          curiosityHook: requiredText,
          selfActualization: requiredText,
          freshnessNote: requiredText,
          directionBrief: requiredText,
        },
      },
    },
    output,
    isConcurrencySafe: () => false,
    execute: async (args, { agent }) => {
      const wake = ready(agent);
      if (!args.direction && !readChapterDirection(workspace, wake.gameId, wake.chapterId)) {
        throw new Error('本章尚未定调，请同时提交章节走向');
      }
      if (args.nodes.length < 1 || args.nodes.length > 4) throw new Error('每批需要 1～4 个节点');
      const nodes = args.nodes.map((node) => {
        if (!Number.isInteger(node.maxTurns) || node.maxTurns < MIN_FLOW_NODE_MAX_TURNS ||
            node.maxTurns > MAX_FLOW_NODE_MAX_TURNS) throw new Error('节点轮次预算超出范围');
        const ownerNames = [...new Set(node.ownerNames.map((name) => checkedText(name, '关联主体')))];
        if (!ownerNames.length || ownerNames.some((name) => /[|、,，]/.test(name))) {
          throw new Error('请在数组中逐个列出主体名称');
        }
        return { maxTurns: node.maxTurns, ownerNames, summary: checkedText(node.summary, '节点达成条件') };
      });
      const direction: ChapterDirectionInput | undefined = args.direction && {
        chapterLead: checkedText(args.direction.chapterLead, '核心人物'),
        leadAction: args.direction.leadAction,
        relationshipArc: checkedText(args.direction.relationshipArc, '关系走向'),
        curiosityHook: checkedText(args.direction.curiosityHook, '好奇心钩子'),
        selfActualization: checkedText(args.direction.selfActualization, '自我实现舞台'),
        freshnessNote: checkedText(args.direction.freshnessNote, '新鲜感'),
        directionBrief: clipText(checkedText(args.direction.directionBrief, '走向简报'), 120),
      };
      wake.action = {
        kind: 'set_flow_nodes',
        plan: {
          nodes,
          emotionalComparison: checkedText(args.emotionalComparison, '剧情情绪比较'),
          logicalComparison: checkedText(args.logicalComparison, '剧情逻辑比较'),
          direction,
        },
      };
      return '已接受节点方案。';
    },
  });

  const keepFlowNodes = defineTool({
    name: 'keep_flow_nodes',
    description: '仅在节点超时且方向仍适用时保留队列，重置当前节点计数。',
    parameters: {
      stageCue: { type: 'string', description: '可选，50 字以内的短期提示' },
      ttlTurns: { type: 'integer', enum: [1, 2], description: '提示有效轮次，默认 2' },
    },
    output,
    isConcurrencySafe: () => false,
    execute: async ({ stageCue, ttlTurns }, { agent }) => {
      const wake = ready(agent);
      if (wake.reason !== 'flow_timeout') throw new Error('此唤醒原因需要提交新节点');
      const cue = stageCue?.trim() ? clipText(checkedText(stageCue, '短期提示'), MAX_STAGE_CUE_CHARS) : undefined;
      wake.action = { kind: 'keep_flow_nodes', cue, ttl: ttlTurns === 1 ? 1 : 2 };
      return '将保留现有节点并重置计数。';
    },
  });

  return [readChapterTurns, summarizeRecentTurns, setFlowNodes, keepFlowNodes];
}
