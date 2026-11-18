import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { TARVEN_OPENING_REQUEST_ID, type ChapterRecord, type WishAssistantView } from '../../ui/remote.ts';
import { assertNoMetadataLeak, STRICT_NARRATIVE_LEAK_CATEGORIES } from '../../validators/index.ts';
import { TarvenAgent, resolveModelRoute, type AgentRunTarget, type TarvenHostRuntime } from '../base.ts';
import { writeFileAtomic } from '../workspace/markdown.ts';
import { readStoryPreset, renderStoryPreset } from './presets.ts';
import { effectiveDialogueEvents, extractChapterTranscript, extractTextContent } from './story.ts';

interface AssistantState extends WishAssistantView {
  proposalAction?: number;
  wishAnchor?: { wishId: string; action: number };
}

// A completed reply counts once even if the player steered more than once during its turn.
export function completedActionSeqs(events: readonly any[]): number[] {
  const effective = new Set(effectiveDialogueEvents(events));
  const actions: number[] = [];
  let hasInput = false;
  let hasReply = false;
  for (const e of events) {
    if (e.type === 'turn/start') {
      hasInput = false;
      hasReply = false;
    } else if (effective.has(e) && e.type === 'user/message') {
      hasInput ||= e.data.source?.rpcId !== TARVEN_OPENING_REQUEST_ID && Boolean(extractTextContent(e.data.content).trim());
    } else if (effective.has(e) && e.type === 'assistant/message') {
      hasReply ||= Boolean(extractTextContent(e.data.message?.content).trim());
    } else if (e.type === 'turn/end' && e.data.reason?.kind === 'completed' && hasInput && hasReply) {
      actions.push(e.seq);
      hasInput = false;
    }
  }
  return actions;
}

const requestIdeas = '按我的阅读口味，帮我想一到三个愿望。故事往后慢慢发展，我会期待读到些什么？';
const output = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
};

export class WishAssistant extends TarvenAgent {
  readonly role = 'wishAssistant' as const;
  readonly presetId = 'tarven-wish-assistant';
  readonly sandboxMode = 'workspace-write' as const;
  readonly useBuiltinWorkspaceTools = true;
  private readonly opening = new Map<string, Promise<string>>();
  private readonly requests = new Map<string, { automatic: boolean; opened: boolean; published: boolean }>();

  constructor(runtime: () => TarvenHostRuntime, private readonly eventsFor: (id: string) => Promise<any[]>) {
    super(runtime);
  }

  resolveCwd(target: AgentRunTarget) {
    return path.join(this.runtime().workspace.chapterDir(target.gameId, target.chapterId!), 'wish-assistant');
  }

  buildSystemPrompt() {
    const preset = readStoryPreset(this.runtime().config);
    return [
      renderStoryPreset(preset, 'wish'),
      '',
      '推测玩家对剧情变化的愿望，可以是让当下剧情推进到更高潮或是转折，也可以是引入新人物新事件，或是任何让玩家觉得惊喜又期待的变化。',
      '省去解释性内容“比如可以怎样发生”的半句话。定稿保留玩家在意的细节和原来的口气。',
      '从玩家明确表达过的喜好和本章气质里找灵感，一次给一到三个各有吸引力的方向。愿望可以为故事引入全新的可能；眼前某件道具或某个动作不必成为愿望的起因。单元剧的愿望仍围绕所选人物与固定场所展开。',
      '提议前想一想：这是不是玩家下一步能做的动作，或下一句正文就能交代完的小事？如果是，再想远一点：玩家究竟希望往后的故事多出什么可能？把那份期待写成愿望。涉及谁可以只说到「有人」或「我的角色」。具体是谁、以什么契机出现、怎样一步步走到那里，留给剧情流向设计师铺垫。',
      '先用 publish_wish_suggestions 保存本批愿望，再向玩家展示。讨论时让玩家挑选、合并或另提想法。玩家已经说清想要什么，就可以用 save_wish_draft 定稿。保留他们在意的细节和原来的口气；他们没指定的身份、时机或经过，定稿时也留白。提醒玩家可以确认或继续修改。',
      '新建议不改动已有定稿。由玩家亲自确认许愿。对话中只谈故事与期待，不展示内部文件、编号或分析过程。',
    ].join('\n');
  }

  private file(gameId: string, chapterId: string) {
    return path.join(this.runtime().workspace.chapterDir(gameId, chapterId), 'wish-assistant.json');
  }

  private read(gameId: string, chapterId: string): AssistantState {
    const file = this.file(gameId, chapterId);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { unread: false, suggestions: [] };
  }

  private save(gameId: string, chapterId: string, state: AssistantState) {
    writeFileAtomic(this.file(gameId, chapterId), JSON.stringify(state, null, 2));
  }

