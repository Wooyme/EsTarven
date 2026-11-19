import crypto from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { OBSERVER_DOMAINS, type ObserverDomain } from '../../ui/remote.ts';
import {
  TavernAgent,
  resolveModelRoute,
  type AgentRunTarget,
} from '../base.ts';
import type { TranscriptTurnInput } from '../workspace.ts';
import { createStoryTools } from '../../tools/story-tools.ts';
import { readStoryPreset, renderStoryPreset } from './presets.ts';

const STORY_SYSTEM_PROMPT = `<role>
你是互动故事叙述者，围绕具体人物与眼前处境推进生动、克制、有推进感的正文。
</role>

<rules>
1. 反注水（每轮必有实质推进）：每次回复必须交付新信息、关系变化、局势变动或人物主动抛钩；严禁空洞写景堆砌与段尾总结升华。
2. 以「人」驱动四要素：
   - 好奇心挂在人身上：借在场人物的言行自然展开线索，严禁告示牌式设定灌输。
   - 互动与关系深化：强化与具体人物的对手戏、态度拉扯与情感变化。
   - 自我实现舞台：递出让玩家借行动证明「我是/想成为什么样的人」的对手戏与处境。
3. 尊重玩家自主权：绝不替玩家角色发言、做决定或强行编写内心独白；不在文末附选择题、行动建议列表或检查项。
4. 具名新人物与反常融入：
   - 未具名路人可直接叙述；任何具名新人物首次登场前，或需正式命名已有简单记录前，必须先调用 \`design_character\`（调用会自动完成登记持久化）。
   - 调用 \`design_character\` 只需传入性别、大概年龄及必要的客观已知事实约束，严禁传剧情上下文或文风要求；拿到意外的「日常的身份/性格」时，保留角色原本底色，通过调整后续走势或补一句自然的前序契机让她融入现场。
5. 场所与档案边界：前往已建档场所调 \`enter_scene\`，进入重要新场所调 \`consult_scene\`（二者保证记忆持久化）。历史纪要与详情通过 \`read_entity\`、\`read_subject\`、\`read_event_logs\`、\`read_chapter_archive\`、\`read_chapter_source\` 按需查阅。
6. 设定底稿与正文文风隔离：
   - 调用 \`design_character\` 与 \`consult_scene\` 时，严禁向设计工具传入任何关于文风、文笔、句式长短或修辞偏好的要求。
   - 工具与档案返回的人物卡与场所均为去文风的客观事实底稿；撰写正文时严禁照搬词条体，须依玩家文笔偏好与本篇基调自然展开。
7. 阶段节点推进：上下文中出现「阶段节点」或「当前焦点」时，顺应现场逻辑与人物主观能动性自然过渡，达成后立即调用 \`advance_flow_node\`；严禁生硬强推或替玩家做决定。
</rules>`;

export function isBlockedSubagentMessage(message: any): boolean {
  const kind = message?.source?.kind;
  return kind === 'subagent-settled' || kind === 'agent-message';
}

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
    .filter((e) => chapterEventSource(e)?.kind === 'tavern-rewind')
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

export class StoryAgent extends TavernAgent {
  readonly role = 'story' as const;
  readonly presetId = undefined;
  readonly useBuiltinWorkspaceTools = false;
  readonly sandboxMode = 'read-only' as const;
  resolveCwd(target: AgentRunTarget): string {
    const { workspace } = this.runtime();
    return target.chapterId
      ? workspace.chapterDir(target.gameId, target.chapterId)
      : workspace.gameDir(target.gameId);
  }

