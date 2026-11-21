import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { CharacterCard, CharacterProposal, DesignRevision } from '../../ui/remote.ts';
import {
  PROTOTYPE_SAMPLE_BATCH_SIZE,
  PROTOTYPE_SAMPLE_MAX_ATTEMPTS,
  PrototypeSampleTracker,
  createCharacterPrototypeSamplerTool,
} from '../../tools/designer-tools.ts';
import {
  MAX_CHARACTER_CLAUSE_UNITS,
  MAX_CHARACTER_ENUM_ITEM_UNITS,
  MAX_CHARACTER_SENTENCE_UNITS,
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertConciseProse,
  assertConciseTags,
  assertNoMetadataLeak,
  assertSingleLineLength,
  characterSectionConcisenessPolicy,
  countEffectiveUnits,
  sanitizeInlineMarkdown,
  stripMetadataLeaks,
  validateRequiredToolCalls,
} from '../../validators/index.ts';
import { parseMarkdownDocument, sectionOf } from '../workspace/markdown.ts';
import {
  CHARACTER_PROPOSAL_SECTIONS,
  parseCharacterProposal,
  type CharacterProposalSection,
} from '../workspace/staging.ts';
import { DesignerAgent } from './base.ts';
import { formatRevisionNotes, type DesignTarget } from './review.ts';

export {
  CHARACTER_PROPOSAL_SECTIONS,
  MAX_CHARACTER_CLAUSE_UNITS,
  MAX_CHARACTER_ENUM_ITEM_UNITS,
  MAX_CHARACTER_SENTENCE_UNITS,
  countEffectiveUnits,
  type CharacterProposal,
  type CharacterProposalSection,
};

export const MAX_AVOID_LIST_ITEMS = 6;
export const MAX_WORLD_SUMMARY_CHARS = 280;

export const MAX_CHARACTER_SECTION_UNITS: Record<CharacterProposalSection, number> = {
  性格: 120,
  外貌: 140,
  常穿的打扮: 120,
  日常的身份: 100,
};

/**
 * Extract a compact era/world-setting summary from `WORLD.md` strictly for
 * adapting a Caps prototype's name, attire, and daily identity to the target world.
 * Strips provenance notes and metadata leaks, and caps length to avoid plot/lore dumps.
 */
export function buildMinimalWorldContext(worldMd: string, maxChars = MAX_WORLD_SUMMARY_CHARS): string {
  const doc = parseMarkdownDocument(worldMd ?? '');
  const rawLines = [
    ...doc.preamble.split(/\r?\n/),
    ...[...doc.sections.values()].flatMap((body) => body.split(/\r?\n/)),
  ];

  const cleanedLines: string[] = [];
  let totalChars = 0;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutProvenance = trimmed
      .replace(/[（(][^（）()]{0,24}(?:由玩家|玩家提供|玩家确认|玩家补充|归属)[^（）()]*[）)]/g, '')
      .trim();
    const cleaned = stripMetadataLeaks(sanitizeInlineMarkdown(withoutProvenance), {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    })
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned === '-') continue;

    const line = cleaned.startsWith('-') ? cleaned : `- ${cleaned}`;
    const lineChars = [...line].length;
    if (totalChars + lineChars > maxChars) {
      if (cleanedLines.length === 0) {
        cleanedLines.push([...line].slice(0, maxChars).join(''));
      }
      break;
    }
    cleanedLines.push(line);
    totalChars += lineChars;
  }

  return cleanedLines.join('\n').trim();
}

const ALLOWED_CHARACTER_HEADINGS = new Set<string>(CHARACTER_PROPOSAL_SECTIONS);

function validateConciseSection(sectionLabel: CharacterProposalSection, sectionText: string): void {
  const trimmed = sectionText.trim();
  if (!trimmed) {
    throw new Error(`PROPOSAL.md 的「## ${sectionLabel}」不能为空。`);
  }
  assertConciseProse(trimmed, characterSectionConcisenessPolicy(sectionLabel));
  const totalUnits = countEffectiveUnits(trimmed);
  const maxUnits = MAX_CHARACTER_SECTION_UNITS[sectionLabel];
  if (totalUnits > maxUnits) {
    throw new Error(
      `PROPOSAL.md 的「## ${sectionLabel}」篇幅过长（当前约 ${totalUnits} 字，上限 ${maxUnits} 字）；请删除多余背景故事与冗余细节，仅保留核心客观词条。`,
    );
  }
}

