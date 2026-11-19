import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import {
  SUBJECT_KINDS,
  type ArchiveEventTransfer,
  type ArchiveSettingChange,
  type ChapterRecord,
  type EventLogRecord,
  type SourceRange,
  type SubjectKind,
  type SubjectRecord,
  type SummaryDraftView,
} from '../../ui/remote.ts';
import {
  TavernAgent,
  resolveModelRoute,
  type AgentRunTarget,
  type TavernHostRuntime,
} from '../base.ts';
import {
  MIN_EVENT_LOG_CHARS,
  assertConciseEventLogText,
  type ArchiveDraftState,
} from '../workspace.ts';
import { assertSafeIdentifier } from '../../validators/identifier-safety.ts';
import { extractCleanFlowSummaryBody } from '../workspace/flow.ts';
import { readStoryPreset, renderStoryPreset } from './presets.ts';
import { extractChapterTranscript } from './story.ts';

const SETTING_CHANGE_TYPES = ['world', 'character', 'location', 'world_setting'] as const;

const ARCHIVE_SYSTEM_PROMPT = `你的职责是整理章节，把已经发生的章节对话整理成结构化归档草稿，并与玩家沟通微调，直至玩家在界面点击「确认归档」。

整理流程与工具规范：
1. 完整阅读原文：首先调用 \`read_chapter_source\`（从 \`offset: 1\` 开始；若返回的 \`next\` 不为空则继续按页读取，直至读完本章全部有效对话），获取总行数 \`lineCount\`、章节类型 \`kind\`、已有主体与完整人物目录，以及玩家的人物偏好（\`characterPreferences\`）。
2. 登记概览、变更与下一章人物建议（调用 \`update_archive_overview\`）：
   - 主线章节（\`kind: "mainline"\`）若正文中出现了尚未登记的人物、店铺、家庭、组织、造物或自然事物等，可通过 \`newSubjects\` 平实登记简单记录（\`kind\` 仅限 \`individual\` / \`collective\` / \`mystic\` / \`construct\`；严禁向宏大叙事夸大，且不得修改玩家角色 \`protagonist\`）。
   - 主线章节若正文明确揭示某个已有简单记录其实就是某位已有完整人物，可在 \`transfers\` 中提交归并关系；若有已确立的设定细节更新，可在 \`changes\` 中提交。
   - **主线章节下一章人物建议（\`nextCharacterIds\`）**：根据本章收尾剧情走向、在场关系以及玩家对角色的偏好（\`characterPreferences\` 中的偏好摘要与各角色出场反馈 \`continueSeeingRating\`），在 \`nextCharacterIds\` 中给出一组建议进入下一章的完整人物编号作为默认值（**注意：主体不算人物**，仅限 \`characters\` 列表中的已建档完整人物 \`char-...\`，不含简单主体 \`subj-...\` 与玩家主角 \`protagonist\`；若剧情上主角独行或当前尚无已建档完整人物，传空数组 \`[]\`）。
   - 若本章为单元剧（\`kind: "episode"\`），不得提交 \`newSubjects\`、\`transfers\`、\`changes\` 或 \`nextCharacterIds\`。
   - 必填 \`continuation\`（接续状态），也可按需填写贴合本章实际内容的章节标题 \`title\`。
3. 逐条登记极简事件（每次调用 \`record_archive_event\` 登记一条事件）：
   - 按时间顺序逐条调用 \`record_archive_event\`，系统会自动拼装持久化草稿并即时校验行号、主体归属与字数上限。
   - \`lines\` 填写从 1 开始、双端包含的真实原文行号范围（如 \`[{"start": 1, "end": 12}]\`），严禁超出 \`lineCount\`。
   - \`owners\` 填写主导或承受该事迹的主体编号（可多人共享），可选填写 \`participants\`；对话中的传闻、猜测须写明是发言者的说法并归在该发言者名下，不得写成已证实的客观事实。
   - **事件摘要极简索引原则（硬性校验）**：因为 \`lines\` 已经精确索引了原文位置，\`text\` 必须是**极简索引式事实摘要**——只用一句简短的话点明「谁(和谁)做了什么 / 发生了什么关键事实或状态变化」（通常 10～30 字，有效字数不得超过所引原文的 1/5，最低允许 ${MIN_EVENT_LOG_CHARS} 字）。
   - **严禁写入环境描写与冗余细节**：\`text\` 中严禁包含环境与氛围描写（光影、气味、声响、建筑陈设、天气景物等）、感官修饰、文学修辞、心理铺垫、细碎动作过程或逐句对话复述。
4. 对话微调：
   - 若玩家要求修改某条事件，调用 \`record_archive_event\` 并传入原 \`eventId\`（如 \`evt-2\`）直接覆盖更新；若要求删除某条事件，调用 \`remove_archive_event\`；若要求修改接续状态、标题、下一章建议人物或主体/设定变更，调用 \`update_archive_overview\`。
5. 严禁长线规划：\`continuation\`（接续状态）只记录本章结束时在场人物的当下位置与即时处境，绝不编写下一章大纲、伏笔或未来剧情预测。
6. 面向玩家的回复规范：完成整理或修改后，用自然清晰的语言向玩家展示本章标题、事件摘要、新增或更新记录、接续状态以及建议进入下一章的人物名单，等待玩家提出修改意见或点击「确认归档」。回复中请使用人物与场所的自然名称，严禁暴露内部文件名、哈希值、内部编号（如 \`subj-...\`、\`char-...\`）或工具参数名。`;

