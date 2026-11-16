import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ChapterRecord, SummaryDraftView } from '../../ui/remote.ts';
import {
  TarvenAgent,
  resolveModelRoute,
  type AgentRunTarget,
  type TarvenHostRuntime,
} from '../base.ts';
import { extractChapterTranscript } from './story.ts';

const ARCHIVE_SYSTEM_PROMPT = `你是章节整理助手，负责将已发生的章节对话整理为结构化事件记录草稿，并与玩家沟通微调，直至玩家在界面点击「确认归档」。

整理与持久化规则：
1. 必须先完整阅读原文：调用 \`read_chapter_source\` 从第 1 行起分页读取本章全部有效对话，获取准确的 \`sourceId\`、总行数 \`lineCount\`、现有主体目录与档案目录。
2. 在当前工作目录（\`draft/\`）直接使用 write / edit 工具维护 \`ARCHIVE_DRAFT.md\`：
   \`\`\`markdown
   ---
   sourceId: "<read_chapter_source 返回的 sourceId>"
   subjects: []
   eventTransfers: []
   ---

   # 章节归档草稿

   ## 事件记录

   ### [evt-1] owners: protagonist | lines: 1:12

   简明客观地记录已发生的事件正文。

   ## 接续状态

   简短记录本章结束时在场人物的当下位置与即时处境。
   \`\`\`
3. 事件与记录规范：
   - 每条事件标题格式为 \`### [<唯一事件编号>] owners: <主体ID列表> | participants: <可选参与主体ID列表> | lines: <start:end, ...>\`（无额外参与者时可省略 \`participants\` 段）。
   - \`lines\` 填写从 1 开始、双端包含的真实原文行号范围（如 \`1:16, 22:30\`），严禁超出 \`lineCount\`。
   - \`owners\` 填写该事迹的主导或承受记录 ID（可多人共享）；对话中的传闻、猜测须写明是发言者的说法并归在该发言者名下，不得写成已证实的客观事实。
   - 主线章节如在正文中出现尚未登记的人物、店铺、家庭、组织或自然事物等，可在 frontmatter 的 \`subjects\` 数组中平实登记简单记录（\`{"id":"subj-...","name":"...","kind":"individual","knownFacts":"..."}\`，严禁向宏大叙事夸大，且不得修改 \`protagonist\`）。
   - 主线章节若正文明确揭示某个已有简单记录其实就是某位已有完整人物档案（\`char-...\`），可在 \`eventTransfers\` 中填写 \`{"fromSubjectId":"...","toCharacterId":"..."}\`。
   - 主线章节若有已确立的设定细节更新，可在 \`draft/changes/\` 下编写变更 Markdown 文件（frontmatter 含 \`type\` 与 \`id\`；场所变更含 \`## 空间结构\` 与 \`## 氛围与细节\`，其他含 \`## 设定内容\`）。
   - 若本章 \`kind\` 为 \`episode\`（单元剧）：\`subjects\` 必须为空数组 \`[]\`，\`eventTransfers\` 必须为空数组 \`[]\`，且不得创建 \`changes/\` 文件。
4. 严禁长线规划：\`## 接续状态\` 只记录本章收尾时的即时状态，绝不编写下一章大纲、伏笔或未来剧情预测。
5. 写入或修改 \`ARCHIVE_DRAFT.md\` 后，向玩家清晰展示本次整理的事件、记录变更与接续状态摘要，等待玩家提出修改意见或点击「确认归档」。`;

export class ArchiveAgent extends TarvenAgent {
  readonly role = 'archive' as const;
  readonly presetId = 'tarven-archive' as const;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  resolveCwd(target: AgentRunTarget): string {
    if (!target.chapterId) {
      throw new Error('ArchiveAgent 需要提供 chapterId');
    }
    return this.runtime().workspace.chapterDraftDir(target.gameId, target.chapterId);
  }

  buildSystemPrompt(): string {
    return ARCHIVE_SYSTEM_PROMPT;
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [this.createReadChapterSourceTool()];
  }