function compactArchetypeTag(sectionText: string, maxCodePoints = 14): string {
  const lines = sectionText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  for (const rawLine of lines) {
    const withoutBullet = rawLine.replace(/^(?:[-+*•]\s*|\d+[.)、]\s*)/, '').trim();
    const withoutLabel = withoutBullet.replace(/^[^：:，,。！？!?；;/]{1,10}[：:]\s*/, '').trim();
    const cleaned = stripMetadataLeaks(sanitizeInlineMarkdown(withoutLabel), {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    }).trim();
    const firstPart = cleaned.split(/[。！？!?；;/|｜\n]/)[0]?.trim() ?? '';
    if (!firstPart) continue;
    const chars = [...firstPart];
    return chars.length > maxCodePoints ? chars.slice(0, maxCodePoints).join('') : firstPart;
  }
  return '';
}

/**
 * Extract at most `maxItems` (default 6) short `(日常身份 / 核心性格标签)` repulsion tags
 * from existing character cards so the designer diverges away from existing archetypes
 * without seeing character names, internal IDs, affiliations, or story context.
 */
export function buildCharacterAvoidList(
  characters: readonly Pick<CharacterCard, 'id' | 'name' | 'content'>[],
  options?: { excludeId?: string; maxItems?: number },
): string[] {
  const cap = Math.max(0, Math.min(options?.maxItems ?? MAX_AVOID_LIST_ITEMS, MAX_AVOID_LIST_ITEMS));
  if (cap === 0) return [];

  const excludeId = options?.excludeId?.trim();
  const seen = new Set<string>();
  const tags: string[] = [];

  for (const card of characters) {
    if (card.id === 'protagonist' || (excludeId && card.id === excludeId)) continue;
    const doc = parseMarkdownDocument(card.content ?? '');
    const identitySection = sectionOf(doc, ['日常的身份', '身份与背景', '身份']);
    const personalitySection = sectionOf(doc, ['性格', '性格与处事']);
    const identityTag = compactArchetypeTag(identitySection);
    const personalityTag = compactArchetypeTag(personalitySection);
    const combined = [identityTag, personalityTag].filter(Boolean).join(' / ');
    if (!combined || seen.has(combined)) continue;
    seen.add(combined);
    tags.push(combined);
    if (tags.length >= cap) break;
  }

  return tags;
}

