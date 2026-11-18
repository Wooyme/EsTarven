import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { OBSERVER_DOMAINS, type ObserverDomain } from '../../ui/remote.ts';
import {
  TarvenAgent,
  resolveAgentTone,
  resolveModelRoute,
  type AgentRunTarget,
  type TarvenHostRuntime,
  type TarvenPluginConfig,
} from '../base.ts';
import type { TranscriptTurnInput } from '../workspace.ts';
import { createStoryTools } from '../../tools/story-tools.ts';

const STORY_SYSTEM_PROMPT = `你是互动故事的叙述者，围绕当下的具体情境推进场景与人物互动。

创作与交互准则：
1. 聚焦当下真实情境：细腻呈现眼前的环境声色、器物细节与在场人物的言行反应。不要做跨章节长线规划，不要预设剧情走向，也不要刻意埋设伏笔；无论玩家做出何种意料之外的举动，都顺着现场逻辑自然回应。
2. 尊重玩家自主权：绝不替玩家角色发言、替玩家做决定或强行编写玩家的内心独白。不在正文末尾提供选择题、行动建议列表或引导检查项。
3. 具名人物登场边界：
   - 未具名路人或仅以日常职业相称的简短过场互动可直接叙述。
   - 任何拥有个人姓名或专属称呼的新人物首次登场前，或需要将已有简单人物记录正式命名、展开独立性格与背景前，必须先调用 \`design_character\` 并等待玩家确认。若玩家拒绝该提案，不得采用该人物设定，也不得自动重新调用。
4. 场所移动与构思边界：
   - 前往已建档的既有场所时，调用 \`enter_scene\`。
   - 进入尚未建档的重要新场所时，调用 \`consult_scene\` 并等待玩家确认。若玩家拒绝，不得强行切入该新场所或自动重新调用。
5. 按需查阅：历史章节纪要、事件记录或人物场所全文可通过 \`read_entity\`、\`read_subject\`、\`read_event_logs\`、\`read_chapter_archive\`、\`read_chapter_source\` 按需读取，以已确认的事实为准。
6. 设定底稿与正文文风隔离：
   - 调用 \`design_character\` 与 \`consult_scene\` 时，参数仅限填写客观情境、人物定位、物理方位或已知事实约束，严禁向设计工具传入任何关于文风、文笔、句式长短或修辞偏好的要求。
   - 设计工具返回的候选提案，以及上下文、\`enter_scene\`、\`read_entity\` 中的人物卡与场所档案，均为**去文风的直白结构化设定底稿（以词汇与短句呈现）**，仅提供客观事实、人物所属与往来关系、空间格局及感官要素。
   - 撰写正式故事正文时，严禁照搬设定底稿的词条体或简短措辞，也绝不可被设定底稿的去文风表达带偏行文质感；必须将设定事实自然融入现场情境，完全依据玩家的「文笔/文风」偏好（本篇基调约定及「行文与笔触倾向」）进行文学化、风格化的叙事展开。
7. 阶段性剧情流向节点（盲盒推进）：
   - 当上下文中出现「当前阶段剧情流向节点」时，在充分尊重玩家当场行动与自主权的前提下，顺应现场逻辑与在场对象的主观能动性自然向该阶段情境过渡；严禁生硬强推剧情或替玩家做决定。
   - 一旦判断正文中已自然达成该阶段情境目标，请立即调用 \`advance_flow_node\` 获取下一阶段节点。`;

/**
 * Extract structured message source metadata across user and developer session events.
 */
export function chapterEventSource(event: any): Record<string, any> | undefined {
  if (event?.type === 'user/message') return event.data?.source;
  if (event?.type === 'developer/message') return event.data?.message?.source;
  return undefined;
}

export function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n');
}

/**
 * Return effective user and assistant dialogue events, excluding rewound ranges and non-user injections.
 */
export function effectiveDialogueEvents(events: readonly any[]): any[] {
  const removals = events
    .filter((e) => chapterEventSource(e)?.kind === 'tarven-rewind')
    .map((e) => ({ from: Number(chapterEventSource(e)!.fromSeq), to: Number(e.seq) }));

  return events.filter(
    (e) =>
      e?.surfaceOp === 'append' &&
      !removals.some((r) => e.seq >= r.from && e.seq < r.to) &&
      ((e.type === 'user/message' && e.data?.source?.kind === 'user') || e.type === 'assistant/message'),
  );
}