  view(gameId: string, chapterId: string): WishAssistantView {
    const { unread, suggestions, draft } = this.read(gameId, chapterId);
    return { unread, suggestions, ...(draft ? { draft } : {}) };
  }

  recordWish(gameId: string, chapterId: string, wishId: string, action: number, version?: string) {
    const state = this.read(gameId, chapterId);
    if (version && state.draft?.version === version) delete state.draft;
    state.wishAnchor = { wishId, action };
    state.unread = false;
    this.save(gameId, chapterId, state);
  }

  private active(sessionId: string, child: boolean) {
    const host = this.runtime();
    const b = host.resolveSession(sessionId);
    if (!b.chapterId) throw new Error('请先进入章节');
    const chapter = host.workspace.readChapter(b.gameId, b.chapterId);
    if (chapter.status !== 'playing' || chapter.summarySessionId ||
        (child ? chapter.wishAssistantSessionId : chapter.sessionId) !== sessionId) {
      throw new Error('当前会话无法使用本章愿望助手');
    }
    return { gameId: b.gameId, chapter };
  }

  private due(gameId: string, chapter: ChapterRecord, events: readonly any[], actionCount: number) {
    if (chapter.activeWish?.status === 'active') return false;
    const host = this.runtime();
    const flow = host.workspace.readChapterFlow(gameId, chapter.id);
    const state = this.read(gameId, chapter.id);
    let lastWish = 0;
    if (flow) {
      lastWish = state.wishAnchor?.wishId === flow.wishId
        ? state.wishAnchor.action
        : completedActionSeqs(events.filter(event => event.seq <= flow.wishStartSeq)).length;
    }
    const interval = host.config.wishAssistantIntervalActions ?? 5;
    return actionCount - Math.max(lastWish, state.proposalAction ?? 0) >= interval;
  }

  endTurn(sessionId: string) {
    this.requests.delete(sessionId);
  }

  async open(parentId: string, automatic: boolean): Promise<string> {
    const { gameId, chapter } = this.active(parentId, false);
    let pending = this.opening.get(parentId);
    if (!pending) {
      pending = this.dispatch(gameId, chapter, parentId, automatic);
      this.opening.set(parentId, pending);
    }
    try {
      const childId = await pending;
      if (!automatic && !childId) {
        // An ineligible automatic check may have briefly owned this slot.
        if (this.opening.get(parentId) === pending) this.opening.delete(parentId);
        return this.open(parentId, false);
      }
      if (!automatic) {
        const request = this.requests.get(childId);
        if (request) request.opened = true;
        const state = this.read(gameId, chapter.id);
        if (state.unread) this.save(gameId, chapter.id, { ...state, unread: false });
      }
      return childId;
    } finally {
      if (this.opening.get(parentId) === pending) this.opening.delete(parentId);
    }
  }

  private async dispatch(gameId: string, initial: ChapterRecord, parentId: string, automatic: boolean) {
    const host = this.runtime();
    const ctx = host.ctx;
    const existing = initial.wishAssistantSessionId;
    if (existing && !automatic) return existing;
    if (automatic && (initial.activeWish?.status === 'active' || (existing && this.requests.has(existing)))) return '';
    const events = await this.eventsFor(parentId);
    const latest = this.active(parentId, false).chapter;
    if (automatic && !this.due(gameId, latest, events, completedActionSeqs(events).length)) return '';
    if (existing && ctx.agents.get(existing as SessionId)?.status === 'running') return '';
    const childId = existing ?? crypto.randomUUID();
    const request = { automatic, opened: !automatic, published: false };
    this.requests.set(childId, request);
    const parent = ctx.agents.get(parentId as SessionId);
    const prompt = [{ type: 'text' as const, text: requestIdeas }];
    try {
      const cwd = this.resolveCwd({ gameId, chapterId: initial.id });
      fs.mkdirSync(cwd, { recursive: true });
      const turns = extractChapterTranscript(events).slice(-8);
      writeFileAtomic(path.join(cwd, '近期对话.txt'), turns.map(t => t.role + '：' + t.text).join('\n\n'));
      const liveParent = parent ?? (await ctx.agents.resume({ resumeSessionId: parentId as SessionId })).agent;
      if (existing) {
        await ctx.subagents.sendMessage(liveParent, existing as SessionId, prompt, { signal: AbortSignal.timeout(60000) });
      } else {
        host.workspace.updateChapter(gameId, initial.id, c => { c.wishAssistantSessionId = childId; });
        const activation = await ctx.subagents.startActivation({
          provider: 'spawn',
          parent: liveParent,
          childId: childId as SessionId,
          signal: AbortSignal.timeout(this.defaultTimeoutMs),
          name: 'wish-' + childId.slice(0, 8),
          label: '愿望助手 · ' + initial.title, cwd,
          agentPreset: this.presetId, delivery: 'caller', prompt,
          agentOptions: resolveModelRoute(host.config, this.role, liveParent.model?.current?.()),
        });
        void activation.result.catch(() => {
          if (this.requests.get(childId) === request) this.requests.delete(childId);
        });
      }
      return childId;
    } catch (error) {
      this.requests.delete(childId);
      if (!existing) host.workspace.updateChapter(gameId, initial.id, c => { delete c.wishAssistantSessionId; });
      throw error;
    }
  }

