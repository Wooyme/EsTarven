import crypto from 'node:crypto';
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TavernHostRuntime } from '../agents/base.ts';
import type { CharacterDesignArgs, CharacterDesignerAgent } from '../agents/designers/character.ts';
import {
  CHARACTER_DIALOGUE_PRESET_ID,
  generateAndReviewCharacterDialogues,
  type CharacterDialogueAgent,
  type CharacterDialogueReviewerAgent,
} from '../agents/designers/character-dialogue.ts';
import { reviewProposal, type DesignTarget } from '../agents/designers/review.ts';
import type { SceneDesignArgs, SceneDesignerAgent } from '../agents/designers/scene.ts';
import type { CharacterCard, CharacterProposal, DesignToolMeta, SceneCard, SceneProposal } from '../ui/remote.ts';

function strParam(description: string, required = false) {
  return {
    type: 'string' as const,
    description,
    ...(required ? { required: true as const } : {}),
  };
}

function numParam(description: string) {
  return {
    type: 'number' as const,
    description,
  };
}

function resolvePlayingChapterContext(host: TavernHostRuntime, exec: ToolRunContext) {
  const agent = exec.agent;
  if (!agent) {
    throw new Error('该工具仅适用于进行中的故事章节会话');
  }
  const sessionId = agent.session.id;
  const binding = host.resolveSession(sessionId);
  if (binding.phase !== 'playing' || !binding.chapterId || binding.isSummarySession) {
    throw new Error('该工具仅适用于进行中的故事章节会话');
  }
  const chapter = host.workspace.readChapter(binding.gameId, binding.chapterId);
  if (chapter.status !== 'playing' || chapter.summarySessionId) {
    throw new Error('当前章节正在整理归档或已结束，暂停正文中工具操作');
  }
  const events: any[] = (agent.session as any).snapshotEvents();
  const lastUserSeq: number =
    events.filter((e: any) => e?.type === 'user/message' && e?.data?.source?.kind === 'user').at(-1)?.seq ?? 0;

  return {
    agent,
    sessionId,
    gameId: binding.gameId,
    chapter,
    operationSeq: lastUserSeq,
  };
}

const REJECTED_INSTRUCTION =
  '玩家已拒绝本次设定提案。请勿采用该候选设定，也不要在同一回合自动重新发起设计调用，顺应对话自然推进即可。';