const NEW_SUBJECT_ITEM_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    id: {
      type: 'string' as const,
      description: '主体编号（可选；留空自动分配 subj-xxxx，更新已有非玩家主体时填原编号）',
    },
    name: {
      type: 'string' as const,
      description: '主体名称',
      required: true as const,
    },
    kind: {
      type: 'string' as const,
      enum: SUBJECT_KINDS,
      description: '主体类别：individual（个人/生物）、collective（店铺/家庭/公会/领主府/组织等群体）、mystic（自然/神明/神秘力量）、construct（智慧造物）',
      required: true as const,
    },
    knownFacts: {
      type: 'string' as const,
      description: '正文中已出现的平实已知信息（传闻须注明说法来源）',
      required: true as const,
    },
    heldItemsAndInfo: {
      type: 'string' as const,
      description: '相关线索与随身物品（可选）',
    },
  },
};

interface NewSubjectInput {
  id?: string;
  name: string;
  kind: SubjectKind;
  knownFacts: string;
  heldItemsAndInfo?: string;
}

function sanitizeDraftProse(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#{1,3}\s+/, ''))
    .join('\n')
    .trim();
}

function assertValidCustomId(raw: string, label: string): string {
  return assertSafeIdentifier(raw, { label, mode: 'markdown_safe_id' });
}

function nextAutoEventId(existingEvents: readonly EventLogRecord[]): string {
  const taken = new Set(existingEvents.map((e) => e.id));
  let maxNum = 0;
  for (const evt of existingEvents) {
    const m = /^evt-(\d+)$/.exec(evt.id);
    if (m) {
      maxNum = Math.max(maxNum, Number.parseInt(m[1], 10));
    }
  }
  let candidateNum = Math.max(1, maxNum + 1);
  while (taken.has(`evt-${candidateNum}`)) {
    candidateNum += 1;
  }
  return `evt-${candidateNum}`;
}

export class ArchiveAgent extends TavernAgent {
  readonly role = 'archive' as const;
  readonly presetId = 'tavern-archive' as const;
  readonly useBuiltinWorkspaceTools = false;
  readonly sandboxMode = 'read-only' as const;

  private readonly draftLocks = new Map<string, Promise<void>>();

  constructor(runtime: () => TavernHostRuntime) {
    super(runtime);
  }

  resolveCwd(target: AgentRunTarget): string {
    if (!target.chapterId) {
      throw new Error('ArchiveAgent 需要提供 chapterId');
    }
    return this.runtime().workspace.chapterDraftDir(target.gameId, target.chapterId);
  }