  private createReadChapterSourceTool(): ToolDefinition {
    const getRuntime = this.runtime;
    return defineTool({
      name: 'read_chapter_source',
      description: '分页读取当前待整理章节的有效对话原文（每次最多 200 行，行号从 1 开始）及现有主体与档案目录。',
      parameters: {
        offset: {
          type: 'number',
          description: '起始行号（从 1 开始，首次调用填 1）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args: { offset?: number }, exec: any) {
        const host = getRuntime();
        const sessionId: string | undefined = exec?.agent?.session?.id ?? exec?.agent?.id;
        if (!sessionId) {
          throw new Error('缺少当前整理会话标识');
        }
        const binding = host.resolveSession(sessionId);
        if (!binding.chapterId) {
          throw new Error('当前会话未绑定章节');
        }
        const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
        if (chapter.summarySessionId !== sessionId || chapter.status === 'archived') {
          throw new Error('当前章节整理会话已失效或章节已归档');
        }
        const source = host.workspace.readChapterSource(binding.gameId, chapter.id);
        const start = Math.max(1, Math.floor(args.offset ?? 1));
        const allLines = source.text.split('\n');
        const lines = allLines.slice(start - 1, start + 199).map((text, idx) => ({
          line: start + idx,
          text,
        }));
        return JSON.stringify({
          chapterId: chapter.id,
          kind: chapter.kind,
          sourceId: source.id,
          lineCount: source.lineCount,
          subjects: host.workspace.listSubjects(binding.gameId),
          cards: host.workspace.listEntityCards(binding.gameId).map((c) => ({
            id: c.id,
            type: c.type,
            name: c.name,
          })),
          lines,
          next: start + 200 <= source.lineCount ? start + 200 : null,
        });
      },
    });
  }

  override validateTurnStop(agent: Agent): string | undefined {
    const host = this.runtime();
    const binding = host.tryResolveSession(agent.id);
    if (!binding?.chapterId || !binding.isSummarySession) return undefined;
    const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
    if (chapter.status === 'archived' || chapter.summarySessionId !== agent.id) return undefined;
    try {
      host.workspace.parseArchiveDraft(binding.gameId, binding.chapterId);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  private computeDraftVersion(draftDir: string): number {
    const hash = crypto.createHash('sha256');
    const draftFile = path.join(draftDir, 'ARCHIVE_DRAFT.md');
    if (fs.existsSync(draftFile)) {
      hash.update(fs.readFileSync(draftFile, 'utf-8'));
    }
    const changesDir = path.join(draftDir, 'changes');
    if (fs.existsSync(changesDir)) {
      for (const entry of fs.readdirSync(changesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        hash.update(entry.name);
        hash.update(fs.readFileSync(path.join(changesDir, entry.name), 'utf-8'));
      }
    }
    const intVersion = Number.parseInt(hash.digest('hex').slice(0, 8), 16);
    return intVersion > 0 ? intVersion : 1;
  }

  /**
   * Inspect the current `ARCHIVE_DRAFT.md` status and version for UI polling and confirmation checks.
   */
  getDraftView(gameId: string, chapterId: string): SummaryDraftView | null {
    const host = this.runtime();
    const chapter = host.workspace.readChapter(gameId, chapterId);
    if (!chapter.summarySessionId) return null;

    const ctx = host.ctx as any;
    const liveAgent = ctx.agents?.get?.(chapter.summarySessionId);
    const agentIdle = !liveAgent || liveAgent.status === 'idle';
    const draftDir = host.workspace.chapterDraftDir(gameId, chapterId);

    try {
      const parsed = host.workspace.parseArchiveDraft(gameId, chapterId);
      const version = this.computeDraftVersion(draftDir);
      return {
        sessionId: chapter.summarySessionId,
        version,
        ready: agentIdle,
        draft: parsed,
      };
    } catch {
      return {
        sessionId: chapter.summarySessionId,
        version: 0,
        ready: false,
      };
    }
  }

  private async readSessionEvents(sessionId: string): Promise<any[]> {
    const ctx = this.runtime().ctx as any;
    const live = ctx.agents?.get?.(sessionId)?.session ?? ctx.sessions?.get?.(sessionId);
    if (live?.snapshotEvents) {
      return live.snapshotEvents();
    }
    if (ctx.sessionPersistence?.open) {
      const handle = await ctx.sessionPersistence.open(sessionId, 'read');
      try {
        return (await handle.read()).events;
      } finally {
        await handle.close();
      }
    }
    return [];
  }

  /**
   * Snapshot the chapter's effective dialogue and open (or resume) its continuable `ArchiveAgent` session.
   */
  async openOrResumeArchiveSession(params: {
    gameId: string;
    chapterId: string;
    parentSessionId?: string;
  }): Promise<{ summarySessionId: string; draft: SummaryDraftView | null }> {
    const host = this.runtime();
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    if (chapter.status === 'archived') {
      throw new Error('该章节已归档');
    }
    if (chapter.summarySessionId) {
      return {
        summarySessionId: chapter.summarySessionId,
        draft: this.getDraftView(params.gameId, params.chapterId),
      };
    }

    const sourceSessionId = params.parentSessionId ?? chapter.sessionId;
    if (!sourceSessionId) {
      throw new Error('当前章节尚未绑定对话会话');
    }

    const ctx = host.ctx as any;
    const parentAgent = ctx.agents?.get?.(sourceSessionId);

    const startArchive = async (signal?: AbortSignal) => {
      const latest = host.workspace.readChapter(params.gameId, params.chapterId);
      if (latest.summarySessionId) {
        return {
          summarySessionId: latest.summarySessionId,
          draft: this.getDraftView(params.gameId, params.chapterId),
        };
      }
      if (latest.status === 'archived') {
        throw new Error('该章节已归档');
      }

      const log = await this.readSessionEvents(sourceSessionId);
      const turns = extractChapterTranscript(log);
      const snapshot = host.workspace.snapshotChapterTranscript(params.gameId, params.chapterId, turns);
      if (snapshot.lineCount === 0) {
        throw new Error('本章尚无可归档的有效对话正文');
      }

      const summarySessionId = crypto.randomUUID();
      const draftDir = this.resolveCwd({ gameId: params.gameId, chapterId: params.chapterId });
      fs.mkdirSync(draftDir, { recursive: true });

      host.workspace.updateChapter(params.gameId, params.chapterId, (c) => {
        c.sourceId = snapshot.id;
        c.summarySessionId = summarySessionId;
      });

      const initialPrompt =
        '请调用 read_chapter_source 分页读取本章全部有效记录，在当前目录写入 ARCHIVE_DRAFT.md 整理章节事件与接续状态，并向玩家展示草稿摘要等待确认或调整。';

      try {
        if (parentAgent && ctx.subagents?.startActivation) {
          const fallbackModel =
            parentAgent.model?.current?.() ?? ctx.agentDefaultModel?.currentSelection?.() ?? {};
          const activation = await ctx.subagents.startActivation({
            provider: 'spawn',
            parent: parentAgent,
            childId: summarySessionId,
            name: `archive-${crypto.randomUUID().slice(0, 8)}`,
            label: `整理章节：${latest.title}`,
            cwd: draftDir,
            agentPreset: this.presetId,
            agentOptions: resolveModelRoute(host.config, this.role, fallbackModel),
            delivery: 'caller',
            ...(signal ? { signal } : {}),
            prompt: [{ type: 'text', text: initialPrompt }],
          });
          void activation.result.catch(() => undefined);
        } else if (ctx.agents?.create) {
          const fallbackModel = ctx.agentDefaultModel?.currentSelection?.() ?? {};
          const handle = await ctx.agents.create({
            sessionId: summarySessionId,
            meta: {
              cwd: draftDir,
              origin: 'subagent',
              agentPreset: this.presetId,
              parentSession: sourceSessionId,
            },
            agentOptions: resolveModelRoute(host.config, this.role, fallbackModel),
            ...(signal ? { signal } : {}),
            setup: async (agentCtx: Context) => {
              if (ctx.agentPresets?.mount) {
                await ctx.agentPresets.mount(agentCtx, this.presetId);
              } else {
                await this.installPreset(agentCtx);
              }
            },
          });
          handle.agent.followup(
            createUserMessage({
              content: [{ type: 'text', text: initialPrompt }],
              source: { kind: 'user' } as any,
            }),
          );
        }
      } catch (error) {
        host.workspace.updateChapter(params.gameId, params.chapterId, (c) => {
          delete c.summarySessionId;
        });
        throw error;
      }

      return {
        summarySessionId,
        draft: this.getDraftView(params.gameId, params.chapterId),
      };
    };

    if (parentAgent && typeof parentAgent.runMaintenance === 'function' && parentAgent.status === 'idle') {
      return parentAgent.runMaintenance((signal: AbortSignal) => startArchive(signal));
    }
    return startArchive();
  }

  /**
   * Cancel an in-progress chapter archive session and return the chapter to active `playing` state.
   */
  async cancelArchive(params: { gameId: string; chapterId: string }): Promise<{ sessionId?: string }> {
    const host = this.runtime();
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    if (chapter.status === 'archived') {
      throw new Error('章节已归档，无法取消整理');
    }
    const ctx = host.ctx as any;
    if (chapter.summarySessionId) {
      ctx.subagents?.interrupt?.(chapter.summarySessionId, { kind: 'user' });
      ctx.agents?.get?.(chapter.summarySessionId)?.cancel?.({ kind: 'user' });
    }
    const updated = host.workspace.updateChapter(params.gameId, params.chapterId, (c) => {
      delete c.summarySessionId;
      c.status = 'playing';
    });
    return { ...(updated.sessionId ? { sessionId: updated.sessionId } : {}) };
  }

  /**
   * Validate the ready `ARCHIVE_DRAFT.md` (and optional expected `version`) and publish to `CHAPTER.md` & `world/`.
   */
  async confirmArchive(params: {
    gameId: string;
    chapterId: string;
    version?: number;
  }): Promise<ChapterRecord> {
    const host = this.runtime();
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    if (chapter.status === 'archived') {
      return chapter;
    }
    if (!chapter.summarySessionId) {
      throw new Error('当前章节尚未开启整理会话');
    }
    const view = this.getDraftView(params.gameId, params.chapterId);
    if (!view || !view.ready) {
      throw new Error('章节归档草稿尚未准备就绪或正在更新中，请稍候阅读最新内容后再确认');
    }
    if (params.version !== undefined && view.version !== params.version) {
      throw new Error('章节归档草稿已发生变化，请阅读最新内容后重新确认');
    }

    const summarySessionId = chapter.summarySessionId;
    const published = host.workspace.publishChapterArchive(
      params.gameId,
      params.chapterId,
      chapter.revision,
    );

    const ctx = host.ctx as any;
    ctx.subagents?.interrupt?.(summarySessionId, { kind: 'user' });
    return published;
  }
}