/** Canonical value of a reviewed design call: the model reads `saved`, the card reads the revisions. */
function designOutput(savedKey: 'character' | 'scene') {
  return {
    schema: { type: 'json' as const },
    render: (_args: unknown, value: any) => [
      {
        type: 'text' as const,
        text: JSON.stringify(
          value.status === 'accepted'
            ? { reviewStatus: 'accepted', [savedKey]: value.saved }
            : { reviewStatus: 'rejected', instruction: REJECTED_INSTRUCTION },
        ),
      },
    ],
    presentationMeta: (_args: unknown, value: any) => {
      const meta: DesignToolMeta = { status: value.status, revisions: value.revisions };
      return meta as any;
    },
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

/**
 * Cross-agent query & delegation tools for `StoryAgent`.
 *
 * Intentionally contains ZERO shell/file-mutation capabilities and ZERO Root/Owner or
 * macro-narrative ontology in descriptions or returned payloads.
 */
export function createStoryTools(runtime: () => TavernHostRuntime): ToolDefinition[] {
  const renderText = {
    schema: { type: 'string' as const },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  };

  const designCharacter = defineTool({
    name: 'design_character',
    description:
      '为即将首次登场的具名新人物（拥有个人姓名或专属称呼；未具名路人无需调用），或需正式命名的简单人物记录生成独立人物卡（含性格、外貌、常穿的打扮、日常的身份，以及确认后生成的日常与多种情绪对白示例）。只需传性别、大概年龄及必要的客观已知事实约束，严禁传入剧情上下文、世界背景或文风要求；若拿到与当前处境反差很大的「日常的身份/性格」，请保留其原本底色不磨平，通过调整后续走势或补一句自然的前序契机让她融入现场。',
    parameters: {
      gender: strParam('人物性别（如：女 / 男 / 未知）', true),
      ageRange: strParam('大概年龄段（如：二十岁出头 / 三十岁左右 / 少女 / 中年）', true),
      subjectId: strParam('若基于已有简单记录深化，填写对应记录编号；全新人物省略'),
      constraints: strParam('已知事实约束（仅限客观事实，严禁传入文风、文笔或剧情指令）'),
    },
    output: designOutput('character'),
    isConcurrencySafe: () => true,
    async execute(
      raw: { gender: string; ageRange: string; subjectId?: string; constraints?: string },
      exec: ToolRunContext,
    ) {
      const host = runtime();
      const { agent, gameId, chapter } = resolvePlayingChapterContext(host, exec);
      if (chapter.kind === 'episode') {
        throw new Error('单元剧仅限开章所选人物登场，不能设计或新增其他人物');
      }
      const args: CharacterDesignArgs = {
        gender: raw.gender.trim(),
        ageRange: raw.ageRange.trim(),
        ...(nonEmpty(raw.subjectId) ? { subjectId: nonEmpty(raw.subjectId) } : {}),
        ...(nonEmpty(raw.constraints) ? { constraints: nonEmpty(raw.constraints) } : {}),
      };
      if (!args.gender) throw new Error('发起人物设计需要提供性别（gender）');
      if (!args.ageRange) throw new Error('发起人物设计需要提供大致年龄（ageRange）');
      if (args.subjectId === 'protagonist') {
        throw new Error('玩家自身角色资料由玩家直接维护，无需调用人物设计');
      }
      if (args.subjectId && host.workspace.hasCharacter(gameId, args.subjectId)) {
        throw new Error(`人物 ${args.subjectId} 已有完整人物档案，请直接通过 read_entity 读取复用`);
      }
      const expectedSubjectSnapshot = args.subjectId
        ? host.workspace.getSubject(gameId, args.subjectId)
        : undefined;

      const designer = host.getAgentByRole('character') as CharacterDesignerAgent;
      const target: DesignTarget = {
        gameId,
        chapterId: chapter.id,
        reviewId: `rev-char-${crypto.randomUUID().slice(0, 8)}`,
        agent,
      };
      return reviewProposal<CharacterProposal, CharacterCard>({
        ...target,
        host,
        title: '新登场人物',
        feedback: { domain: 'character', targetType: 'character' },
        design: (revisions) => designer.design(args, target, revisions),
        toMarkdown: (proposal) => designer.toMarkdown(proposal),
        accept: async (proposal) => {
          let dialoguesMarkdown: string | undefined;
          const dialogueAgent = host.getPresetAgent?.(
            CHARACTER_DIALOGUE_PRESET_ID,
            'character',
          ) as CharacterDialogueAgent | undefined;
          const reviewerAgent = host.getAgentByRole(
            'characterDialogueReviewer',
          ) as CharacterDialogueReviewerAgent | undefined;
          if (dialogueAgent && reviewerAgent) {
            try {
              const generated = await generateAndReviewCharacterDialogues({
                dialogueAgent,
                reviewerAgent,
                proposal,
                target,
                worldMd: host.workspace.readWorldMd(gameId),
              });
              dialoguesMarkdown = generated.dialoguesMarkdown;
            } catch (error) {
              (host.ctx as any).logger?.warn?.('人物对白示例生成或审核失败，已降级保存基础人物卡', error);
            }
          }
          const card = host.workspace.promoteCharacterProposal(gameId, target.reviewId, {
            fromSubjectId: args.subjectId,
            expectedSubjectSnapshot,
            ...(dialoguesMarkdown ? { dialoguesMarkdown } : {}),
          });
          host.workspace.appendObservationEvent(gameId, {
            kind: 'Exposure',
            domain: 'character',
            chapterId: chapter.id,
            sourceRefs: [exec.callId],
            target: { type: 'character', id: card.id },
            payload: { status: 'accepted', explorationKeywords: proposal.explorationKeywords },
          });
          return card;
        },
      }) as any;
    },
  });

  const consultScene = defineTool({
    name: 'consult_scene',
    description:
      '在首次进入尚未建档的重要新场所时提交客观空间需求，生成去文风的结构化场所设定提案（词汇与短句事实底稿）。调用参数严禁夹带文风或文笔要求；等待玩家在界面确认接受后保存，正文中需依据玩家文笔偏好自然展开叙述；若玩家拒绝，不得采用该提案或自动重新调用。',
    parameters: {
      name: strParam('场所名称', true),
      spaceType: strParam('场所类型（如房间、店铺、街巷、庭院等）', true),
      parentSceneId: strParam('所属上层场所编号；顶层场所可省略'),
      spatialConstraints: strParam('正文中已确定的方位、陈设或环境细节约束（仅限客观物理与情境事实，严禁传入文风、文笔或修辞要求）'),
    },
    output: designOutput('scene'),
    isConcurrencySafe: () => false,
    async execute(
      raw: { name: string; spaceType: string; parentSceneId?: string; spatialConstraints?: string },
      exec: ToolRunContext,
    ) {
      const host = runtime();
      const { agent, gameId, chapter, operationSeq } = resolvePlayingChapterContext(host, exec);
      if (chapter.kind === 'episode') {
        throw new Error('单元剧固定在开章所选场所进行，不能构思或新增其他场所');
      }
      const args: SceneDesignArgs = {
        name: raw.name.trim(),
        spaceType: raw.spaceType.trim(),
        ...(nonEmpty(raw.parentSceneId) ? { parentSceneId: nonEmpty(raw.parentSceneId) } : {}),
        ...(nonEmpty(raw.spatialConstraints) ? { spatialConstraints: nonEmpty(raw.spatialConstraints) } : {}),
      };

      const designer = host.getAgentByRole('scene') as SceneDesignerAgent;
      const target: DesignTarget = {
        gameId,
        chapterId: chapter.id,
        reviewId: `rev-scene-${crypto.randomUUID().slice(0, 8)}`,
        agent,
      };
      // Each revision is designed against the scene tree as it stands when that revision starts.
      let expectedSceneRevision = host.workspace.sceneRevision(gameId);
      return reviewProposal<SceneProposal, SceneCard>({
        ...target,
        host,
        title: '新场所',
        feedback: { domain: 'scene', targetType: 'location' },
        design: (revisions) => {
          expectedSceneRevision = host.workspace.sceneRevision(gameId);
          return designer.design(args, target, revisions);
        },
        toMarkdown: (proposal) => designer.toMarkdown(proposal),
        accept: () => {
          const scene = host.workspace.promoteSceneProposal(gameId, target.reviewId, {
            chapterId: chapter.id,
            expectedSceneRevision,
            operationSeq,
          });
          host.workspace.appendObservationEvent(gameId, {
            kind: 'Exposure',
            domain: 'scene',
            chapterId: chapter.id,
            sourceRefs: [exec.callId],
            target: { type: 'location', id: scene.id },
            payload: { status: 'accepted', spaceType: scene.spaceType },
          });
          return scene;
        },
      }) as any;
    },
  });

  const enterScene = defineTool({
    name: 'enter_scene',
    description: '进入已建档的既有场所，更新当前所在位置并读取场所结构与环境设定底稿（去文风事实记录，正文中需按玩家文笔偏好展开），不重新构思。',
    parameters: {
      sceneId: strParam('已有场所编号', true),
    },
    output: renderText,
    async execute(args: { sceneId: string }, exec: any) {
      const host = runtime();
      const { gameId, chapter, operationSeq } = resolvePlayingChapterContext(host, exec);
      const pos = host.workspace.enterScene(gameId, chapter.id, args.sceneId.trim(), operationSeq);
      return JSON.stringify({
        currentScene: pos.currentScene
          ? {
              id: pos.currentScene.id,
              name: pos.currentScene.name,
              spaceType: pos.currentScene.spaceType,
              structure: pos.currentScene.structure,
              atmosphere: pos.currentScene.atmosphere,
            }
          : null,
        path: pos.path.map((s) => ({ id: s.id, name: s.name })),
        children: pos.children.map((s) => ({ id: s.id, name: s.name, spaceType: s.spaceType })),
        siblings: pos.siblings.map((s) => ({ id: s.id, name: s.name, spaceType: s.spaceType })),
      });
    },
  });

  const readEntity = defineTool({
    name: 'read_entity',
    description: '按编号读取已建档的人物、场所或设定底稿全文（均为去文风结构化事实记录，正文中需按玩家文笔偏好自然展开）。',
    parameters: {
      entityId: strParam('档案编号', true),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { entityId: string }, exec: any) {
      const host = runtime();
      const { gameId, chapter } = resolvePlayingChapterContext(host, exec);
      const entityId = args.entityId.trim();
      if (
        chapter.kind === 'episode' &&
        !chapter.characterIds.includes(entityId) &&
        chapter.locationId !== entityId
      ) {
        throw new Error('该档案不在当前单元剧参与范围内');
      }
      const card = host.workspace.listEntityCards(gameId).find((c) => c.id === entityId);
      if (!card) {
        throw new Error(`档案不存在：${entityId}`);
      }
      if (card.type === 'character') {
        return JSON.stringify({
          id: card.id,
          type: card.type,
          name: card.name,
          gender: card.gender,
          content: card.content,
        });
      }
      if (card.type === 'location') {
        return JSON.stringify({
          id: card.id,
          type: card.type,
          name: card.name,
          spaceType: card.spaceType,
          parentSceneId: card.parentSceneId,
          structure: card.structure,
          atmosphere: card.atmosphere,
          content: card.content,
        });
      }
      return JSON.stringify({
        id: card.id,
        type: card.type,
        title: card.title,
        content: card.content,
      });
    },
  });

  const readSubject = defineTool({
    name: 'read_subject',
    description: '读取已登记人物或相关对象的已知信息与相关线索物品。',
    parameters: {
      subjectId: strParam('记录编号', true),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { subjectId: string }, exec: any) {
      const host = runtime();
      const { gameId, chapter } = resolvePlayingChapterContext(host, exec);
      const subjectId = args.subjectId.trim();
      if (chapter.kind === 'episode') {
        const sceneOwnerId = chapter.locationId ? host.workspace.getScene(gameId, chapter.locationId).ownerId : null;
        if (
          subjectId !== 'protagonist' &&
          !chapter.characterIds.includes(subjectId) &&
          subjectId !== sceneOwnerId
        ) {
          throw new Error('该记录不在当前单元剧参与范围内');
        }
      }
      const subj = host.workspace.getSubject(gameId, subjectId);
      return JSON.stringify({
        id: subj.id,
        name: subj.name,
        knownFacts: subj.knownFacts,
        ...(subj.heldItemsAndInfo ? { heldItemsAndInfo: subj.heldItemsAndInfo } : {}),
      });
    },
  });

  const readEventLogs = defineTool({
    name: 'read_event_logs',
    description: '分页读取已归档章节的事件记录（每页 20 条）。',
    parameters: {
      subjectId: strParam('按相关人物或对象编号筛选（可选）'),
      archiveId: strParam('按已归档章节编号筛选（可选）'),
      offset: numParam('起始偏移，默认 0'),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { subjectId?: string; archiveId?: string; offset?: number }, exec: any) {
      const host = runtime();
      const { gameId } = resolvePlayingChapterContext(host, exec);
      const all = host.workspace.listArchivedEvents(gameId, {
        ...(args.subjectId?.trim() ? { subjectId: args.subjectId.trim() } : {}),
        ...(args.archiveId?.trim() ? { chapterId: args.archiveId.trim() } : {}),
      });
      const start = Math.max(0, Math.floor(args.offset ?? 0));
      const page = all.slice(start, start + 20).map((evt) => ({
        id: evt.id,
        archiveId: evt.chapterId,
        text: evt.text,
        relatedIds: [...new Set([...evt.ownerIds, ...(evt.participantIds ?? [])])],
        sourceRanges: evt.sourceRanges,
      }));
      return JSON.stringify({
        items: page,
        next: start + 20 < all.length ? start + 20 : null,
      });
    },
  });

  const readChapterSource = defineTool({
    name: 'read_chapter_source',
    description: '按行分页读取已归档章节的对话原文（每次 200 行，行号从 1 开始）。',
    parameters: {
      archiveId: strParam('已归档章节编号', true),
      startLine: numParam('起始行号，默认 1'),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { archiveId: string; startLine?: number }, exec: any) {
      const host = runtime();
      const { gameId } = resolvePlayingChapterContext(host, exec);
      const archiveId = args.archiveId.trim();
      const targetChapter = host.workspace.readChapter(gameId, archiveId);
      if (targetChapter.status !== 'archived') {
        throw new Error('只能按此工具读取已确认归档的历史章节原文');
      }
      const source = host.workspace.readChapterSource(gameId, archiveId);
      const start = Math.max(1, Math.floor(args.startLine ?? 1));
      const allLines = source.text.split('\n');
      const slice = allLines.slice(start - 1, start + 199).map((text, idx) => ({
        line: start + idx,
        text,
      }));
      return JSON.stringify({
        archiveId,
        lineCount: source.lineCount,
        lines: slice,
        next: start + 200 <= source.lineCount ? start + 200 : null,
      });
    },
  });

  const listChapterArchives = defineTool({
    name: 'list_chapter_archives',
    description: '分页查看已确认归档的历史章节目录（每页 20 章）。',
    parameters: {
      offset: numParam('起始偏移，默认 0'),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { offset?: number }, exec: any) {
      const host = runtime();
      const { gameId } = resolvePlayingChapterContext(host, exec);
      const archived = host.workspace.listChapters(gameId).filter((c) => c.status === 'archived');
      const start = Math.max(0, Math.floor(args.offset ?? 0));
      const items = archived.slice(start, start + 20).map((c) => ({
        id: c.id,
        number: c.number,
        kind: c.kind,
        title: c.title,
        eventCount: c.events.length,
        continuation: c.continuation,
      }));
      return JSON.stringify({
        items,
        next: start + 20 < archived.length ? start + 20 : null,
      });
    },
  });

  const readChapterArchive = defineTool({
    name: 'read_chapter_archive',
    description: '读取指定已归档章节的事件纪要与收束状态。',
    parameters: {
      archiveId: strParam('已归档章节编号', true),
    },
    output: renderText,
    isConcurrencySafe: () => true,
    async execute(args: { archiveId: string }, exec: any) {
      const host = runtime();
      const { gameId } = resolvePlayingChapterContext(host, exec);
      const chapter = host.workspace.readChapter(gameId, args.archiveId.trim());
      if (chapter.status !== 'archived') {
        throw new Error('该章节尚未归档');
      }
      return JSON.stringify({
        id: chapter.id,
        title: chapter.title,
        kind: chapter.kind,
        continuation: chapter.continuation,
        events: chapter.events.map((evt) => ({
          id: evt.id,
          text: evt.text,
          relatedIds: [...new Set([...evt.ownerIds, ...(evt.participantIds ?? [])])],
          sourceRanges: evt.sourceRanges,
        })),
      });
    },
  });

  const advanceFlowNode = defineTool({
    name: 'advance_flow_node',
    description:
      '当判断当前自然推进的剧情已经达成上下文中「当前阶段剧情流向节点」的里程碑情境时调用，标记当前阶段完成并获取下一阶段节点（若无进行中的节点则无需调用）。',
    parameters: {
      reachedSummary: strParam('当前节点在正文中如何自然达成的简短说明（可选）'),
    },
    output: renderText,
    async execute(_args: { reachedSummary?: string }, exec: any) {
      const host = runtime();
      const { gameId, chapter, operationSeq } = resolvePlayingChapterContext(host, exec);
      const advanced = host.workspace.advanceChapterFlowNode(gameId, chapter.id, operationSeq);
      if (advanced.status === 'completed' || !advanced.currentNode) {
        return JSON.stringify({
          status: 'completed',
          instruction:
            '本批阶段性剧情节点均已自然达成，后续请继续顺应现场情境与玩家行动自然展开叙事。',
        });
      }
      return JSON.stringify({
        status: 'advanced',
        nextNode: {
          summary: advanced.currentNode.summary,
          owners: advanced.currentNode.ownerNames,
        },
      });
    },
  });

  return [
    designCharacter,
    consultScene,
    enterScene,
    readEntity,
    readSubject,
    readEventLogs,
    readChapterSource,
    listChapterArchives,
    readChapterArchive,
    advanceFlowNode,
  ];
}