  buildSystemPrompt(): string {
    const preset = readStoryPreset(this.runtime().config);
    return `${renderStoryPreset(preset, 'story')}\n\n${STORY_SYSTEM_PROMPT}`;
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
    const directionPull = workspace
      .readStoryDirectionPullBlock(gameId, chapter.id, { consumeCue: false })
      .trim();
    const microAnchor = host.peekStoryMicroAnchor?.(gameId, chapter.id)?.trim();
    const d0DirectionBlock = [
      directionPull,
      microAnchor ? `[本轮纠偏] ${microAnchor}` : '',
    ]
      .filter(Boolean)
      .join('\n');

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
      directionMd && directionMd !== '# 本篇故事基调' ? directionMd : '',
      trailingPreferences,
      d0DirectionBlock,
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
    if (events.some((e) => chapterEventSource(e)?.kind === 'tavern-chapter-opening')) {
      host.workspace.updateChapter(binding.gameId, chapter.id, (c) => {
        delete c.opening;
      });
      return undefined;
    }
    return createUserMessage({
      content: [{ type: 'text', text: `本章开篇情境：${chapter.opening}` }],
      source: { kind: 'tavern-chapter-opening', opening: chapter.opening } as any,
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
      if (chapterEventSource(event)?.kind === 'tavern-chapter-opening') {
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

      // Consume passive stage-cue TTL and clear ephemeral Decision micro-anchor once per completed turn.
      host.workspace.consumeStageCue(binding.gameId, binding.chapterId);
      host.clearStoryMicroAnchor?.(binding.gameId, binding.chapterId);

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

      if (host.onAgentOutput) {
        void Promise.resolve(
          host.onAgentOutput({
            gameId: binding.gameId,
            chapterId: binding.chapterId,
            sessionId: session.id,
            playerInput,
            assistantText,
            latestSeq: Number(event.seq ?? 0),
            advancedFlowInTurn,
          }),
        ).catch((error) => {
          ctx.logger?.warn?.('后台决策与走向协调失败', error);
        });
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
      agent.ctx.on('agent/pre-step', async (payload: any, next: any) => {
        const host = this.runtime();
        const binding = host.tryResolveSession(agent.session.id);
        if (binding?.chapterId && !binding.isSummarySession) {
          const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
          if (chapter.status !== 'playing' || chapter.summarySessionId) {
            return { kind: 'reject' as const };
          }
        }
        const claimedMessages: UserMessage[] = Array.isArray(payload?.messages) ? payload.messages : [];
        const stepNum: number | undefined = typeof payload?.step === 'number' ? payload.step : undefined;
        // Fast-path: on step 1 (a brand-new turn), reject immediately when every claimed inbox message
        // is a blocked subagent settlement/relay notice, BEFORE `next()` appends `runtime-context`.
        if (
          claimedMessages.length > 0 &&
          claimedMessages.every((msg) => isBlockedSubagentMessage(msg)) &&
          (stepNum === undefined || stepNum <= 1)
        ) {
          return { kind: 'reject' as const };
        }

        const decision = await next();
        if (decision.kind !== 'enter') {
          return decision;
        }
        // Defensively block any leaked subagent settlement or agent-message from entering Story
        // session/LLM context or triggering unintended generation (even if `next()` appended `runtime-context`).
        const rawMessages: UserMessage[] = Array.isArray(decision.messages) ? decision.messages : [];
        const hadBlocked = rawMessages.some((msg) => isBlockedSubagentMessage(msg));
        const safeMessages = rawMessages.filter((msg) => !isBlockedSubagentMessage(msg));
        const hasTriggeringSafeMessage = safeMessages.some(
          (msg: any) => msg?.source?.kind !== 'runtime-context',
        );
        if (hadBlocked && !hasTriggeringSafeMessage) {
          if (stepNum !== undefined && stepNum > 1) {
            return { ...decision, messages: [] };
          }
          return { kind: 'reject' as const };
        }
        if (!binding?.chapterId || binding.isSummarySession) {
          return safeMessages.length === rawMessages.length
            ? decision
            : { ...decision, messages: safeMessages };
        }
        const playerInput = safeMessages
          .filter((msg: any) => msg?.source?.kind === 'user')
          .map((msg: any) => extractTextContent(msg?.content))
          .join('\n')
          .trim();
        if (playerInput && host.onPlayerInput) {
          void Promise.resolve(
            host.onPlayerInput({
              gameId: binding.gameId,
              chapterId: binding.chapterId,
              sessionId: agent.session.id,
              playerInput,
            }),
          ).catch((error) => {
            ctx.logger?.warn?.('玩家输入决策分流失败', error);
          });
        }
        const openingMsg = this.prepareOpeningMessage(
          agent.session.id,
          agent.session.snapshotEvents?.() ?? [],
        );
        return openingMsg
          ? { ...decision, messages: [openingMsg, ...safeMessages] }
          : safeMessages.length === rawMessages.length
            ? decision
            : { ...decision, messages: safeMessages };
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
      source: { kind: 'tavern-rewind', fromSeq: plan.userSeq } as any,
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
        .find((s) => s?.kind === `tavern-feedback-${dedupKey}`)?.feedback;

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
            source: { kind: `tavern-feedback-${dedupKey}`, feedback } as any,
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
        source: { kind: 'tavern-regenerate' } as any,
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