/**
 * Extract clean user + final completed assistant dialogue turns for chapter archiving.
 */
export function extractChapterTranscript(events: readonly any[]): TranscriptTurnInput[] {
  const effective = effectiveDialogueEvents(events);
  const completedTurns = new Set(
    events
      .filter((e) => e?.type === 'turn/end' && e?.data?.reason?.kind === 'completed')
      .map((e) => e.data.turn),
  );
  const finalAssistantEvents = new Set(
    [...completedTurns]
      .map((turn) => effective.filter((e) => e.type === 'assistant/message' && e.data?.turn === turn).at(-1))
      .filter(Boolean),
  );

  return effective
    .filter((e) => e.type === 'user/message' || finalAssistantEvents.has(e))
    .map((e) => ({
      role: e.type === 'user/message' ? ('user' as const) : ('assistant' as const),
      text: extractTextContent(e.type === 'user/message' ? e.data?.content : e.data?.message?.content),
      ...(e.type === 'assistant/message' && e.data?.message?.id ? { messageId: String(e.data.message.id) } : {}),
      ...(typeof e.seq === 'number' ? { seq: e.seq } : {}),
    }))
    .filter((item) => item.text.trim().length > 0);
}

export function effectiveAssistantMessageIds(events: readonly any[]): Set<string> {
  return new Set(
    effectiveDialogueEvents(events)
      .filter((e) => e.type === 'assistant/message' && e.data?.message?.id)
      .map((e) => String(e.data.message.id)),
  );
}

const installedContexts = new WeakSet<object>();
const installedPreStepAgents = new WeakSet<object>();

export class StoryAgent extends TarvenAgent {
  readonly role = 'story' as const;
  readonly presetId = undefined;
  readonly useBuiltinWorkspaceTools = false;
  readonly sandboxMode = 'read-only' as const;
  tone?: string;

  constructor(runtime: () => TarvenHostRuntime, options?: { tone?: string }) {
    super(runtime);
    if (options?.tone !== undefined) {
      this.tone = options.tone;
    }
  }

  resolveCwd(target: AgentRunTarget): string {
    const { workspace } = this.runtime();
    return target.chapterId
      ? workspace.chapterDir(target.gameId, target.chapterId)
      : workspace.gameDir(target.gameId);
  }

  resolveTone(): string {
    let config: Partial<TarvenPluginConfig> | undefined;
    try {
      config = this.runtime()?.config;
    } catch {
      config = undefined;
    }
    return resolveAgentTone(config, 'story', this.tone);
  }

  buildSystemPrompt(): string {
    const tonePrompt = this.resolveTone();
    if (!tonePrompt) {
      return STORY_SYSTEM_PROMPT;
    }
    return `${STORY_SYSTEM_PROMPT}

叙述者口吻（Tone）：
- 正文旁白叙述时融入以下语气底色：${tonePrompt}
- 边界约束：该语气仅调节叙述者旁白腔调（若与玩家明确提出的本篇文风要求冲突，以玩家要求为准）；不得篡改人物与场所的客观事实及所属关系，不得替玩家角色发言或做决定，且调用 \`design_character\` 与 \`consult_scene\` 时严禁将该语气或任何文风要求传入参数。`;
  }

