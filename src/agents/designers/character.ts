import fs from 'node:fs';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CharacterProposalPublic, ConsultationHistoryItem } from '../../ui/remote.ts';
import { parseMarkdownDocument, type CharacterProposalRecord } from '../workspace.ts';
import { DesignerAgent } from './base.ts';

export const MAX_CHARACTER_CLAUSE_UNITS = 22;
export const MAX_CHARACTER_SENTENCE_UNITS = 35;
export const MAX_CHARACTER_ENUM_ITEM_UNITS = 12;

const ALLOWED_CHARACTER_HEADINGS = new Set([
  '身份与背景',
  '身份',
  '外貌与穿搭',
  '外貌',
  '性格与处事',
  '性格',
  '相关线索与物品',
  '所持信息与器物',
]);

const INTERNAL_FILENAME_PATTERN =
  /\b(?:PROFILE|HYPOTHESES|MEMORY|SUMMARY|DIRECTION|WORLD|PROTAGONIST|OPENING|PROPOSAL|ARCHIVE_DRAFT|CHAPTER|GAME|REVIEW|AGENT)\.md\b|\b(?:events|turns|text-snapshots)\.jsonl\b/i;
const MACHINE_ID_PATTERN =
  /\b(?:evt|hyp|obs|turn|msg|char|subj|scene|setting|ch|rev|game)-[A-Za-z0-9_-]{3,}\b/i;
const HASH_SIGNATURE_PATTERN = /\b(?:sha256|sha1|hash)\s*[:=]\s*[0-9a-f]{6,}\b|\b[0-9a-f]{24,64}\b/i;
const CONFIDENCE_SCORE_PATTERN =
  /(?:置信度|把握度|confidence)\s*[:：=]?\s*(?:\d+(?:\.\d+)?%?)|(?:\b0\.\d{2,}\b|\b\d{1,3}%\b)\s*(?:置信度|把握度|confidence)/i;
const OBSERVER_TERM_PATTERN =
  /\b(?:CharacterObserver|PlotObserver|WorldObserver|SceneObserver|WritingObserver)\b|Observer\s*(?:调度|队列|游标|状态|后台|分析器)/i;
const META_ONTOLOGY_PATTERN = /\b(?:Root|Owner|ownerId|ownerIds)\b|群体意志|神秘意志|主导意志|归属主体/i;

const LIST_ITEM_PREFIX_RE = /^(?:[-*+•]|\d+[.)、])\s+/;
const LEADING_LABEL_RE =
  /^(?:(?:【[^】\n]{1,10}】|\[[^\]\n]{1,10}\])\s*|(?:[*_`]*[^：:，,。！？!?；;/|｜\n]{1,10}[*_`]*)\s*[：:]\s*(?=\S))/;
const TABLE_SEPARATOR_RE = /^\|[\s:|-]+\|$/;

function sanitizeInlineMarkdown(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, 'url')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .trim();
}

function previewSnippet(text: string, maxLen = 28): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

/**
 * Count effective semantic length units for conciseness validation:
 * each CJK/non-ASCII letter counts as 1, while each ASCII identifier/number/word counts as at most 2
 * so Latin names, years, or short codes never cause false positives.
 */
export function countEffectiveUnits(text: string): number {
  const sanitized = sanitizeInlineMarkdown(text);
  let units = 0;
  const withoutAscii = sanitized.replace(/[A-Za-z0-9.-]+/g, (token) => {
    const alnum = token.replace(/[^A-Za-z0-9]/g, '');
    if (alnum.length > 0) {
      units += alnum.length <= 2 ? 1 : 2;
    }
    return ' ';
  });
  const cjkAndLetters = withoutAscii.replace(/[\s\p{P}\p{S}]+/gu, '');
  return units + [...cjkAndLetters].length;
}

