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

        const updatedFlow = await self.flowDesigner().generateFlow({
          gameId,
          chapterId,
          parentSessionId: runCtx?.parentSessionId ?? (exec?.agent?.session as any)?.header?.parentSession,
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
      '你是章节剧情流向观察员。当玩家的行动轮次达到当前剧情节点的计时上限、但该节点尚未达成时，你会被唤醒。',
      '',
      '## 你的核心职责',
      '1. 阅读从「心愿产生」开始到「当下」的对话记录，对比玩家的原始心愿与当前未能达成的剧情节点，深入分析原因：',
      '   - **情形 A（剧情偏离 / 节点不合口味）**：玩家是否对当前节点的铺垫方式或互动切入点不感兴趣，主动选择了其他行动方向，导致现场剧情已经偏离了当前节点？',
      '   - **情形 B（节奏缓慢 / 沉浸当下）**：玩家是否对心愿方向依然感兴趣，只是喜欢细腻慢节奏的现场交谈与细节探索，因此推进速度较慢？',
      '   - 同时提炼玩家在实际互动中自然流露出的隐性情节节奏与互动偏好（例如偏好主动探索还是人物主动搭话、偏好日常铺垫还是直接切入冲突等）。',
      '2. 将观察总结落入文件系统（维护当前工作目录下的 `FLOW_SUMMARY.md`）：',
      '   - 使用 `read`、`write`、`edit`、`apply_patch` 或 `bash` 工具直接更新当前工作目录中的 `FLOW_SUMMARY.md`（若已有先前记录，请保留本章有效观察并合并更新）。',
      '   - `FLOW_SUMMARY.md` 严禁包含任何内部文件名（如 `FLOW.md`、`FLOW_SUMMARY.md`、`PROFILE.md`）、内部机器编号（如 `node-1`、`wish-...`、`char-...`）、哈希签名、数值化置信度（如 0.8 或 80%）或后台观察器术语。请一律使用人物与事物的自然名称。',
      '3. 在完成 `FLOW_SUMMARY.md` 的写入后，从以下**两种决策**中择一执行：',
      '   - **决策 ① 保持当前节点并重置计时器**：若玩家仍然朝该方向推进或沉浸于自然过渡中、无需更改节点，更新完 `FLOW_SUMMARY.md` 后直接结束本轮即可（系统会自动保持当前节点并重置轮次计时器）。',
      '   - **决策 ② 重新调用设计器生成新节点序列**：若剧情已偏离原节点、或原节点切入方式不合玩家兴趣，在保存好 `FLOW_SUMMARY.md` 后调用一次 `redesign_flow` 工具，由流向设计器根据最新剧情与你的观察总结重新规划节点并替换旧节点。',
    ].join('\n\n');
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