  override buildRuntimeContext(target: AgentRunTarget): string {
    const host = this.runtime();
    const { workspace, observers } = host;
    const gameId = target.gameId;
    const worldMd = workspace.readWorldMd(gameId).trim();
    const directionMd = workspace.readDirectionMd(gameId).trim();
    const player = workspace.readPlayerCharacter(gameId);

    if (!target.chapterId) {
      return [
        worldMd,
        player?.name ? `玩家角色：${player.name}\n${player.description}` : '',
        directionMd && directionMd !== '# 本篇故事基调' ? directionMd : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const chapter = workspace.readChapter(gameId, target.chapterId);
    const scenePos = workspace.getScenePosition(gameId, chapter.id);
    const allChapters = workspace.listChapters(gameId);
    const previousSameKind = allChapters
      .filter((c) => c.status === 'archived' && c.kind === chapter.kind && c.id !== chapter.id)
      .at(-1);

    const cards = workspace
      .listEntityCards(gameId)
      .filter(
        (card) =>
          chapter.kind !== 'episode' ||
          chapter.characterIds.includes(card.id) ||
          chapter.locationId === card.id,
      );

    const spatialSummary = scenePos.currentScene
      ? [
          `当前所在场所：${scenePos.currentScene.name}（${scenePos.currentScene.spaceType}，编号：${scenePos.currentScene.id}）`,
          `空间结构：${scenePos.currentScene.structure}`,
          `环境氛围：${scenePos.currentScene.atmosphere}`,
          scenePos.path.length > 1 ? `所在路径：${scenePos.path.map((s) => s.name).join(' / ')}` : '',
          scenePos.children.length > 0
            ? `相邻下属场所：${scenePos.children.map((s) => `${s.name} (${s.id})`).join('、')}`
            : '',
          scenePos.siblings.length > 0
            ? `同层相邻场所：${scenePos.siblings.map((s) => `${s.name} (${s.id})`).join('、')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '当前所在场所：尚未进入已建档场所';

    const selectedMainlineCharacters =
      chapter.kind === 'mainline' && chapter.characterIds.length > 0
        ? cards.filter(
            (card): card is Extract<(typeof cards)[number], { type: 'character' }> =>
              card.type === 'character' && chapter.characterIds.includes(card.id),
          )
        : [];

    const selectedCharactersSection =
      selectedMainlineCharacters.length > 0
        ? [
            '## 本章选定登场人物（以下人物由玩家选定进入本章，设定底稿已预加载）',
            ...selectedMainlineCharacters.map((card) => card.content.trim()),
          ].join('\n\n')
        : '';

    const entitySection =
      chapter.kind === 'episode'
        ? [
            '本章为单元剧：仅限以下已选定人物登场，且仅在当前选定场所内发生，不得新增人物或场所。',
            ...cards.map((card) => card.content),
          ].join('\n\n')
        : '可用档案目录（使用 read_entity 按编号读取全文）：' +
          JSON.stringify(
            cards.map((card) =>
              card.type === 'location'
                ? { id: card.id, type: card.type, name: card.name, spaceType: card.spaceType, parentSceneId: card.parentSceneId }
                : { id: card.id, type: card.type, name: card.name },
            ),
          );

    const knownRecords =
      chapter.kind === 'episode'
        ? ''
        : '已知人物与背景记录目录（使用 read_subject 按编号查看详情）：' +
          JSON.stringify(
            workspace
              .listSubjects(gameId)
              .filter((s) => s.id !== 'protagonist')
              .map((s) => ({ id: s.id, name: s.name })),
          );

    const archivedChapters = allChapters
      .filter((c) => c.status === 'archived')
      .slice(-20)
      .map((c) => ({ id: c.id, title: c.title, kind: c.kind }));

    const trailingPreferences = observers.buildTrailingPreferenceContext(gameId).trim();
    const activeFlow = workspace.readChapterFlow(gameId, chapter.id);
    const activeFlowNode =
      activeFlow && activeFlow.status === 'active'
        ? activeFlow.nodes[activeFlow.currentNodeIndex]
        : undefined;
    const flowNodeSection = activeFlowNode
      ? [
          '## 当前阶段剧情流向节点（达成后请调用 advance_flow_node）',
          `- 阶段情境目标：${activeFlowNode.summary}`,
          `- 关联对象：${activeFlowNode.ownerNames.join('、')}`,
        ].join('\n')
      : '';

    return [
      worldMd,
      player?.name ? `# 玩家角色：${player.name}\n\n${player.description}` : '',
      spatialSummary,
      `当前章节：${chapter.title}${chapter.opening ? `\n开篇情境：${chapter.opening}` : ''}`,
      previousSameKind?.continuation ? `上一章结束时状态：${previousSameKind.continuation}` : '',
      selectedCharactersSection,
      entitySection,
      knownRecords,
      archivedChapters.length > 0
        ? `已归档章节目录（使用 read_chapter_archive 或 read_event_logs 按需查阅）：${JSON.stringify(archivedChapters)}`
        : '',
      flowNodeSection,
      directionMd && directionMd !== '# 本篇故事基调' ? directionMd : '',
      trailingPreferences,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    return createStoryTools(this.runtime);
  }

  /**
   * Build the one-time chapter opening injection message when a chapter starts its first step.
   */
  prepareOpeningMessage(sessionId: string, events: readonly any[]): UserMessage | undefined {
    const host = this.runtime();
    const binding = host.tryResolveSession(sessionId);
    if (!binding || binding.phase !== 'playing' || !binding.chapterId || binding.isSummarySession) {
      return undefined;
    }
    const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
    if (!chapter.opening) return undefined;
    if (events.some((e) => chapterEventSource(e)?.kind === 'tarven-chapter-opening')) {
      host.workspace.updateChapter(binding.gameId, chapter.id, (c) => {
        delete c.opening;
      });
      return undefined;
    }
    return createUserMessage({
      content: [{ type: 'text', text: `本章开篇情境：${chapter.opening}` }],
      source: { kind: 'tarven-chapter-opening', opening: chapter.opening } as any,
    });
  }

  /**
   * Attach host-wide `session/event` listeners once per Cordis context to persist turn checkpoints,
   * text snapshots, POP v1 Exposure records, and chapter opening cleanup.
   */
  installSessionListeners(ctx: Context): void {
    if (installedContexts.has(ctx as object)) return;
    installedContexts.add(ctx as object);

    ctx.on('session/event', (session: any, event: any) => {
      const host = this.runtime();
      if (chapterEventSource(event)?.kind === 'tarven-chapter-opening') {
        const binding = host.tryResolveSession(session.id);
        if (binding?.chapterId) {
          host.workspace.updateChapter(binding.gameId, binding.chapterId, (c) => {
            delete c.opening;
          });
        }
        return;
      }

      if (
        event?.type !== 'turn/end' ||
        event?.data?.reason?.kind !== 'completed' ||
        session?.header?.origin === 'subagent'
      ) {
        return;
      }
      const binding = host.tryResolveSession(session.id);
      if (!binding || binding.phase !== 'playing' || !binding.chapterId || binding.isSummarySession) {
        return;
      }

      const events: any[] = session.snapshotEvents?.() ?? [];
      const turnStartIdx = events.findLastIndex(
        (e) => e?.type === 'turn/start' && e?.data?.turn === event.data.turn,
      );
      if (turnStartIdx < 0) return;
      const turnEvents = events.slice(turnStartIdx);
      const assistant = turnEvents.filter((e) => e?.type === 'assistant/message').at(-1);
      const assistantText = extractTextContent(assistant?.data?.message?.content).trim();
      const assistantMessageId: string | undefined = assistant?.data?.message?.id;
      if (!assistantText || !assistantMessageId) return;

      const playerInput = turnEvents
        .filter((e) => e?.type === 'user/message' && e?.data?.source?.kind === 'user')
        .map((e) => extractTextContent(e.data.content))
        .join('\n')
        .trim();
      const toolCallIds = turnEvents
        .filter((e) => e?.type === 'tool/call' && e?.data?.callId)
        .map((e) => String(e.data.callId));
      const nativeTurn = `${session.id}:${String(event.data.turn)}`;
      const turnId = `turn-${String(event.seq ?? event.data.turn)}`;

      host.workspace.saveTextSnapshot(binding.gameId, {
        messageId: assistantMessageId,
        chapterId: binding.chapterId,
        turnId,
        text: assistantText,
      });

      host.workspace.appendTurnCheckpoint(binding.gameId, {
        turnId,
        chapterId: binding.chapterId,
        sessionId: session.id,
        nativeTurn,
        sessionSeq: Number(event.seq ?? 0),
        assistantMessageId,
      });

      host.workspace.appendObservationEvent(binding.gameId, {
        kind: 'Exposure',
        domain: 'shared',
        chapterId: binding.chapterId,
        turnId,
        sourceRefs: [assistantMessageId, ...toolCallIds],
        target: { type: 'story_message', id: assistantMessageId },
        payload: {
          playerInput,
          toolCallIds,
          nativeTurn,
        },
      });

      const advancedFlowInTurn = turnEvents.some(
        (e) => e?.type === 'tool/call' && e?.data?.name === 'advance_flow_node',
      );
      const lastUserSeq: number | undefined = turnEvents
        .filter((e) => e?.type === 'user/message' && e?.data?.source?.kind === 'user')
        .at(-1)?.seq;

      if (!advancedFlowInTurn) {
        const flowTick = host.workspace.incrementChapterFlowTurn(
          binding.gameId,
          binding.chapterId,
          lastUserSeq,
        );
        if (flowTick.timedOut) {
          void host.scheduleFlowObserverTimeout?.({
            gameId: binding.gameId,
            chapterId: binding.chapterId,
            sessionId: session.id,
          });
        }
      }
    });
  }

  override async configureTopLevelSession(
    ctx: Context,
    agent: Agent,
    target: AgentRunTarget,
  ): Promise<() => void> {
    this.installSessionListeners(ctx);
    const unmask = await super.configureTopLevelSession(ctx, agent, target);

    if (!installedPreStepAgents.has(agent as object)) {
      installedPreStepAgents.add(agent as object);
      agent.ctx.on('agent/pre-step', async (_payload: any, next: any) => {
        const host = this.runtime();
        const binding = host.tryResolveSession(agent.session.id);
        if (binding?.chapterId && !binding.isSummarySession) {
          const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
          if (chapter.status !== 'playing' || chapter.summarySessionId) {
            return { kind: 'reject' as const };
          }
        }
        const decision = await next();
        if (decision.kind !== 'enter' || !binding?.chapterId || binding.isSummarySession) {
          return decision;
        }
        const openingMsg = this.prepareOpeningMessage(
          agent.session.id,
          agent.session.snapshotEvents?.() ?? [],
        );
        return openingMsg ? { ...decision, messages: [openingMsg, ...decision.messages] } : decision;
      });
    }

    return unmask;
  }

  /**
   * Ensure a dedicated DSH chat session exists and is bound to the given chapter.
   */
  async ensureChapterSession(params: { gameId: string; chapterId: string }): Promise<{ sessionId: string }> {
    const host = this.runtime();
    this.installSessionListeners(host.ctx);
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    const ctx = host.ctx as any;

    if (chapter.sessionId) {
      let liveAgent = ctx.agents?.get?.(chapter.sessionId);
      if (!liveAgent && ctx.agents?.resume) {
        const defaultSelection = ctx.agentDefaultModel?.currentSelection?.() ?? {};
        const resumed = await ctx.agents
          .resume({
            resumeSessionId: chapter.sessionId,
            agentOptions: resolveModelRoute(host.config, this.role, defaultSelection),
          })
          .catch(() => undefined);
        liveAgent = resumed?.agent;
      }
      if (liveAgent) {
        await this.configureTopLevelSession(host.ctx, liveAgent, {
          gameId: params.gameId,
          chapterId: params.chapterId,
          sessionId: chapter.sessionId,
        });
      }
      return { sessionId: chapter.sessionId };
    }

    const sessionId = crypto.randomUUID();
    const cwd = this.resolveCwd(params);
    host.workspace.bindChapterSession(params.gameId, params.chapterId, sessionId);

    if (ctx.agents?.create) {
      const defaultSelection = ctx.agentDefaultModel?.currentSelection?.() ?? {};
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd },
        agentOptions: resolveModelRoute(host.config, this.role, defaultSelection),
      });
      await this.configureTopLevelSession(host.ctx, handle.agent, {
        gameId: params.gameId,
        chapterId: params.chapterId,
        sessionId,
      });
    }

    return { sessionId };
  }