function extractLogicalEntries(sectionText: string): string[] {
  const entries: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) entries.push(trimmed);
    current = '';
  };

  for (const rawLine of sectionText.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) {
      flush();
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flush();
      entries.push(headingMatch[1].trim());
      continue;
    }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flush();
      if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
      for (const cell of trimmed.slice(1, -1).split('|')) {
        const cleanCell = cell.trim();
        if (cleanCell) entries.push(cleanCell);
      }
      continue;
    }

    const unquoted = trimmed.replace(/^>\s*/, '');
    if (LIST_ITEM_PREFIX_RE.test(unquoted)) {
      flush();
      current = unquoted.replace(LIST_ITEM_PREFIX_RE, '').trim();
      continue;
    }

    if (LEADING_LABEL_RE.test(unquoted)) {
      flush();
      current = unquoted;
      continue;
    }

    if (current && !/[。！？!?；;]$/.test(current)) {
      const continuesCommaOrDash = /[，,、—-]$/.test(current);
      const bothShortStandalone =
        !continuesCommaOrDash &&
        !/[，,。！？!?]/.test(current) &&
        !/[，,。！？!?]/.test(unquoted) &&
        countEffectiveUnits(current) <= 15 &&
        countEffectiveUnits(unquoted) <= 15;
      if (bothShortStandalone) {
        flush();
        current = unquoted;
      } else {
        const joiner = /[A-Za-z0-9]$/.test(current) && /^[A-Za-z0-9]/.test(unquoted) ? ' ' : '';
        current = `${current}${joiner}${unquoted}`;
      }
    } else {
      flush();
      current = unquoted;
    }
  }

  flush();
  return entries;
}

function validateConciseSection(sectionLabel: string, sectionText: string): void {
  const entries = extractLogicalEntries(sectionText);
  if (entries.length === 0 || countEffectiveUnits(sectionText) === 0) {
    throw new Error(`PROPOSAL.md 的「## ${sectionLabel}」缺少实质内容，请使用直白词汇或短句填写客观设定。`);
  }

  for (const rawEntry of entries) {
    const strippedLabel = rawEntry.replace(LEADING_LABEL_RE, '').trim();
    const cleanedEntry = sanitizeInlineMarkdown(strippedLabel);
    if (!cleanedEntry) continue;

    const fullStopCount = (cleanedEntry.match(/[。！？!?]/g) ?? []).length;
    if (fullStopCount >= 3) {
      throw new Error(
        `PROPOSAL.md 的「## ${sectionLabel}」出现多句连贯段落描写（“${previewSnippet(cleanedEntry)}”）；请改为「- 维度：词组 / 短句」列表或用「/」「；」切分，禁止写成段落。`,
      );
    }

    const statements = cleanedEntry
      .split(/[。！？!?；;|｜/]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const statement of statements) {
      if (statement.includes('、') && !/[，,]/.test(statement)) {
        const enumItems = statement
          .split('、')
          .map((item) => item.trim())
          .filter(Boolean);
        if (
          enumItems.length > 1 &&
          enumItems.every((item) => countEffectiveUnits(item) <= MAX_CHARACTER_ENUM_ITEM_UNITS)
        ) {
          continue;
        }
      }

      const sentenceUnits = countEffectiveUnits(statement);
      if (sentenceUnits > MAX_CHARACTER_SENTENCE_UNITS) {
        throw new Error(
          `PROPOSAL.md 的「## ${sectionLabel}」存在超长句（约 ${sentenceUnits} 字，上限 ${MAX_CHARACTER_SENTENCE_UNITS} 字：“${previewSnippet(statement)}”）；请遵循「能用词汇就用词汇，其次是短句，严禁使用长句描述」，删去修辞渲染并用词组、「/」或「；」拆分。`,
        );
      }

      const commaCount = (statement.match(/[，,]/g) ?? []).length;
      if (commaCount >= 3 && sentenceUnits > 20) {
        throw new Error(
          `PROPOSAL.md 的「## ${sectionLabel}」存在多逗号连绵复句（“${previewSnippet(statement)}”）；请拆分为独立短词条或用「/」「；」分隔，禁止长复句描写。`,
        );
      }

      const clauses = statement
        .split(/[，,、：:（）()——]+/)
        .map((c) => c.trim())
        .filter(Boolean);
      for (const clause of clauses) {
        const clauseUnits = countEffectiveUnits(clause);
        if (clauseUnits > MAX_CHARACTER_CLAUSE_UNITS) {
          throw new Error(
            `PROPOSAL.md 的「## ${sectionLabel}」存在过长修饰分句（约 ${clauseUnits} 字，上限 ${MAX_CHARACTER_CLAUSE_UNITS} 字：“${previewSnippet(clause)}”）；请删去定语堆叠与文学化修饰，优先改用关键词词组或极简短句。`,
          );
        }
      }
    }
  }
}

/**
 * Enforce style-free, structured, keyword/short-clause character proposals (`PROPOSAL.md`)
 * and prevent leaking internal filenames, machine IDs, hashes, or numeric confidence scores.
 */