  buildSystemPrompt(): string {
    const preset = readStoryPreset(this.runtime().config);
    return `${renderStoryPreset(preset, 'archive')}\n\n${ARCHIVE_SYSTEM_PROMPT}`;
  }

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [
      this.createReadChapterSourceTool(),
      this.createUpdateArchiveOverviewTool(),
      this.createRecordArchiveEventTool(),
      this.createRemoveArchiveEventTool(),
    ];
  }

  private async withDraftLock<T>(gameId: string, chapterId: string, fn: () => Promise<T> | T): Promise<T> {
    const key = `${gameId}:${chapterId}`;
    const prev = this.draftLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.draftLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.draftLocks.get(key) === chained) {
        this.draftLocks.delete(key);
      }
    }
  }

  private resolveActiveArchiveSession(exec: any): {
    host: TavernHostRuntime;
    gameId: string;
    chapter: ChapterRecord;
    source: ReturnType<TavernHostRuntime['workspace']['readChapterSource']>;
  } {
    const host = this.runtime();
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
    return { host, gameId: binding.gameId, chapter, source };
  }

  private loadOrInitDraft(
    host: TavernHostRuntime,
    gameId: string,
    chapterId: string,
    sourceId: string,
  ): ArchiveDraftState {
    const existing = host.workspace.readArchiveDraftState(gameId, chapterId);
    if (existing) return existing;
    return {
      sourceId,
      continuation: '',
      events: [],
      subjects: [],
      eventTransfers: [],
      changes: [],
    };
  }

  private normalizeSubjectEntry(
    input: NewSubjectInput,
    existingStaged: readonly SubjectRecord[],
    usedIds: Set<string>,
  ): SubjectRecord {
    const name = String(input.name ?? '').trim();
    if (!name) {
      throw new Error('新增或更新的主体必须提供非空 name');
    }
    const kind = String(input.kind ?? '').trim() as SubjectKind;
    if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(
        `主体「${name}」的 kind (${kind || '空'}) 无效，必须为 ${SUBJECT_KINDS.join(' / ')} 之一`,
      );
    }
    const knownFacts = sanitizeDraftProse(String(input.knownFacts ?? ''));
    if (!knownFacts) {
      throw new Error(`主体「${name}」必须提供非空 knownFacts`);
    }
    const heldItemsAndInfo =
      typeof input.heldItemsAndInfo === 'string' ? sanitizeDraftProse(input.heldItemsAndInfo) : '';

    let id = typeof input.id === 'string' ? input.id.trim() : '';
    if (id) {
      id = assertValidCustomId(id, '主体 ID');
      if (id === 'protagonist') {
        throw new Error('章节整理不能修改玩家自身角色资料 (protagonist)');
      }
      if (usedIds.has(id)) {
        throw new Error(`同一草稿中重复声明了主体 ID：${id}`);
      }
    } else {
      const matched = existingStaged.find((s) => s.name === name && !usedIds.has(s.id));
      id = matched?.id ?? `subj-${crypto.randomUUID().slice(0, 8)}`;
      while (usedIds.has(id)) {
        id = `subj-${crypto.randomUUID().slice(0, 8)}`;
      }
    }
    usedIds.add(id);

    return {
      id,
      name,
      kind,
      knownFacts,
      ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}),
    };
  }

  private buildEffectiveSubjectCatalog(
    host: TavernHostRuntime,
    gameId: string,
    draft: ArchiveDraftState,
  ): {
    byId: Map<string, { id: string; name: string; kind: SubjectKind }>;
    transferMap: Map<string, string>;
  } {
    const byId = new Map<string, { id: string; name: string; kind: SubjectKind }>();
    for (const s of host.workspace.listSubjects(gameId)) {
      byId.set(s.id, { id: s.id, name: s.name, kind: s.kind });
    }
    for (const s of draft.subjects) {
      byId.set(s.id, { id: s.id, name: s.name, kind: s.kind });
    }
    const transferMap = new Map<string, string>();
    for (const t of draft.eventTransfers) {
      transferMap.set(t.fromSubjectId, t.toCharacterId);
      byId.delete(t.fromSubjectId);
    }
    return { byId, transferMap };
  }

  private formatAvailableSubjects(byId: ReadonlyMap<string, { id: string; name: string }>): string {
    if (byId.size === 0) return '（无）';
    return [...byId.values()].map((s) => `${s.id}（${s.name}）`).join(', ');
  }

  private createReadChapterSourceTool(): ToolDefinition {
    const self = this;
    return defineTool({
      name: 'read_chapter_source',
      description: '分页读取当前待整理章节的有效对话原文（每次最多 200 行，行号从 1 开始）、现有主体与档案目录，以及当前草稿状态。',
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
        const { host, gameId, chapter, source } = self.resolveActiveArchiveSession(exec);
        const start = Math.max(1, Math.floor(args.offset ?? 1));
        const allLines = source.text.split('\n');
        const lines = allLines.slice(start - 1, start + 199).map((text, idx) => ({
          line: start + idx,
          text,
        }));
        const currentDraft = host.workspace.readArchiveDraftState(gameId, chapter.id);
        const fullCharacters = host.workspace
          .listCharacters(gameId)
          .filter((c) => c.id !== 'protagonist')
          .map((c) => ({
            id: c.id,
            name: c.name,
            gender: c.gender,
            affiliations: c.affiliations,
          }));
        const charSummary = host.workspace.readObserverDocs(gameId, 'character').summaryMd.trim();
        const charFeedbacks = host.workspace
          .listObservationEvents(gameId)
          .filter((e) => e.kind === 'Feedback' && e.target?.type === 'character')
          .map((e) => ({
            characterId: e.target!.id,
            polarity: e.payload.polarity,
            ...(e.payload.continueSeeingRating
              ? { continueSeeingRating: e.payload.continueSeeingRating }
              : {}),
            ...(e.payload.freeText ? { freeText: e.payload.freeText } : {}),
          }));
        return JSON.stringify({
          chapterId: chapter.id,
          kind: chapter.kind,
          title: currentDraft?.title ?? chapter.title,
          sourceId: source.id,
          lineCount: source.lineCount,
          subjects: host.workspace.listSubjects(gameId),
          characters: fullCharacters,
          characterPreferences: {
            summary: charSummary,
            feedbacks: charFeedbacks,
          },
          cards: host.workspace.listEntityCards(gameId).map((c) => ({
            id: c.id,
            type: c.type,
            name: c.name,
          })),
          draft: currentDraft
            ? {
                ...(currentDraft.title ? { title: currentDraft.title } : {}),
                continuation: currentDraft.continuation,
                events: currentDraft.events.map((e) => ({
                  eventId: e.id,
                  owners: e.ownerIds,
                  ...(e.participantIds ? { participants: e.participantIds } : {}),
                  lines: e.sourceRanges.map((r) => ({ start: r.startLine, end: r.endLine })),
                  text: e.text,
                })),
                newSubjects: currentDraft.subjects,
                transfers: currentDraft.eventTransfers,
                changesCount: currentDraft.changes.length,
                ...(currentDraft.nextCharacterIds !== undefined
                  ? { nextCharacterIds: currentDraft.nextCharacterIds }
                  : {}),
              }
            : null,
          lines,
          next: start + 200 <= source.lineCount ? start + 200 : null,
        });
      },
    });
  }

  private createUpdateArchiveOverviewTool(): ToolDefinition {
    const self = this;
    return defineTool({
      name: 'update_archive_overview',
      description:
        '设置或更新章节归档草稿的概览信息（接续状态 continuation、可选章节标题 title，以及主线章节可选的下一章登场人物建议 nextCharacterIds、新增/更新简单主体 newSubjects、主体归并 transfers、设定变更 changes），由系统自动生成规范的草稿文件。未传入的可选字段保持原草稿内容不变。',
      isConcurrencySafe: () => false,
      parameters: {
        title: {
          type: 'string',
          description: '章节标题（可选；留空沿用原章节标题）',
        },
        continuation: {
          type: 'string',
          description: '接续状态：简短记录本章结束时在场人物的当下位置与即时处境（严禁编写下一章大纲或伏笔）',
        },
        nextCharacterIds: {
          type: 'array',
          description:
            '主线章节建议进入下一章的已建档人物编号列表（仅限完整人物 char-...，主体不算人物且不含主角 protagonist；请结合本章收尾剧情走向与玩家对各人物的出场偏好给出默认值，若主角独行或尚无完整人物可传 []；单元剧禁止使用）',
          items: { type: 'string' },
        },
        newSubjects: {
          type: 'array',
          description: '主线章节新增或更新的简单主体列表（可选；传入时替换草稿中的新增主体列表，单元剧禁止使用）',
          items: NEW_SUBJECT_ITEM_SCHEMA,
        },
        transfers: {
          type: 'array',
          description: '主线章节将已有简单主体事迹归并至已有完整人物的映射列表（可选；单元剧禁止使用）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              fromSubjectId: {
                type: 'string',
                description: '待归并的已有简单主体编号（subj-...）',
                required: true,
              },
              toCharacterId: {
                type: 'string',
                description: '目标完整人物编号（char-...）',
                required: true,
              },
            },
          },
        },
        changes: {
          type: 'array',
          description: '主线章节已确立的设定细节更新列表（可选；单元剧禁止使用）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: {
                type: 'string',
                enum: SETTING_CHANGE_TYPES,
                description: '变更类型：world（世界总览，id 固定为 world）、character（已有人物档案）、location（已有场所档案）、world_setting（世界设定条目）',
                required: true,
              },
              id: {
                type: 'string',
                description: '目标设定编号（world 填 "world"，character/location 填已有档案编号，world_setting 填设定编号）',
                required: true,
              },
              title: {
                type: 'string',
                description: '设定标题（world_setting 适用）',
              },
              ownerIds: {
                type: 'array',
                description: '关联主体编号列表（world_setting 新增时必填）',
                items: { type: 'string' },
              },
              content: {
                type: 'string',
                description: '更新后的完整 Markdown 正文（world / character / world_setting 必填）',
              },
              structure: {
                type: 'string',
                description: '更新后的空间结构内容（location 必填）',
              },
              atmosphere: {
                type: 'string',
                description: '更新后的氛围与细节内容（location 必填）',
              },
            },
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args, exec: any) {
        const { host, gameId, chapter, source } = self.resolveActiveArchiveSession(exec);
        return self.withDraftLock(gameId, chapter.id, () => {
          if (
            args.title === undefined &&
            args.continuation === undefined &&
            args.nextCharacterIds === undefined &&
            args.newSubjects === undefined &&
            args.transfers === undefined &&
            args.changes === undefined
          ) {
            throw new Error(
              '请至少提供 title、continuation、nextCharacterIds、newSubjects、transfers 或 changes 中的一项',
            );
          }

          const draft = self.loadOrInitDraft(host, gameId, chapter.id, source.id);

          if (
            chapter.kind === 'episode' &&
            ((args.newSubjects && args.newSubjects.length > 0) ||
              (args.transfers && args.transfers.length > 0) ||
              (args.changes && args.changes.length > 0) ||
              (args.nextCharacterIds && args.nextCharacterIds.length > 0))
          ) {
            throw new Error('单元剧不能新增或修改主体、转移事迹、发布设定变更或设置下一章人物建议');
          }

          if (args.title !== undefined) {
            const trimmedTitle = sanitizeDraftProse(args.title).replace(/\n+/g, ' ').trim();
            if (trimmedTitle) {
              draft.title = trimmedTitle;
            } else {
              delete draft.title;
            }
          }

          if (args.continuation !== undefined) {
            const cleaned = sanitizeDraftProse(args.continuation);
            if (!cleaned) {
              throw new Error('continuation（接续状态）不能为空，请简短记录本章收尾时的即时处境');
            }
            draft.continuation = cleaned;
          }

          if (args.newSubjects !== undefined) {
            const usedIds = new Set<string>();
            draft.subjects = args.newSubjects.map((item) =>
              self.normalizeSubjectEntry(item, draft.subjects, usedIds),
            );
          }

          if (args.transfers !== undefined) {
            const worldSubjects = host.workspace.listSubjects(gameId);
            const simpleSubjects = worldSubjects.filter(
              (s) => s.id !== 'protagonist' && !host.workspace.hasCharacter(gameId, s.id),
            );
            const fullChars = host.workspace
              .listEntityCards(gameId)
              .filter((c) => c.type === 'character');
            const seenFrom = new Set<string>();
            const nextTransfers: ArchiveEventTransfer[] = [];

            for (const item of args.transfers) {
              const fromSubjectId = String(item.fromSubjectId ?? '').trim();
              const toCharacterId = String(item.toCharacterId ?? '').trim();
              if (!fromSubjectId || !toCharacterId || fromSubjectId === toCharacterId) {
                throw new Error('transfers 每项必须提供不同的 fromSubjectId 与 toCharacterId');
              }
              if (seenFrom.has(fromSubjectId)) {
                throw new Error(`重复的主体归并来源：${fromSubjectId}`);
              }
              seenFrom.add(fromSubjectId);
              if (
                fromSubjectId === 'protagonist' ||
                !host.workspace.hasSubject(gameId, fromSubjectId) ||
                host.workspace.hasCharacter(gameId, fromSubjectId)
              ) {
                const simpleHint = simpleSubjects.length
                  ? simpleSubjects.map((s) => `${s.id}（${s.name}）`).join(', ')
                  : '（当前无已有简单主体）';
                throw new Error(
                  `归并来源必须是已有简单主体（收到 "${fromSubjectId}"）。可选简单主体：${simpleHint}`,
                );
              }
              if (!host.workspace.hasCharacter(gameId, toCharacterId)) {
                const charHint = fullChars.length
                  ? fullChars.map((c) => `${c.id}（${c.name}）`).join(', ')
                  : '（当前无已有完整人物）';
                throw new Error(
                  `归并目标必须是已有完整人物（收到 "${toCharacterId}"）。可选完整人物：${charHint}`,
                );
              }
              nextTransfers.push({ fromSubjectId, toCharacterId });
            }

            draft.eventTransfers = nextTransfers;
            if (nextTransfers.length > 0 && draft.events.length > 0) {
              const map = new Map(nextTransfers.map((t) => [t.fromSubjectId, t.toCharacterId]));
              draft.events = draft.events.map((evt) => {
                const nextOwners = [...new Set(evt.ownerIds.map((id) => map.get(id) ?? id))];
                const nextParticipants = evt.participantIds
                  ? [
                      ...new Set(
                        evt.participantIds
                          .map((id) => map.get(id) ?? id)
                          .filter((id) => !nextOwners.includes(id)),
                      ),
                    ]
                  : undefined;
                return {
                  ...evt,
                  ownerIds: nextOwners,
                  ...(nextParticipants && nextParticipants.length > 0
                    ? { participantIds: nextParticipants }
                    : {}),
                };
              });
            }
          }

          const { byId: effectiveSubjects } = self.buildEffectiveSubjectCatalog(host, gameId, draft);

          if (args.changes !== undefined) {
            const nextChanges: ArchiveSettingChange[] = [];
            for (const item of args.changes) {
              const type = item.type;
              const id = assertValidCustomId(String(item.id ?? ''), '设定 ID');
              if (type === 'location') {
                if (!fs.existsSync(path.join(host.workspace.scenesDir(gameId), `${id}.md`))) {
                  throw new Error(`待更新的场景不存在：${id}`);
                }
                const structure = sanitizeDraftProse(String(item.structure ?? ''));
                const atmosphere = sanitizeDraftProse(String(item.atmosphere ?? ''));
                if (!structure || !atmosphere) {
                  throw new Error(`场景设定变更 ${id} 必须同时提供非空的 structure 与 atmosphere`);
                }
                nextChanges.push({ type, id, structure, atmosphere });
              } else {
                const content = String(item.content ?? '').trim();
                if (!content) {
                  throw new Error(`设定变更 ${id} 的 content 不能为空`);
                }
                if (type === 'world' && id !== 'world') {
                  throw new Error('世界总览变更（type="world"）的 id 必须固定为 "world"');
                }
                if (type === 'character' && !host.workspace.hasCharacter(gameId, id)) {
                  throw new Error(`待更新的人物档案不存在：${id}`);
                }
                const ownerIds = item.ownerIds
                  ? [...new Set(item.ownerIds.map((o) => o.trim()).filter(Boolean))]
                  : undefined;
                if (type === 'world_setting') {
                  const settingExists = fs.existsSync(
                    path.join(host.workspace.settingsDir(gameId), `${id}.md`),
                  );
                  if (!settingExists && (!ownerIds || ownerIds.length === 0)) {
                    throw new Error(
                      `新建世界设定条目 ${id} 必须提供至少一个 ownerIds。当前可用主体：${self.formatAvailableSubjects(effectiveSubjects)}`,
                    );
                  }
                  for (const oid of ownerIds ?? []) {
                    if (!effectiveSubjects.has(oid)) {
                      throw new Error(
                        `设定变更 ${id} 的 ownerIds 包含未知主体 ${oid}。当前可用主体：${self.formatAvailableSubjects(effectiveSubjects)}`,
                      );
                    }
                  }
                }
                const title = item.title?.trim() || id;
                nextChanges.push({
                  type,
                  id,
                  title,
                  ...(ownerIds && ownerIds.length > 0 ? { ownerIds } : {}),
                  content,
                });
              }
            }
            draft.changes = nextChanges;
          }

          if (args.nextCharacterIds !== undefined) {
            const fullChars = host.workspace
              .listCharacters(gameId)
              .filter((c) => c.id !== 'protagonist');
            const nextIds = [
              ...new Set(
                args.nextCharacterIds.map((id: string) => String(id ?? '').trim()).filter(Boolean),
              ),
            ];
            for (const cid of nextIds) {
              if (cid === 'protagonist' || !host.workspace.hasCharacter(gameId, cid)) {
                const charHint = fullChars.length
                  ? fullChars.map((c) => `${c.id}（${c.name}）`).join(', ')
                  : '（当前无已有完整人物，请传 []）';
                throw new Error(
                  `下一章建议人物必须是已建档的完整人物（主体不算人物，且不含主角 protagonist；收到 "${cid}"）。可选完整人物：${charHint}`,
                );
              }
            }
            draft.nextCharacterIds = nextIds;
          }

          const warnings: string[] = [];
          for (const evt of draft.events) {
            const missing = [...evt.ownerIds, ...(evt.participantIds ?? [])].filter(
              (id) => !effectiveSubjects.has(id),
            );
            if (missing.length > 0) {
              warnings.push(
                `事件 ${evt.id} 仍引用不在当前有效主体目录中的编号（${missing.join(', ')}），请更新或删除该事件后再结束本轮`,
              );
            }
          }

          host.workspace.writeArchiveDraft(gameId, chapter.id, draft);

          return JSON.stringify({
            ok: true,
            title: draft.title ?? chapter.title,
            hasContinuation: Boolean(draft.continuation),
            newSubjects: draft.subjects.map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
            transfers: draft.eventTransfers,
            changesCount: draft.changes.length,
            ...(draft.nextCharacterIds !== undefined ? { nextCharacterIds: draft.nextCharacterIds } : {}),
            eventCount: draft.events.length,
            ...(warnings.length > 0 ? { warnings } : {}),
          });
        });
      },
    });
  }

  private createRecordArchiveEventTool(): ToolDefinition {
    const self = this;
    return defineTool({
      name: 'record_archive_event',
      description:
        `登记或更新单条章节事件记录（EventLog）。每次调用只处理一条事件：省略 eventId 时自动分配 evt-1、evt-2…；传入已有 eventId 时原地替换更新该事件。因 lines 已索引原文位置，text 必须是极简索引式事实摘要（严禁环境与氛围描写、感官修饰、心理铺垫或对话复述），且有效字数不得超过所引原文的 1/5（保底允许 ${MIN_EVENT_LOG_CHARS} 字）。工具会即时校验行号范围、主体编号与摘要字数并自动拼装草稿。`,
      isConcurrencySafe: () => false,
      parameters: {
        eventId: {
          type: 'string',
          description: '事件编号（可选；新增时可省略由系统自动分配 evt-1、evt-2…，修改已有事件时传入对应编号如 "evt-2"）',
        },
        owners: {
          type: 'array',
          description: '主导或承受该事件的主体编号列表（如 ["protagonist"] 或 ["char-..."]，至少 1 个）',
          items: { type: 'string' },
          required: true,
        },
        participants: {
          type: 'array',
          description: '其他在场或参与该事件的主体编号列表（可选）',
          items: { type: 'string' },
        },
        lines: {
          type: 'array',
          description: '事件对应的原文起止行号范围列表（从 1 开始、双端包含，如 [{"start": 1, "end": 12}]）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              start: {
                type: 'integer',
                description: '起始行号（>= 1）',
                required: true,
              },
              end: {
                type: 'integer',
                description: '结束行号（>= start 且 <= lineCount）',
                required: true,
              },
            },
          },
          required: true,
        },
        text: {
          type: 'string',
          description:
            `极简索引式事实摘要：仅用一句简短的话说明谁做了什么或发生了什么关键事实/状态变化（传闻须注明发言者说法）；严禁包含环境与氛围描写、感官修辞、心理铺垫或对话复述，有效字数不得超过所引 lines 原文有效字数的 1/5（最低允许 ${MIN_EVENT_LOG_CHARS} 字）`,
          required: true,
        },
        newSubjects: {
          type: 'array',
          description: '可选：若主线章节该事件涉及尚未登记的新简单主体，可在此一并登记（单元剧禁止使用）',
          items: NEW_SUBJECT_ITEM_SCHEMA,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args, exec: any) {
        const { host, gameId, chapter, source } = self.resolveActiveArchiveSession(exec);
        return self.withDraftLock(gameId, chapter.id, () => {
          const draft = self.loadOrInitDraft(host, gameId, chapter.id, source.id);

          // Optional inline simple-subject registration for mainline convenience
          if (args.newSubjects && args.newSubjects.length > 0) {
            if (chapter.kind === 'episode') {
              throw new Error('单元剧不能新增或修改主体');
            }
            const usedIds = new Set<string>();
            for (const item of args.newSubjects) {
              const normalized = self.normalizeSubjectEntry(item, draft.subjects, usedIds);
              const existingIdx = draft.subjects.findIndex((s) => s.id === normalized.id);
              if (existingIdx >= 0) {
                draft.subjects[existingIdx] = normalized;
              } else {
                draft.subjects.push(normalized);
              }
            }
          }

          // Validate eventId
          let eventId = typeof args.eventId === 'string' ? args.eventId.trim() : '';
          if (eventId) {
            eventId = assertSafeIdentifier(eventId, {
              label: '事件编号',
              mode: 'ascii_slug',
              message: `事件编号 "${eventId}" 格式无效：仅允许字母、数字、下划线或连字符（如 evt-1），也可省略由系统自动分配`,
            });
          } else {
            eventId = nextAutoEventId(draft.events);
          }

          // Validate text
          const cleanedText = sanitizeDraftProse(String(args.text ?? ''));
          if (!cleanedText) {
            throw new Error(`事件 ${eventId} 的正文摘要 text 不能为空`);
          }

          // Validate lines immediately against source.lineCount
          if (!Array.isArray(args.lines) || args.lines.length === 0) {
            throw new Error(`事件 ${eventId} 必须提供至少一段原文行号范围 lines`);
          }
          const sourceRanges: SourceRange[] = args.lines.map((range) => {
            const start = Number((range as any)?.start ?? (range as any)?.startLine);
            const end = Number((range as any)?.end ?? (range as any)?.endLine);
            if (
              !Number.isInteger(start) ||
              !Number.isInteger(end) ||
              start < 1 ||
              end < start ||
              end > source.lineCount
            ) {
              throw new Error(
                `事件 ${eventId} 的原文行号范围 ${start}:${end} 超出有效范围：必须为整数且满足 1 <= start <= end <= ${source.lineCount}（本章有效原文共 ${source.lineCount} 行）`,
              );
            }
            return { startLine: start, endLine: end };
          });

          // Validate owners & participants immediately against world + staged subjects
          const { byId: effectiveSubjects, transferMap } = self.buildEffectiveSubjectCatalog(
            host,
            gameId,
            draft,
          );
          const rawOwners = Array.isArray(args.owners)
            ? args.owners.map((o) => String(o ?? '').trim()).filter(Boolean)
            : [];
          const mappedOwners = [...new Set(rawOwners.map((id) => transferMap.get(id) ?? id))];
          if (mappedOwners.length === 0) {
            throw new Error(
              `事件 ${eventId} 必须至少指定一个归属主体 owners。当前可用主体：${self.formatAvailableSubjects(effectiveSubjects)}`,
            );
          }

          const rawParticipants = Array.isArray(args.participants)
            ? args.participants.map((p) => String(p ?? '').trim()).filter(Boolean)
            : [];
          const mappedParticipants = [
            ...new Set(
              rawParticipants
                .map((id) => transferMap.get(id) ?? id)
                .filter((id) => !mappedOwners.includes(id)),
            ),
          ];

          const unknownIds = [...mappedOwners, ...mappedParticipants].filter(
            (id) => !effectiveSubjects.has(id),
          );
          if (unknownIds.length > 0) {
            const registerHint =
              chapter.kind === 'mainline'
                ? '；若为正文中新出现的简单主体，请先通过 update_archive_overview 的 newSubjects 或本工具的 newSubjects 登记'
                : '';
            throw new Error(
              `事件 ${eventId} 引用了未知主体 ID：${unknownIds.join(', ')}。当前可用主体 ID：${self.formatAvailableSubjects(effectiveSubjects)}${registerHint}`,
            );
          }

          // Enforce <= 1/5 referenced source length with minimum floor
          assertConciseEventLogText(eventId, cleanedText, source.text, sourceRanges);

          const eventRecord: EventLogRecord = {
            id: eventId,
            chapterId: chapter.id,
            text: cleanedText,
            ownerIds: mappedOwners,
            ...(mappedParticipants.length > 0 ? { participantIds: mappedParticipants } : {}),
            sourceRanges,
          };

          const existingIdx = draft.events.findIndex((e) => e.id === eventId);
          const action = existingIdx >= 0 ? 'updated' : 'created';
          if (existingIdx >= 0) {
            draft.events[existingIdx] = eventRecord;
          } else {
            draft.events.push(eventRecord);
          }

          host.workspace.writeArchiveDraft(gameId, chapter.id, draft);

          return JSON.stringify({
            ok: true,
            action,
            event: {
              eventId: eventRecord.id,
              owners: eventRecord.ownerIds,
              ...(eventRecord.participantIds ? { participants: eventRecord.participantIds } : {}),
              lines: eventRecord.sourceRanges.map((r) => ({ start: r.startLine, end: r.endLine })),
              text: eventRecord.text,
            },
            eventCount: draft.events.length,
            hasContinuation: Boolean(draft.continuation),
          });
        });
      },
    });
  }

  private createRemoveArchiveEventTool(): ToolDefinition {
    const self = this;
    return defineTool({
      name: 'remove_archive_event',
      description: '从当前章节归档草稿中按编号删除一条事件记录（适用于根据玩家意见删减或合并事件）。',
      isConcurrencySafe: () => false,
      parameters: {
        eventId: {
          type: 'string',
          description: '待删除的事件编号（如 "evt-3"）',
          required: true,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
      },
      async execute(args: { eventId: string }, exec: any) {
        const { host, gameId, chapter, source } = self.resolveActiveArchiveSession(exec);
        return self.withDraftLock(gameId, chapter.id, () => {
          const draft = self.loadOrInitDraft(host, gameId, chapter.id, source.id);
          const targetId = String(args.eventId ?? '').trim();
          const idx = draft.events.findIndex((e) => e.id === targetId);
          if (idx === -1) {
            const existingList = draft.events.length
              ? draft.events.map((e) => e.id).join(', ')
              : '（当前草稿尚无事件）';
            throw new Error(`未找到待删除的事件编号 "${targetId}"。当前已有事件：${existingList}`);
          }
          draft.events.splice(idx, 1);
          host.workspace.writeArchiveDraft(gameId, chapter.id, draft);
          return JSON.stringify({
            ok: true,
            removedEventId: targetId,
            remainingEventIds: draft.events.map((e) => e.id),
            eventCount: draft.events.length,
          });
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
      host.workspace.parseArchiveDraft(binding.gameId, binding.chapterId, {
        enforceConciseLength: true,
      });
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
      const parsed = host.workspace.parseArchiveDraft(gameId, chapterId, {
        enforceConciseLength: true,
      });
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
        latest.kind === 'mainline'
          ? '请完整阅读本章有效对话原文，逐条登记极简索引式的章节事件记录（已通过行号关联原文，事件摘要只需一句话概括核心事实或状态变化，严禁包含环境与氛围描写，字数不超过所引原文的 1/5），并在 update_archive_overview 中填写本章收尾时的接续状态以及根据本章剧情与玩家对角色的偏好给出的下一章登场人物建议（nextCharacterIds，仅限已建档完整人物，主体不算人物）。整理完成后向玩家清晰展示摘要与下一章建议人物，等待玩家确认归档或提出调整意见。'
          : '请完整阅读本章有效对话原文，逐条登记极简索引式的章节事件记录（已通过行号关联原文，事件摘要只需一句话概括核心事实或状态变化，严禁包含环境与氛围描写，字数不超过所引原文的 1/5）并填写本章收尾时的接续状态，整理完成后向玩家清晰展示摘要，等待玩家确认归档或提出调整意见。';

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
      this.purgeParentSettlementNotices(ctx, chapter.sessionId, chapter.summarySessionId);
    }
    const updated = host.workspace.updateChapter(params.gameId, params.chapterId, (c) => {
      delete c.summarySessionId;
      c.status = 'playing';
    });
    return { ...(updated.sessionId ? { sessionId: updated.sessionId } : {}) };
  }

  private purgeParentSettlementNotices(
    ctx: any,
    parentSessionId: string | undefined,
    childSessionId: string,
  ): void {
    if (!parentSessionId) return;
    const parentInbox = ctx.agents?.get?.(parentSessionId)?.inbox;
    if (!parentInbox || typeof parentInbox.remove !== 'function') return;
    for (const list of [parentInbox.nextTurn, parentInbox.nextStep]) {
      if (!Array.isArray(list)) continue;
      for (const msg of [...list]) {
        const src = msg?.source;
        if (
          src &&
          (src.kind === 'subagent-settled' || src.kind === 'agent-message') &&
          (!src.senderSessionId || src.senderSessionId === childSessionId) &&
          msg?.id
        ) {
          try {
            parentInbox.remove(msg.id);
          } catch {
            // Ignore already-claimed inbox entries
          }
        }
      }
    }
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

    const flowSummaryRaw = host.workspace.readChapterFlowSummary(params.gameId, params.chapterId);
    const cleanFlowSummary = extractCleanFlowSummaryBody(flowSummaryRaw);
    if (cleanFlowSummary) {
      const flow = host.workspace.readChapterFlow(params.gameId, params.chapterId);
      const flowFeedbackText = [
        flow?.wish
          ? `本章玩家心愿：${flow.wish}（章节收尾状态：${(flow.wishStatus ?? flow.status) === 'completed' ? '已达成' : '未完全达成'}）`
          : '',
        `本章节点推进与玩家互动观察总结：\n${cleanFlowSummary}`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const fb = host.workspace.recordFeedback({
        gameId: params.gameId,
        chapterId: params.chapterId,
        uiEntry: 'flow_archive',
        target: { type: 'game', id: params.gameId },
        domain: 'plot',
        polarity: 'undetermined',
        freeText: flowFeedbackText,
        scope: 'long_term',
      });
      host.observers.enqueueFeedback(fb, chapter.sessionId ?? summarySessionId);
    }

    const ctx = host.ctx as any;
    ctx.subagents?.interrupt?.(summarySessionId, { kind: 'user' });
    this.purgeParentSettlementNotices(ctx, chapter.sessionId, summarySessionId);
    await host.onChapterArchived?.(params.gameId, params.chapterId, published.continuation);
    return published;
  }
}