function extractObserverBody(rawMd: string): string {
  const doc = parseMarkdownDocument(rawMd);
  const parts: string[] = [];
  if (doc.preamble.trim()) parts.push(doc.preamble.trim());
  for (const [heading, content] of doc.sections.entries()) {
    const trimmed = content.trim();
    if (trimmed) parts.push(`## ${heading}\n${trimmed}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * Enforce style-free, structured, 4-field character proposals (`PROPOSAL.md`)
 * and reject missing fields, bloated prose, extra plot/backstory sections, or metadata leaks.
 */
export function assertConciseCharacterProposal(record: CharacterProposal): void {
  if (!record.name?.trim()) {
    throw new Error('PROPOSAL.md 缺少人物姓名 (name)。');
  }
  if (!record.gender?.trim()) {
    throw new Error('PROPOSAL.md 缺少人物性别 (gender)。');
  }
  if (!record.ageRange?.trim()) {
    throw new Error('PROPOSAL.md 缺少大致年龄 (ageRange)。');
  }

  assertNoMetadataLeak(record.name, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'PROPOSAL.md 人物姓名 (name)',
  });
  assertNoMetadataLeak(record.gender, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'PROPOSAL.md 性别 (gender)',
  });
  assertNoMetadataLeak(record.ageRange, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'PROPOSAL.md 大致年龄 (ageRange)',
  });

  const body = record.content ?? '';
  if (body.trim()) {
    assertNoMetadataLeak(body, {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      label: 'PROPOSAL.md 正文',
    });

    const doc = parseMarkdownDocument(body);
    if (doc.preamble.trim()) {
      throw new Error(
        'PROPOSAL.md 不得在一级标题下添加导语或剧情背景段落，请仅填写「## 性格」「## 外貌」「## 常穿的打扮」「## 日常的身份」四个章节。',
      );
    }
    for (const [heading, sectionBody] of doc.sections.entries()) {
      if (!ALLOWED_CHARACTER_HEADINGS.has(heading)) {
        throw new Error(
          `PROPOSAL.md 包含未定义的章节「## ${heading}」，仅允许使用「## 性格」「## 外貌」「## 常穿的打扮」「## 日常的身份」四个章节。`,
        );
      }
      validateConciseSection(heading as CharacterProposalSection, sectionBody);
    }
    for (const requiredHeading of CHARACTER_PROPOSAL_SECTIONS) {
      if (!doc.sections.has(requiredHeading)) {
        throw new Error(
          `PROPOSAL.md 缺少必填章节「## ${requiredHeading}」，必须完整包含「## 性格」「## 外貌」「## 常穿的打扮」「## 日常的身份」。`,
        );
      }
    }
  }

  const fields: readonly [CharacterProposalSection, string][] = [
    ['性格', record.personality ?? ''],
    ['外貌', record.appearance ?? ''],
    ['常穿的打扮', record.usualAttire ?? ''],
    ['日常的身份', record.dailyIdentity ?? ''],
  ];

  for (const [sectionLabel, text] of fields) {
    if (text.trim()) {
      assertNoMetadataLeak(text, {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
        label: `PROPOSAL.md 正文（## ${sectionLabel}）`,
      });
    }
    validateConciseSection(sectionLabel, text);
  }

  assertConciseTags(record.explorationKeywords ?? [], {
    label: 'explorationKeywords',
    maxUnits: MAX_CHARACTER_CLAUSE_UNITS,
    targetDisplay: 'PROPOSAL.md frontmatter 的 explorationKeywords',
  });
  for (const kw of record.explorationKeywords ?? []) {
    if (kw.trim()) {
      assertNoMetadataLeak(kw, {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
        label: 'PROPOSAL.md explorationKeywords',
      });
    }
  }

  if (record.rationale?.trim()) {
    assertSingleLineLength(record.rationale, {
      label: 'rationale',
      targetDisplay: 'PROPOSAL.md frontmatter 的 rationale',
      maxUnits: 60,
      forbidRawLineBreaks: true,
    });
    assertNoMetadataLeak(record.rationale, {
      categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
      label: 'PROPOSAL.md rationale',
    });
  }
}

/** `design_character` tool arguments: the objective facts a new character must satisfy. */
export interface CharacterDesignArgs {
  gender: string;
  ageRange: string;
  /** Existing simple subject to deepen into a full character. */
  subjectId?: string;
  constraints?: string;
}

/**
 * Character Designer SubAgent (`tavern-character`).
 * Samples random prototype candidates via `sample_character_prototypes` (5 paths per call,
 * up to 3 calls per session), reads them with `read` (with `bash` disabled), selects ONE
 * concrete prototype, and strictly performs translation, 4-field extraction, and minimal
 * world-setting adaptation into `PROPOSAL.md` without inventing original personas or
 * blending multiple prototypes.
 */