  override async installPreset(ctx: Context) {
    await super.installPreset(ctx);
    ctx.systemPrompt.context({
      name: 'tarven-wish-context', order: 250, required: true, interpolate: false,
      text: ({ agent }) => agent ? this.contextFor(agent.id) : '',
    });
  }

  private contextFor(sessionId: string) {
    const { gameId, chapter } = this.active(sessionId, true);
    const host = this.runtime();
    const ws = host.workspace;
    const parent = host.ctx.agents.get(chapter.sessionId as SessionId);
    const recent = parent?.session?.snapshotEvents
      ? extractChapterTranscript(parent.session.snapshotEvents()).slice(-8).map(t => t.role + '：' + t.text).join('\n\n')
      : fs.readFileSync(path.join(this.resolveCwd({ gameId, chapterId: chapter.id }), '近期对话.txt'), 'utf8');
    return JSON.stringify({
      chapter: chapter.title, kind: chapter.kind === 'episode' ? '单元剧' : '主线',
      characters: ws.listCharacters(gameId).filter(c => chapter.characterIds.includes(c.id)).map(c => c.name),
      player: ws.readPlayerCharacter(gameId)?.name,
      scene: ws.getScenePosition(gameId, chapter.id).currentScene?.name,
      direction: ws.readDirectionMd(gameId), preferences: ws.readProfileMd(gameId), recent,
      wish: chapter.activeWish?.wish, wishStatus: chapter.activeWish?.status,
      draft: this.view(gameId, chapter.id).draft?.text,
    });
  }

  override validateTurnStop(agent: Agent) {
    const request = this.requests.get(agent.id);
    if (!request || request.published) return;
    const binding = this.runtime().tryResolveSession(agent.id);
    if (!binding?.chapterId) return;
    const chapter = this.runtime().workspace.readChapter(binding.gameId, binding.chapterId);
    if (chapter.status === 'playing' && !chapter.summarySessionId && !(request.automatic && chapter.activeWish?.status === 'active')) {
      return '请先保存本批一至三个愿望建议。';
    }
  }

  extraTools(): ToolDefinition[] {
    return [
      defineTool({
        name: 'publish_wish_suggestions', description: '保存一至三个玩家希望在故事往后逐渐实现的愿望，每条一句口语。', parameters: {
          suggestions: { type: 'array', items: { type: 'string' }, required: true },
        }, output,
        execute: async ({ suggestions }: { suggestions: string[] }, exec) => {
          const sessionId = exec.agent?.id ?? '';
          const request = this.requests.get(sessionId);
          const { chapter } = this.active(sessionId, true);
          const events = await this.eventsFor(chapter.sessionId!);
          const actionCount = completedActionSeqs(events).length;
          const latest = this.active(sessionId, true);
          if (request?.automatic && !this.due(latest.gameId, latest.chapter, events, actionCount)) {
            throw new Error('章节情况已变化，请结束本次提议。');
          }
          if (!Array.isArray(suggestions) || suggestions.length < 1 || suggestions.length > 3) {
            throw new Error('请提供一至三个愿望');
          }
          const ideas = suggestions.map(wishText);
          this.save(latest.gameId, chapter.id, { ...this.read(latest.gameId, chapter.id),
            suggestions: ideas, proposalAction: actionCount, unread: Boolean(request?.automatic && !request.opened) });
          if (request) request.published = true;
          return '已保存本批建议';
        },
      }),
      defineTool({
        name: 'save_wish_draft', description: '按玩家本意保存一句愿望，保留玩家给出的细节和留白。', parameters: {
          text: { type: 'string', required: true },
        }, output,
        execute: async ({ text }: { text: string }, exec) => {
          if (this.requests.has(exec.agent?.id ?? '')) throw new Error('请先展示提议，等待玩家选择方向');
          const { gameId, chapter } = this.active(exec.agent?.id ?? '', true);
          const state = this.read(gameId, chapter.id);
          state.draft = { text: wishText(text), version: crypto.randomUUID() };
          this.save(gameId, chapter.id, state);
          return '定稿已保存，请玩家确认';
        },
      }),
    ];
  }
}

function wishText(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('愿望内容不能为空');
  assertNoMetadataLeak(value, { categories: STRICT_NARRATIVE_LEAK_CATEGORIES, label: '愿望' });
  return value.trim();
}