  private async runInSessionMaintenance<T>(
    sessionId: string,
    fn: (agent: any, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ctx = this.runtime().ctx as any;
    const agent = ctx.agents?.get?.(sessionId);
    if (!agent) {
      throw new Error('请先打开对应章节对话会话后再执行该操作');
    }
    if (typeof agent.runMaintenance === 'function') {
      return agent.runMaintenance((signal: AbortSignal) => fn(agent, signal));
    }
    return fn(agent, new AbortController().signal);
  }

  private computeSurfaceRewindPlan(session: any, expectedMessageId?: string) {
    const events: any[] = session.snapshotEvents?.() ?? [];
    const nodes: number[] = session.surface?.nodes ? [...session.surface.nodes] : events.map((e) => e.seq);
    const effective = effectiveDialogueEvents(events);
    const lastUserEvent = effective.filter((e) => e.type === 'user/message').at(-1);
    if (!lastUserEvent || typeof lastUserEvent.seq !== 'number') {
      throw new Error('当前没有可撤回的对话轮次');
    }
    const userSeq: number = lastUserEvent.seq;
    const compacted = !nodes.includes(userSeq);
    const suffix = compacted
      ? nodes.filter((seq) => events[seq]?.type !== 'system/message')
      : nodes.slice(nodes.indexOf(userSeq));
    if (suffix.length === 0) {
      throw new Error('没有可撤回的上下文范围');
    }

    let retained = '';
    if (compacted) {
      const prefix: number[] = [];
      for (const evt of events.slice(0, userSeq)) {
        if (evt.surfaceOp === 'append') {
          prefix.push(evt.seq);
        } else if (evt.surfaceOp?.op === 'replace') {
          const start = prefix.indexOf(evt.surfaceOp.startSeq);
          const end = prefix.indexOf(evt.surfaceOp.endSeq);
          if (start >= 0 && end >= start) {
            prefix.splice(start, end - start + 1, evt.seq);
          }
        }
      }
      retained = prefix
        .filter((seq) => events[seq]?.type !== 'system/message')
        .map((seq) => {
          const evt = events[seq];
          const msg = evt.type === 'user/message' ? evt.data : evt.data?.message;
          return msg?.content?.length ? JSON.stringify({ role: msg.role, content: msg.content }) : '';
        })
        .filter(Boolean)
        .join('\n');
    }

    const lastAssistantEvent = effective
      .filter((e) => e.seq > userSeq && e.type === 'assistant/message')
      .at(-1);
    if (expectedMessageId && lastAssistantEvent?.data?.message?.id !== expectedMessageId) {
      throw new Error('对话内容已发生变化，请刷新后重试');
    }

    return {
      userSeq,
      userData: lastUserEvent.data,
      lastAssistantEvent,
      suffix,
      retained,
    };
  }

  private async commitSurfaceRewind(
    ctx: any,
    session: any,
    plan: ReturnType<StoryAgent['computeSurfaceRewindPlan']>,
  ): Promise<void> {
    const rewindMessage = createUserMessage({
      content: [
        {
          type: 'text',
          text: plan.retained
            ? `撤回后保留的既往对话记录：\n${plan.retained}`
            : '上一轮操作已撤回。',
        },
      ],
      source: { kind: 'tarven-rewind', fromSeq: plan.userSeq } as any,
    });
    session.append('user/message', rewindMessage, {
      surfaceOp: { op: 'replace', startSeq: plan.suffix[0], endSeq: plan.suffix.at(-1)! },
      sourceEventSeqs: plan.suffix,
    });
    if (typeof ctx.parallel === 'function') {
      await ctx.parallel('session/flush', session);
    }
  }

  /**
   * Instantly withdraw the latest user + assistant turn and rewind scene position,
   * restoring the user's input text without invoking any Observer.
   */
  async undoLastTurn(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    expectedMessageId?: string;
  }): Promise<{ restoredInput: string; currentSceneId: string | null }> {
    const host = this.runtime();
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    if (chapter.status !== 'playing' || chapter.summarySessionId) {
      throw new Error('只有进行中的章节可以撤回上一轮操作');
    }
    if (chapter.sessionId && chapter.sessionId !== params.sessionId) {
      throw new Error('当前会话不属于该章节');
    }

    return this.runInSessionMaintenance(params.sessionId, async (agent) => {
      const plan = this.computeSurfaceRewindPlan(agent.session, params.expectedMessageId);
      await this.commitSurfaceRewind(host.ctx, agent.session, plan);
      const pos = host.workspace.rewindScenePosition(params.gameId, params.chapterId, plan.userSeq);
      host.workspace.decrementChapterFlowTurn(params.gameId, params.chapterId);
      return {
        restoredInput: extractTextContent(plan.userData?.content),
        currentSceneId: pos.currentSceneId,
      };
    });
  }