export function assertConciseCharacterProposal(record: CharacterProposalRecord): void {
  const body = record.content ?? '';
  if (body.trim()) {
    const fileMatch = INTERNAL_FILENAME_PATTERN.exec(body);
    if (fileMatch) {
      throw new Error(`PROPOSAL.md 正文不得包含内部文件名 "${fileMatch[0]}"，请移除所有底层文件名引用。`);
    }
    const idMatch = MACHINE_ID_PATTERN.exec(body);
    if (idMatch) {
      throw new Error(
        `PROPOSAL.md 正文不得暴露内部机器编号 "${idMatch[0]}"（主体 ID 仅可填入 frontmatter 的 affiliations，正文中请使用自然名称）。`,
      );
    }
    const hashMatch = HASH_SIGNATURE_PATTERN.exec(body);
    if (hashMatch) {
      throw new Error(`PROPOSAL.md 正文不得包含哈希或机器签名 "${hashMatch[0]}"。`);
    }
    const confMatch = CONFIDENCE_SCORE_PATTERN.exec(body);
    if (confMatch) {
      throw new Error(`PROPOSAL.md 正文不得包含数值置信度 "${confMatch[0]}"。`);
    }
    const obsMatch = OBSERVER_TERM_PATTERN.exec(body);
    if (obsMatch) {
      throw new Error(`PROPOSAL.md 正文不得包含后台观察器术语 "${obsMatch[0]}"。`);
    }
    const ontoMatch = META_ONTOLOGY_PATTERN.exec(body);
    if (ontoMatch) {
      throw new Error(
        `PROPOSAL.md 正文不得使用 "${ontoMatch[0]}" 等元术语，请直接用具体人物、组织、家户或事物的自然名称写明隶属与来源。`,
      );
    }

    const doc = parseMarkdownDocument(body);
    if (doc.preamble.trim()) {
      validateConciseSection('标题下导语', doc.preamble);
    }
    for (const [heading, sectionBody] of doc.sections.entries()) {
      if (!ALLOWED_CHARACTER_HEADINGS.has(heading)) {
        throw new Error(
          `PROPOSAL.md 包含未定义的章节「## ${heading}」，仅允许使用「## 身份与背景」「## 外貌与穿搭」「## 性格与处事」及可选的「## 相关线索与物品」。`,
        );
      }
      if (sectionBody.trim()) {
        validateConciseSection(heading, sectionBody);
      }
    }
  }

  validateConciseSection('身份与背景', record.identity);
  validateConciseSection('外貌与穿搭', record.appearance);
  validateConciseSection('性格与处事', record.personality);
  if (record.heldItemsAndInfo?.trim()) {
    validateConciseSection('相关线索与物品', record.heldItemsAndInfo);
  }

  for (const [fieldName, list] of [
    ['candidateKeywords', record.candidateKeywords],
    ['explorationKeywords', record.explorationKeywords],
  ] as const) {
    for (const kw of list) {
      if (countEffectiveUnits(kw) > MAX_CHARACTER_CLAUSE_UNITS) {
        throw new Error(
          `PROPOSAL.md frontmatter 的 ${fieldName} 仅允许填写简短特征词（“${previewSnippet(kw)}”过长）。`,
        );
      }
    }
  }
}

export interface CharacterGenerationInput {
  reviewId: string;
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  worldContext: string;
  roleInStory: string;
  subjectId?: string;
  constraints?: string;
  history?: ConsultationHistoryItem[];
  latestPreference?: string;
  signal?: AbortSignal;
}

/**
 * Character Designer SubAgent (`tarven-character`).
 * Searches `personaCapsDirectory` (`AniGamePersonaCaps`) via `bash` for abstract inspiration
 * and writes a style-free, keyword/short-clause `PROPOSAL.md` inside its staging `cwd`.
 */
export class CharacterDesignerAgent extends DesignerAgent<CharacterProposalPublic, CharacterProposalRecord> {
  readonly role = 'character' as const;
  readonly presetId = 'tarven-character';

