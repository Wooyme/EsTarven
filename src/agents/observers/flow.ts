import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  TarvenAgent,
  getOptionalService,
  type AgentRunTarget,
  type TarvenHostRuntime,
} from '../base.ts';
import type { FlowDesignerAgent } from '../designers/flow.ts';
import {
  parseMarkdownDocument,
  type ChapterFlowState,
  type TranscriptTurnInput,
} from '../workspace.ts';
import { readChapterDirection } from '../workspace/flow.ts';
import {
  DEFAULT_LEAK_CATEGORIES,
  firstMetadataLeakMessage,
  stripMetadataLeaks,
} from '../../validators/metadata-leak.ts';

export function resolveFlowObserverContext(
  host: TarvenHostRuntime,
  agent: Agent | undefined,
): { gameId: string; chapterId: string; cwd: string } {
  if (!agent) {
    throw new Error('FlowObserver 工具必须在有效的观察子会话中调用');
  }
  const workingDirService = getOptionalService(host.ctx, 'workingDirectory');
  const cwd: string | undefined =
    workingDirService?.get?.(agent.session) ?? (agent.session as any).header?.cwd;

  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const rel = path.relative(host.workspace.gamesRoot(), resolvedCwd);
    const parts = rel.split(path.sep).filter(Boolean);
    if (
      parts.length >= 4 &&
      parts[0] !== '..' &&
      parts[1] === 'chapters' &&
      parts[3] === 'flow' &&
      host.workspace.hasGame(parts[0]!)
    ) {
      return { gameId: parts[0]!, chapterId: parts[2]!, cwd: resolvedCwd };
    }
  }

  const parentSessionId: string | undefined = (agent.session as any).header?.parentSession;
  if (parentSessionId) {
    const bound = host.tryResolveSession(parentSessionId);
    if (bound?.chapterId) {
      return {
        gameId: bound.gameId,
        chapterId: bound.chapterId,
        cwd: host.workspace.chapterFlowDir(bound.gameId, bound.chapterId),
      };
    }
  }

  throw new Error('无法确定当前剧情流向观察任务所属的篇章与章节');
}

export function extractCleanFlowSummaryBody(raw: string): string {
  const doc = parseMarkdownDocument(raw);
  const parts: string[] = [];
  if (doc.preamble) parts.push(doc.preamble);
  for (const [heading, content] of doc.sections.entries()) {
    if (content.trim()) {
      parts.push(`### ${heading}\n${content.trim()}`);
    }
  }
  return stripMetadataLeaks(parts.join('\n\n'), {
    categories: DEFAULT_LEAK_CATEGORIES,
  }).trim();
}

export function validateFlowObserverDirectory(cwd: string): string | undefined {
  const filePath = path.join(cwd, 'FLOW_SUMMARY.md');
  if (!fs.existsSync(filePath)) {
    return '缺少章节流向总结文件 FLOW_SUMMARY.md，请先在当前目录写入 FLOW_SUMMARY.md';
  }
  const content = fs.readFileSync(filePath, 'utf-8');
  const doc = parseMarkdownDocument(content);
  const bodyText = [doc.preamble, ...doc.sections.values()].join('\n').trim();
  if (!bodyText) {
    return 'FLOW_SUMMARY.md 不能为空，请写入对玩家当前心愿推进情况的分析总结';
  }
  const leakError = firstMetadataLeakMessage(content, {
    label: 'FLOW_SUMMARY.md',
    categories: DEFAULT_LEAK_CATEGORIES,
  });
  if (leakError) {
    return leakError;
  }
  return undefined;
}

function formatDialogueTranscript(turns: readonly TranscriptTurnInput[]): string {
  if (turns.length === 0) {
    return '（自心愿产生以来尚无新完成的对话轮次）';
  }
  return turns
    .map((t, idx) => `第 ${idx + 1} 条 ${t.role === 'user' ? '【玩家】' : '【叙述】'}\n${t.text.trim()}`)
    .join('\n\n');
}

export interface FlowTimeoutObservationInput {
  gameId: string;
  chapterId: string;
  parentSessionId?: string;
  turnsSinceWish: readonly TranscriptTurnInput[];
  latestSeq?: number;
  signal?: AbortSignal;
}

export interface FlowTimeoutObservationResult {
  decision: 'keep_current_node' | 'redesign_flow';
  flow: ChapterFlowState | null;
  summaryMd: string;
}

interface ActiveRunContext {
  turnsSinceWish: readonly TranscriptTurnInput[];
  latestSeq: number;
  parentSessionId?: string;
  redesigned: boolean;
}

/**
 * Flow Observer SubAgent (`tarven-flow-observer`).
 *
 * Awakened when the player turn counter (`turnCounter`) reaches the current node's `maxTurns`
 * without `StoryAgent` advancing the node.
 *
 * Operates inside the chapter-isolated directory `games/<gameId>/chapters/<chapterId>/flow/`,
 * analyzes the dialogue from wish creation (`wishStartSeq`) to the present, writes its findings
 * to `FLOW_SUMMARY.md`, and decides between:
 * 1. Keeping the current node and resetting the timer (`keep_current_node`), or
 * 2. Calling `redesign_flow` to invoke `FlowDesignerAgent` and replace the node sequence (`redesign_flow`).
 */