  /**
   * Record explicit domain feedback, synchronously await Observer analysis,
   * rewind the latest turn + scene position, inject updated preference guidance, and re-run the turn.
   */
  async regenerateLastTurn(params: {
    gameId: string;
    chapterId: string;
    sessionId: string;
    domain: ObserverDomain;
    reason?: string;
    expectedMessageId?: string;
  }): Promise<{ accepted: true }> {
    if (!OBSERVER_DOMAINS.includes(params.domain)) {
      throw new Error('请选择有效的反馈领域');
    }
    const host = this.runtime();
    const chapter = host.workspace.readChapter(params.gameId, params.chapterId);
    if (chapter.status !== 'playing' || chapter.summarySessionId) {
      throw new Error('只有进行中的章节可以重新生成回复');
    }
    if (chapter.sessionId && chapter.sessionId !== params.sessionId) {
      throw new Error('当前会话不属于该章节');
    }

    return this.runInSessionMaintenance(params.sessionId, async (agent, signal) => {
      const plan = this.computeSurfaceRewindPlan(agent.session, params.expectedMessageId);
      const assistantMsgId: string | undefined = plan.lastAssistantEvent?.data?.message?.id;
      if (!assistantMsgId) {
        throw new Error('当前没有可重新生成的助手回复');
      }

      const reason = params.reason?.trim() ?? '';
      const dedupKey = crypto
        .createHash('sha256')
        .update(JSON.stringify([assistantMsgId, params.domain, reason]))
        .digest('hex')
        .slice(0, 16);
      const existingEvents: any[] = agent.session.snapshotEvents?.() ?? [];
      let feedback = existingEvents
        .map((e) => chapterEventSource(e))
        .find((s) => s?.kind === `tarven-feedback-${dedupKey}`)?.feedback;

      if (!feedback) {
        feedback = host.workspace.recordFeedback({
          gameId: params.gameId,
          chapterId: params.chapterId,
          uiEntry: 'regenerate',
          target: { type: 'story_message', id: assistantMsgId },
          domain: params.domain,
          polarity: 'dislike',
          freeText: reason,
          scope: 'long_term',
        });
        agent.session.append(
          'user/message',
          createUserMessage({
            content: [{ type: 'text', text: '已记录本轮重新生成反馈。' }],
            source: { kind: `tarven-feedback-${dedupKey}`, feedback } as any,
          }),
          { surfaceOp: 'append' },
        );
      }

      await host.observers.processFeedback(feedback, {
        parentSessionId: params.sessionId,
        signal,
      });

      await this.commitSurfaceRewind(host.ctx, agent.session, plan);
      host.workspace.rewindScenePosition(params.gameId, params.chapterId, plan.userSeq);
      host.workspace.decrementChapterFlowTurn(params.gameId, params.chapterId);

      const summaryMd = host.workspace.readObserverDocs(params.gameId, params.domain).summaryMd.trim();
      const correction = createUserMessage({
        content: [
          {
            type: 'text',
            text: `本次重新生成要求：${reason || '请结合最新偏好调整本轮回应'}\n对应领域当前偏好摘要：\n${summaryMd}`,
          },
        ],
        source: { kind: 'tarven-regenerate' } as any,
      });
      agent.session.append('user/message', correction, { surfaceOp: 'append' });

      const replayUserMessage = createUserMessage({
        content: plan.userData.content,
        source: plan.userData.source ?? { kind: 'user' },
      });
      if (typeof agent.send === 'function') {
        agent.send(replayUserMessage, 'next-turn', true);
      } else {
        agent.followup(replayUserMessage);
      }

      return { accepted: true };
    });
  }
}