  buildSystemPrompt(): string {
    return [
      '你是原创人物设定设计师。你的职责是结合当前故事情境、已知事实约束与玩家的人物偏好，从灵感资料库检索抽象特征，产出直白、简短、结构化的人物客观设定底稿。',
      '',
      '【核心产出规范：去文风、词汇优先、严禁长句】',
      '你的产出仅作为客观事实底稿供后续叙事参考，绝不能夹带任何个人行文风格或文学色彩反向引导故事正文：',
      '1. 直白、简短、结构化：去文风、去修辞、去文学化渲染，只陈述客观设定事实、因果、关系与主体隶属。严禁使用比喻、抒情铺陈、环境烘托、小说式外貌/神态特写、心理独白或台词片段。',
      '2. 表达粒度优先级——能用词汇就用词汇，其次是短句，严禁使用长句描述：',
      '   - 优先使用关键词词组、短词条，以无序列表（「- 维度：词组 / 短词条」）、「/」、「、」或「；」组织信息。',
      `   - 仅在纯词汇无法独立表意时使用极简客观短句（单分句不超过 ${MAX_CHARACTER_CLAUSE_UNITS} 字，整句不超过 ${MAX_CHARACTER_SENTENCE_UNITS} 字；严禁连缀多个逗号形成连绵复句，严禁写成多句连贯段落）。`,
      '3. 显式记录人物与事物归属：',
      '   - 人物的组织隶属、家户/雇佣依附、与在场人物的直接关系，以及随身物品的持有人、所知线索的具体消息来源（具体的人、店铺、公会、官署、自然现象等），都必须用自然名称直白写明（无组织隶属时注明「独立从业」等客观状态），严禁写成无主传闻或空泛悬念。',
      '   - 若人物确实隶属当前已登记主体目录中的对象，在 frontmatter `affiliations` 填写对应 ID，否则保持空数组 `[]`；正文中只写自然名称，严禁暴露任何内部文件名、内部机器编号（如 `subj-...`、`char-...`）、置信度数值或哈希签名。',
      '',
      '【工作流程与输出模板】',
      '1. 先使用 bash 工具在指定的角色灵感资料目录中进行针对性检索（例如使用 rg 或 grep -rnE 配合管道与 head 抽样筛选，切勿一次性倾倒整个目录）。若目录中区分数据来源，优先参考 human，其次 anonymized，最后 Qwen。',
      '2. 仅从资料中提炼职业习惯、穿搭部件、性情反差等抽象特征词，转化为直白词条；严禁照搬资料人物的姓名、原作专有名词、原作世界观，更严禁摘抄或仿写资料中的文学化原句。已知故事事实始终优先于外部灵感。',
      '3. 不预设长线成长剧本、命运安排或后期伏笔；只记录当下客观的身份归属、外貌特征词与日常处事特点。',
      '4. 在当前工作目录直接写入 `PROPOSAL.md`，严格遵循以下章节与词条结构（不要增设其他二级章节，不要在一级标题下写导语段落，禁止使用 Markdown 表格，frontmatter 各字段保持单行）：',
      '```markdown',
      '---',
      'name: 人物姓名',
      'gender: 性别',
      'affiliations: []',
      'candidateKeywords: ["已融合特征词"]',
      'explorationKeywords: ["本次温和试探的新特征词"]',
      'rationale: 特征取舍单行短词条',
      '---',
      '',
      '# 人物姓名',
      '',
      '## 身份与背景',
      '',
      '- 当下身份：职业定位 / 日常职责词组',
      '- 来历与隶属：出身简况；所属组织或东家名称（无则写独立从业）',
      '- 当前处境：出场缘由；与在场人物的直接关系',
      '',
      '## 外貌与穿搭',
      '',
      '- 体态面貌：年龄段 / 身形 / 面部辨识特征词',
      '- 衣着配饰：常服部件 / 材质色系 / 职业痕迹词组',
      '',
      '## 性格与处事',
      '',
      '- 性情底色：核心性格词 / 反差特征词',
      '- 言行分寸：说话习惯词组；待人边界与做事方式短句',
      '',
      '## 相关线索与物品',
      '',
      '- 随身物品：器物名称（持有人 / 日常用途）',
      '- 知晓情况：已知具体事实（具体消息来源）',
      '```',
      '5. 若无特定随身物品或已知情况，直接省略「## 相关线索与物品」整节。不要修改当前目录以外的任何文件。',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): CharacterProposalRecord {
    const record = this.runtime().workspace.parseCharacterProposal(gameId, reviewId);
    assertConciseCharacterProposal(record);
    return record;
  }

  toPublicProposal(record: CharacterProposalRecord): CharacterProposalPublic {
    return {
      name: record.name,
      gender: record.gender,
      identity: record.identity,
      appearance: record.appearance,
      personality: record.personality,
      ...(record.heldItemsAndInfo ? { heldItemsAndInfo: record.heldItemsAndInfo } : {}),
      affiliations: record.affiliations,
      content: record.content,
    };
  }

  protected override validateAgentExecution(agent: Agent): string | undefined {
    const snapshot = (agent.session as any).snapshotEvents?.();
    if (!Array.isArray(snapshot) || snapshot.length === 0) return undefined;
    const toolCalls = snapshot.filter((e: any) => e.type === 'tool/call');
    const hasBashCall = toolCalls.some((e: any) => e.data?.name === 'bash');
    if (!hasBashCall) {
      return '完成人物提案前，必须先使用 bash 工具在灵感资料目录中执行至少一次针对性检索。';
    }
    return undefined;
  }

  private assertPersonaCapsDirectory(): string {
    const dir = this.runtime().config.personaCapsDirectory;
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`角色灵感资料目录不可用：${dir || '(未配置)'}`);
    }
    return dir;
  }

  async generateProposal(input: CharacterGenerationInput): Promise<CharacterProposalRecord> {
    const capsDir = this.assertPersonaCapsDirectory();
    const host = this.runtime();
    const ws = host.workspace;
    const cwd = this.resolveCwd({ gameId: input.gameId, reviewId: input.reviewId });

    const observerDocs = ws.readObserverDocs(input.gameId, 'character');
    const existingSubjects = ws.listSubjects(input.gameId).filter((s) => s.id !== 'protagonist');
    let subjectSection = '';
    if (input.subjectId) {
      const subj = ws.getSubject(input.gameId, input.subjectId);
      const pastEvents = ws.listArchivedEvents(input.gameId, { subjectId: input.subjectId });
      subjectSection = [
        '待展开的已有简单主体（必须保留并承接其已知事实，整理为词汇或短句词条；正文中切勿写入内部 ID）：',
        `- 既有记录 ID（仅供内部核对）: ${subj.id}`,
        `- 称呼: ${subj.name}`,
        `- 已知信息: ${subj.knownFacts}`,
        ...(subj.heldItemsAndInfo ? [`- 相关线索与物品: ${subj.heldItemsAndInfo}`] : []),
        ...(pastEvents.length > 0
          ? [`- 既往事迹:\n${pastEvents.map((e) => `  * ${e.text}`).join('\n')}`]
          : []),
      ].join('\n');
    }

    const revisionNotes =
      input.history && input.history.length > 0
        ? [
            '此前候选版本与玩家调整意见：',
            ...input.history.map(
              (h) =>
                `- 第 ${h.version} 版（${(h.output as CharacterProposalPublic).name}）${h.preference ? `｜玩家意见：${h.preference}` : ''}`,
            ),
            ...(input.latestPreference ? [`本次最新修改要求：${input.latestPreference}`] : []),
          ].join('\n')
        : input.latestPreference
          ? `玩家修改要求：${input.latestPreference}`
          : '';

    const prompt = [
      `角色灵感资料库只读路径：${capsDir}`,
      `当前故事情境：${input.worldContext}`,
      `人物定位与出场缘由：${input.roleInStory}`,
      ...(input.constraints?.trim() ? [`事实约束：${input.constraints.trim()}`] : []),
      ...(subjectSection ? [subjectSection] : []),
      `当前故事已登记其他主体目录（供 affiliations 按需引用已有 ID）：${JSON.stringify(
        existingSubjects.map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
      )}`,
      `玩家人物偏好摘要：\n${observerDocs.summaryMd.trim()}`,
      `待验证人物偏好假设：\n${observerDocs.hypothesesMd.trim()}`,
      ...(revisionNotes ? [revisionNotes] : []),
      '请先在灵感资料库检索参考素材，再在当前工作目录写入去文风、结构化的 `PROPOSAL.md`（严格遵守「直白、简短、结构化：能用词汇就用词汇，其次是短句，严禁使用长句描述」，显式写明隶属与物品线索来源，不添加任何文学修辞）。',
    ].join('\n\n');

    await this.runOneShotSubagent({
      parentSessionId: input.parentSessionId,
      namePrefix: 'character',
      label: `角色设计：${input.roleInStory.slice(0, 18)}`,
      cwd,
      prompt,
      signal: input.signal,
    });

    return this.parseProposal(input.gameId, input.reviewId);
  }
}