export class FlowObserverAgent extends TarvenAgent {
  readonly role = 'flowObserver' as const;
  readonly presetId = 'tarven-flow-observer' as const;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;
  override readonly defaultTimeoutMs: number = 600_000;

  private readonly chapterQueues = new Map<string, Promise<void>>();
  private readonly activeRuns = new Map<string, ActiveRunContext>();

  constructor(
    runtime: () => TarvenHostRuntime,
    private readonly flowDesigner: () => FlowDesignerAgent,
  ) {
    super(runtime);
  }

  resolveTimeoutMs(): number {
    try {
      return this.runtime().config?.observerTimeoutMs ?? this.defaultTimeoutMs;
    } catch {
      return this.defaultTimeoutMs;
    }
  }

  override resolveCwd(target: AgentRunTarget): string {
    if (!target.chapterId) {
      throw new Error('FlowObserverAgent 需要提供 chapterId');
    }
    const ws = this.runtime().workspace;
    ws.ensureChapterFlowSummary(target.gameId, target.chapterId);
    return ws.chapterFlowDir(target.gameId, target.chapterId);
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    const self = this;
    const redesignFlowTool = defineTool({
      name: 'redesign_flow',
      description:
        '当分析认为玩家对当前节点不感兴趣导致剧情已偏离，或现场情境已变化需要重新规划通往玩家心愿的过渡节点时调用。调用本工具前必须先将本次分析总结写入当前工作目录的 FLOW_SUMMARY.md。调用后将触发 Flow Designer 生成新节点序列并替换旧节点交给 Story Agent，同时重置轮次计时器。',
      isConcurrencySafe: () => false,
      parameters: {
        guidance: {
          type: 'string',
          description: '结合本次观察分析提供给 Flow Designer 的重设计调整要点（必填，自然语言描述，严禁包含内部编号或文件名）',
          required: true,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args: { guidance: string }, exec: any) {
        const host = self.runtime();
        const { gameId, chapterId, cwd } = resolveFlowObserverContext(host, exec?.agent);
        const dirProblem = validateFlowObserverDirectory(cwd);
        if (dirProblem) {
          throw new Error(`调用 redesign_flow 前请先完成 FLOW_SUMMARY.md 的写入与校验：${dirProblem}`);
        }

        const ws = host.workspace;
        const currentFlow = ws.readChapterFlow(gameId, chapterId);
        if (!currentFlow) {
          throw new Error('当前章节不存在进行中的剧情流向记录');
        }

        const runKey = `${gameId}:${chapterId}`;
        const runCtx = self.activeRuns.get(runKey);
        const summaryBody = extractCleanFlowSummaryBody(ws.readChapterFlowSummary(gameId, chapterId));
        const combinedSummary = [summaryBody, args.guidance?.trim() ?? '']
          .filter(Boolean)
          .join('\n\n');

        const chapterDirection = readChapterDirection(ws, gameId, chapterId) ?? undefined;

        const updatedFlow = await self.flowDesigner().generateFlow({
          gameId,
          chapterId,
          parentSessionId: runCtx?.parentSessionId ?? (exec?.agent?.session as any)?.header?.parentSession,
          ...(chapterDirection ? { chapterDirection } : {}),
          wish: currentFlow.wish,
          wishId: currentFlow.wishId,
          wishStartSeq: currentFlow.wishStartSeq,
          lastDesignSeq: runCtx?.latestSeq ?? currentFlow.lastDesignSeq,
          recentTurns: runCtx?.turnsSinceWish ?? [],
          observerSummary: combinedSummary,
          signal: exec?.signal,
        });

        if (runCtx) {
          runCtx.redesigned = true;
        }

        return JSON.stringify({
          ok: true,
          redesigned: true,
          designVersion: updatedFlow.designVersion,
          nodeCount: updatedFlow.nodes.length,
          firstNode: updatedFlow.nodes[0]
            ? {
                summary: updatedFlow.nodes[0].summary,
                owners: updatedFlow.nodes[0].ownerNames,
                maxTurns: updatedFlow.nodes[0].maxTurns,
              }
            : null,
        });
      },
    });

    return [redesignFlowTool];
  }

  override buildSystemPrompt(): string {
    return [
      '<role>',
      '你是章节剧情流向观察员。当当前阶段节点轮次超时，或外部分流门控判定剧情偏轨时，你被唤醒分析推进受阻原因并维护本章流向总结。',
      '</role>',
      '',
      '<rules>',
      '1. 区分两类情形：',
      '   - 剧情偏离：玩家对当前切入点无感或主动转向别处，原节点已不合现场。',
      '   - 慢节奏沉浸：玩家仍朝目标推进，只是偏爱细腻互动，需延展时间。',
      '2. 更新 `FLOW_SUMMARY.md`：使用文件工具在当前目录读写并合并更新，仅提炼可迁移的节奏与互动偏好（情绪/节奏/主动性），严禁内部文件名、机器编号、哈希、数值置信度或后台观察术语，一律用自然名称。',
      '</rules>',
      '',
      '<decisions>',
      '写完 `FLOW_SUMMARY.md` 后二选一：',
      '1. 保持当前节点：若仅节奏偏慢，直接结束本轮（自动重置轮次计时）。',
      '2. 重排节点：若已偏轨或切入方式不合口味，调用一次 `redesign_flow` 触发中层流向设计器替换节点序列。',
      '</decisions>',
    ].join('\n');
  }

  override validateTurnStop(agent: Agent): string | undefined {
    let cwd: string | undefined;
    try {
      const wd = getOptionalService(this.runtime().ctx, 'workingDirectory');
      cwd = wd ? wd.get(agent.session) : undefined;
    } catch {
      cwd = undefined;
    }
    cwd ??= (agent.session as any)?.header?.cwd;
    if (!cwd) return undefined;
    return validateFlowObserverDirectory(cwd);
  }

  private enqueueChapterTask<T>(gameId: string, chapterId: string, task: () => Promise<T>): Promise<T> {
    const key = `${gameId}:${chapterId}`;
    const prev = this.chapterQueues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chapterQueues.set(key, tail);
    void tail.finally(() => {
      if (this.chapterQueues.get(key) === tail) {
        this.chapterQueues.delete(key);
      }
    });
    return next;
  }

  async observeTimeout(input: FlowTimeoutObservationInput): Promise<FlowTimeoutObservationResult> {
    return this.enqueueChapterTask(input.gameId, input.chapterId, async () => {
      const host = this.runtime();
      const ws = host.workspace;
      const flowBefore = ws.readChapterFlow(input.gameId, input.chapterId);
      if (!flowBefore || flowBefore.status !== 'active') {
        return {
          decision: 'keep_current_node',
          flow: flowBefore,
          summaryMd: ws.readChapterFlowSummary(input.gameId, input.chapterId),
        };
      }

      const activeNode = flowBefore.nodes[flowBefore.currentNodeIndex];
      if (!activeNode) {
        return {
          decision: 'keep_current_node',
          flow: flowBefore,
          summaryMd: ws.readChapterFlowSummary(input.gameId, input.chapterId),
        };
      }

      const cwd = this.resolveCwd({ gameId: input.gameId, chapterId: input.chapterId });
      const existingSummary = ws.readChapterFlowSummary(input.gameId, input.chapterId).trim();
      const runKey = `${input.gameId}:${input.chapterId}`;
      const runCtx: ActiveRunContext = {
        turnsSinceWish: input.turnsSinceWish,
        latestSeq: input.latestSeq ?? flowBefore.lastDesignSeq,
        parentSessionId: input.parentSessionId,
        redesigned: false,
      };
      this.activeRuns.set(runKey, runCtx);

      const prompt = [
        '## 当前心愿与超时节点信息',
        `- 玩家心愿：${flowBefore.wish}`,
        `- 原定情绪过渡思路：${flowBefore.emotionalComparison}`,
        `- 原定逻辑过渡思路：${flowBefore.logicalComparison}`,
        `- 当前未达成节点目标：${activeNode.summary}`,
        `- 当前节点关联对象：${activeNode.ownerNames.join('、')}`,
        `- 玩家在本节点已行动轮次：${flowBefore.turnCounter}（节点轮次上限：${activeNode.maxTurns}）`,
        '## 从心愿产生开始到当下的对话记录',
        formatDialogueTranscript(input.turnsSinceWish),
        '## 当前目录现有 FLOW_SUMMARY.md 快照（请使用文件工具先读后改）',
        `\`\`\`markdown\n${existingSummary}\n\`\`\``,
        '请分析玩家是对该节点方向不感兴趣导致剧情偏离，还是感兴趣但推进较慢，并总结玩家展现出的隐性剧情节奏偏好。先将分析总结写入当前目录的 `FLOW_SUMMARY.md`（严禁包含内部文件名、机器编号、哈希或数值置信度），再决定是直接结束本轮（保持当前节点并重置计时器）还是调用 `redesign_flow` 工具重新规划节点序列。',
      ].join('\n\n');

      try {
        await this.runOneShotSubagent({
          parentSessionId: input.parentSessionId,
          namePrefix: 'flow-observer',
          label: '剧情流向观察',
          cwd,
          prompt,
          timeoutMs: this.resolveTimeoutMs(),
          signal: input.signal,
        });

        const decision = runCtx.redesigned ? 'redesign_flow' : 'keep_current_node';
        const finalFlow =
          decision === 'keep_current_node'
            ? ws.resetChapterFlowTimer(input.gameId, input.chapterId)
            : ws.readChapterFlow(input.gameId, input.chapterId);

        return {
          decision,
          flow: finalFlow,
          summaryMd: ws.readChapterFlowSummary(input.gameId, input.chapterId),
        };
      } finally {
        this.activeRuns.delete(runKey);
      }
    });
  }
}