export class CharacterDesignerAgent extends DesignerAgent<CharacterProposal> {
  readonly role = 'character' as const;
  readonly presetId = 'tavern-character';
  override readonly allowBashTool = false;
  readonly sampleTracker = new PrototypeSampleTracker();

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createCharacterPrototypeSamplerTool(this.runtime, this.sampleTracker)];
  }

  override async installPreset(presetCtx: Context): Promise<void> {
    await super.installPreset(presetCtx);
    presetCtx.on('agent/created', ({ agent }) => {
      agent.ctx.tools.guard((exec: any) => {
        if (exec.name !== 'read') return undefined;
        const rawPath =
          typeof exec.arguments?.file_path === 'string'
            ? exec.arguments.file_path
            : typeof exec.arguments?.path === 'string'
              ? exec.arguments.path
              : '';
        if (!rawPath.trim()) return undefined;
        const capsDir = this.runtime().config.personaCapsDirectory;
        if (!capsDir) return undefined;
        const resolvedCaps = path.resolve(capsDir);
        const cwd: string = (this.runtime().ctx as any).workingDirectory?.get?.(agent.session) ?? process.cwd();
        const resolvedTarget = path.resolve(cwd, rawPath);
        const relToCaps = path.relative(resolvedCaps, resolvedTarget);
        const targetsCapsDir =
          relToCaps === '' || (!relToCaps.startsWith('..') && !path.isAbsolute(relToCaps));
        if (targetsCapsDir && !this.sampleTracker.isAllowedPath(agent.session.id, resolvedTarget)) {
          return '禁止自行检索或读取未抽样的角色原型文档，请先调用 sample_character_prototypes 并仅读取工具返回的候选路径。';
        }
        return undefined;
      });
    });
  }

  buildSystemPrompt(): string {
    return [
      '<role>',
      '你是角色原型改编员。你通过随机抽样工具获取候选原型路径，只能从抽样结果中挑选单个具体原型，仅做「翻译、截取、世界观适应」，整理为独立人物卡；严禁自行检索资料库、编写原创人设或拼凑多个原型。',
      '</role>',
      '',
      '<process>',
      `1. 随机抽样并选取单个原型：调用 \`sample_character_prototypes\` 随机抽取 ${PROTOTYPE_SAMPLE_BATCH_SIZE} 个角色文档路径（每次设计最多 ${PROTOTYPE_SAMPLE_MAX_ATTEMPTS} 次调用机会，每次会告知剩余次数）。用 \`read\` 工具阅读候选文档的 \`## Description\` 与 \`### human\` 段落（外貌不足时仅可补充参考 \`Qwen2-VL-72B\`，勿轻信 \`7B\` 推测）。只能从抽样返回的候选中选定 1 个符合性别、大致年龄、已知事实约束且避开避撞清单的原型；若当前批次均不合适且仍有剩余次数，可再次调用 \`sample_character_prototypes\`；若已用完最后一次机会仍无完全契合性别/年龄的候选，则从已抽到的候选中选性格与质感最鲜明的一个做最小必要适配。`,
      '2. 只做三件事：',
      '   - 翻译：把原型的性格、外貌（发色发型/脸型五官/身材肤色）、常穿的打扮、日常的身份自然直译为中文，忠实保留原型原有质感与具体细节，不加 AI 腔修饰、文艺排比或心理升华。',
      '   - 截取：仅截取上述四个维度，直接舍弃原作剧情剧透、复杂背景史、人际恩怨与技能表。',
      '   - 世界观适应：仅当原型的姓名、衣着或日常身份与当前世界观存在时代/设定冲突时，做最小限度的等价替换；不沿用原作角色名与专有名词，不增写原创设定、新反差或当下剧情。',
      '</process>',
      '',
      '<rules>',
      '- 严禁原创与拼凑：全卡内容必须源自所选单个抽样原型（及必要的世界观等价替换与已知事实约束），严禁杂糅多个原型或自行发挥。',
      `- 去文风、词汇优先：每节 2–5 条客观短词条（\`- 维度：词组 / 短句\`），单分句≤${MAX_CHARACTER_CLAUSE_UNITS}字、整句≤${MAX_CHARACTER_SENTENCE_UNITS}字、每节≤100字；禁比喻抒情、台词与心理描写。`,
      '- 零内部信息：正文与 frontmatter 不得出现内部编号、文件名、路径、原作名或系统术语；不修改当前目录外的文件。',
      '</rules>',
      '',
      '<output>',
      '在当前目录写入 `PROPOSAL.md`，frontmatter 单行，正文严格且仅含以下四个二级章节（禁导语、禁表格、禁增删章节）：',
      '```markdown',
      '---',
      'name: 适配世界观的人物姓名',
      'gender: 性别',
      'ageRange: 大致年龄',
      'explorationKeywords: ["原型特征词1","原型特征词2"]',
      'rationale: 一行说明原型截取与世界观等价替换要点',
      '---',
      '',
      '# 人物姓名',
      '',
      '## 性格',
      '',
      '## 外貌',
      '',
      '## 常穿的打扮',
      '',
      '## 日常的身份',
      '',
      '```',
      '</output>',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): CharacterProposal {
    const record = parseCharacterProposal(this.runtime().workspace, gameId, reviewId);
    assertConciseCharacterProposal(record);
    return record;
  }

  toMarkdown(proposal: CharacterProposal): string {
    return [
      `**${proposal.name}**（${proposal.gender}·${proposal.ageRange}）`,
      `#### 性格\n${proposal.personality}`,
      `#### 外貌\n${proposal.appearance}`,
      `#### 常穿的打扮\n${proposal.usualAttire}`,
      `#### 日常的身份\n${proposal.dailyIdentity}`,
    ].join('\n\n');
  }

  protected override validateAgentExecution(agent: Agent): string | undefined {
    const snapshot = (agent.session as { snapshotEvents?: () => readonly unknown[] }).snapshotEvents?.();
    const samplerErr = validateRequiredToolCalls(snapshot, {
      requiredAnyOf: ['sample_character_prototypes'],
      message: '完成人物提案前，必须先调用 sample_character_prototypes 随机抽取候选原型。',
    });
    if (samplerErr) return samplerErr;
    return validateRequiredToolCalls(snapshot, {
      requiredAnyOf: ['read'],
      message: '完成人物提案前，必须使用 read 工具阅读至少一条抽样返回的角色原型文档。',
    });
  }

  private assertPersonaCapsDirectory(): string {
    const dir = this.runtime().config.personaCapsDirectory;
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`角色灵感资料目录不可用：${dir || '(未配置)'}`);
    }
    return dir;
  }

  async design(
    args: CharacterDesignArgs,
    target: DesignTarget,
    revisions: readonly DesignRevision<CharacterProposal>[],
  ): Promise<CharacterProposal> {
    this.assertPersonaCapsDirectory();
    const ws = this.runtime().workspace;
    const cwd = this.resolveCwd(target);

    const observerDocs = ws.readObserverDocs(target.gameId, 'character');
    const summaryBody = extractObserverBody(observerDocs.summaryMd);
    const hypothesesBody = extractObserverBody(observerDocs.hypothesesMd);
    const worldSummary = buildMinimalWorldContext(ws.readWorldMd(target.gameId));

    const avoidList = buildCharacterAvoidList(ws.listCharacters(target.gameId), {
      excludeId: args.subjectId,
    });

    let subjectNote = '';
    if (args.subjectId) {
      const subj = ws.getSubject(target.gameId, args.subjectId);
      const briefFact = compactArchetypeTag(subj.knownFacts, 32);
      subjectNote = [
        '待展开的已有称呼（仅保留既有称呼，不编造绑定当下局势的剧情背景）：',
        `- 称呼：${subj.name}`,
        ...(briefFact ? [`- 既有印象：${briefFact}`] : []),
      ].join('\n');
    }

    const revisionNotes = formatRevisionNotes(revisions, (p) => p.name);

    const prompt = [
      `性别：${args.gender}`,
      `大致年龄：${args.ageRange}`,
      ...(args.constraints ? [`已知事实约束（仅限客观事实）：${args.constraints}`] : []),
      ...(worldSummary
        ? [`世界观摘要（仅用于姓名、衣着与日常身份的等价替换，严禁编造剧情）：\n${worldSummary}`]
        : []),
      ...(subjectNote ? [subjectNote] : []),
      ...(avoidList.length > 0
        ? [
            [
              '避撞原型清单（所选原型需明显区别于以下已有角色的日常身份与核心性格）：',
              ...avoidList.map((tag) => `- ${tag}`),
            ].join('\n'),
          ]
        : []),
      ...(summaryBody ? [`玩家人物偏好摘要（选原型参考）：\n${summaryBody}`] : []),
      ...(hypothesesBody ? [`待验证人物偏好假设（选原型参考）：\n${hypothesesBody}`] : []),
      ...(revisionNotes ? [revisionNotes] : []),
      `请先调用 \`sample_character_prototypes\` 随机抽取 ${PROTOTYPE_SAMPLE_BATCH_SIZE} 个候选原型路径（最多 ${PROTOTYPE_SAMPLE_MAX_ATTEMPTS} 次机会），用 \`read\` 阅读候选文档后只能从中选定 1 个具体原型，仅对该单个原型做「翻译、截取、世界观适应」，严禁原创或拼凑多个原型，再在当前工作目录写入严格包含四个章节的 \`PROPOSAL.md\`。`,
    ].join('\n\n');

    const run = await this.runPreset({
      parent: target.agent,
      label: `角色设计：${args.gender}·${args.ageRange.slice(0, 14)}`,
      cwd,
      prompt,
    });
    this.sampleTracker.clear(run.childSessionId);

    return this.parseProposal(target.gameId, target.reviewId);
  }
}
