import { assertNoIssues, type ValidationIssue } from './types.ts';

export const MAX_CHARACTER_CLAUSE_UNITS = 22;
export const MAX_CHARACTER_SENTENCE_UNITS = 35;
export const MAX_CHARACTER_ENUM_ITEM_UNITS = 12;

export const MAX_SCENE_CLAUSE_UNITS = 20;
export const MAX_SCENE_SENTENCE_UNITS = 30;
export const MAX_SCENE_COMMA_CLAUSES = 3;

export const DEFAULT_PROPORTIONAL_RATIO = 0.2;
export const DEFAULT_MIN_PROPORTIONAL_UNITS = 30;

export const DEFAULT_SPEAKER_PREFIX_PATTERN =
  /^\s*(?:【(?:玩家|叙述|叙事)】|\[(?:玩家|叙述|叙事)\])\s*/;

export type ConcisenessIssueCode =
  | 'empty_content'
  | 'multiline_not_allowed'
  | 'too_short'
  | 'too_long'
  | 'paragraph_prose'
  | 'sentence_too_long'
  | 'too_many_commas'
  | 'long_enum_chain'
  | 'clause_too_long'
  | 'tag_too_long'
  | 'proportional_cap_exceeded';

export type LengthMetric = 'effective_units' | 'non_whitespace' | 'code_points';

const LIST_ITEM_PREFIX_RE = /^(?:[-+•]\s*|\*\s+|\d+[.)、]\s*)/;
const TABLE_SEPARATOR_RE = /^\|?(?:\s*:?-{2,}:?\s*[|｜])+\s*:?-{2,}:?\s*[|｜]?$/;
const HORIZONTAL_RULE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;

/**
 * Strip inline Markdown formatting, converting `[label](url)` to `label` and raw URLs to `url`.
 */
export function sanitizeInlineMarkdown(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, 'url')
    .replace(/[*_`~]+/g, '')
    .trim();
}

/**
 * Compact single-line snippet for actionable validation messages.
 */
export function previewSnippet(raw: string, maxLen = 28): string {
  const compact = normalizeSingleLine(raw);
  const codePoints = [...compact];
  return codePoints.length > maxLen ? `${codePoints.slice(0, maxLen).join('')}…` : compact;
}

/**
 * Count effective semantic length units for conciseness validation:
 * - Each CJK / non-ASCII letter counts as 1;
 * - URLs count as 2 (`sanitizeInlineMarkdown` folds `https://...` -> `url`);
 * - Each ASCII word / identifier / number token counts as 1 (<=2 alnum chars) or 2 (>2 alnum chars);
 * - Whitespace, punctuation, and symbols count as 0.
 */
export function countEffectiveUnits(text: string): number {
  if (!text) return 0;
  const sanitized = sanitizeInlineMarkdown(text);
  if (!sanitized) return 0;

  let units = 0;
  const withoutAscii = sanitized.replace(/[A-Za-z0-9_.:@#-]+/g, (token) => {
    const alnum = token.replace(/[^A-Za-z0-9]/g, '');
    if (alnum.length > 0) {
      units += alnum.length <= 2 ? 1 : 2;
    }
    return ' ';
  });
  const cjkAndLetters = withoutAscii.replace(/[\s\p{P}\p{S}]+/gu, '');
  return units + [...cjkAndLetters].length;
}

/**
 * Count non-whitespace Unicode code points.
 */
export function countNonWhitespaceChars(text: string): number {
  if (!text) return 0;
  return [...text.replace(/\s+/g, '')].length;
}

function measureByMetric(text: string, metric: LengthMetric = 'effective_units'): number {
  if (metric === 'non_whitespace') return countNonWhitespaceChars(text);
  if (metric === 'code_points') return [...text].length;
  return countEffectiveUnits(text);
}

/**
 * Collapse all runs of whitespace (including `\r`, `\n`, `\t`) into a single space and trim.
 * Nullish or non-string inputs safely normalize to `''`.
 */
export function normalizeSingleLine(raw: string | undefined | null): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim();
}

export interface SingleLineLengthOptions {
  label: string;
  targetDisplay?: string;
  allowEmpty?: boolean;
  minUnits?: number;
  maxUnits?: number;
  forbidRawLineBreaks?: boolean;
  metric?: LengthMetric;
}

export function validateSingleLineLength(
  raw: string | undefined | null,
  options: SingleLineLengthOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const target = options.targetDisplay ?? `「${options.label}」`;
  const rawStr = typeof raw === 'string' ? raw : '';

  if (options.forbidRawLineBreaks && /[\r\n]/.test(rawStr)) {
    issues.push({
      purpose: 'conciseness',
      code: 'multiline_not_allowed',
      label: options.label,
      message: `${target}必须保持单行表述，不得包含换行符。`,
    });
  }

  const normalized = normalizeSingleLine(rawStr);
  if (!normalized) {
    if (options.allowEmpty === false) {
      issues.push({
        purpose: 'conciseness',
        code: 'empty_content',
        label: options.label,
        message: `${target}不能为空。`,
      });
    }
    return issues;
  }

  const metric = options.metric ?? 'effective_units';
  const units = measureByMetric(normalized, metric);

  if (options.minUnits !== undefined && units < options.minUnits) {
    issues.push({
      purpose: 'conciseness',
      code: 'too_short',
      label: options.label,
      message: `${target}内容过短（当前约 ${units} 字，至少需要 ${options.minUnits} 字）。`,
    });
  }

  if (options.maxUnits !== undefined && units > options.maxUnits) {
    issues.push({
      purpose: 'conciseness',
      code: 'too_long',
      label: options.label,
      message: `${target}过长（当前约 ${units} 字，上限 ${options.maxUnits} 字：“${previewSnippet(normalized)}”）。`,
    });
  }

  return issues;
}

export function assertSingleLineLength(
  raw: string | undefined | null,
  options: SingleLineLengthOptions,
): string {
  assertNoIssues(validateSingleLineLength(raw, options));
  return normalizeSingleLine(raw);
}

// ── Parameterized Style-Free Prose / Entry Granularity Validator ─────────────

export interface ConcisenessPolicy {
  /** Section or field name, e.g. `"身份与背景"` or `"空间结构 (## 空间结构)"`. */
  label: string;
  /** Optional formatted prefix for error messages, e.g. `PROPOSAL.md 的「## 身份与背景」`. */
  targetDisplay?: string;
  /** Whether blank / zero-unit content is allowed. Default: `false`. */
  allowEmpty?: boolean;
  /** Merge wrapped soft line breaks into logical entries before sentence splitting. Default: `true`. */
  mergeSoftLineBreaks?: boolean;
  /** Maximum effective units per atomic clause or list item. Default: `22`. */
  maxClauseUnits?: number;
  /** Maximum effective units per statement/sentence. Default: `35`. */
  maxSentenceUnits?: number;
  /** Maximum comma-separated clauses allowed in a single statement. Default: `3`. */
  maxCommaClauses?: number;
  /**
   * Minimum effective units of a statement before `maxCommaClauses` triggers.
   * E.g. `20` requires `sentenceUnits > 20`; `0` triggers unconditionally. Default: `0`.
   */
  commaClauseMinSentenceUnits?: number;
  /**
   * Maximum sentence-ending full stops (`。！？!?`) allowed in one logical entry before flagging paragraph prose.
   * Omit to disable.
   */
  maxFullStopsPerEntry?: number;
  /**
   * Maximum effective units per `、` item for a short-keyword enumeration to be exempted from `maxSentenceUnits`.
   * Default: `12`.
   */
  shortEnumItemMaxUnits?: number;
  /**
   * Effective-unit threshold above which an enum item counts toward anti-bypass `long_enum_chain` detection.
   * Omit to disable explicit `long_enum_chain` errors (falling back to `maxSentenceUnits`).
   */
  longEnumClauseThresholdUnits?: number;
  /**
   * Maximum number of >`longEnumClauseThresholdUnits` items allowed in one clause when total exceeds `maxSentenceUnits`.
   * Default: `1` (rejects `>= 2` chained long enum clauses).
   */
  maxLongEnumCount?: number;
  /** Split spatial path arrows (`→`, `←`, `↔`, `->`, `<-`, `<->`, `=>`) as enumeration steps. Default: `false`. */
  splitArrows?: boolean;
  /** Treat `/` as a top-level statement delimiter (`true`) instead of an intra-clause enum delimiter (`false`). Default: `true`. */
  slashSplitsStatements?: boolean;
  /** Split parenthetical/colon/em-dash sub-clauses (`：:（）()——`) when checking `maxClauseUnits`. Default: `true`. */
  splitSubClauses?: boolean;
  /** Maximum effective units of a leading `维度：` key prefix stripped before measuring value clauses. Default: `12`. */
  maxLeadingLabelUnits?: number;
  /** Return immediately upon encountering the first issue. Default: `false`. */
  stopOnFirstIssue?: boolean;
}

export function characterSectionConcisenessPolicy(
  sectionLabel: string,
  overrides?: Partial<ConcisenessPolicy>,
): ConcisenessPolicy {
  return {
    label: sectionLabel,
    targetDisplay: `PROPOSAL.md 的「## ${sectionLabel}」`,
    allowEmpty: false,
    mergeSoftLineBreaks: true,
    maxClauseUnits: MAX_CHARACTER_CLAUSE_UNITS,
    maxSentenceUnits: MAX_CHARACTER_SENTENCE_UNITS,
    maxCommaClauses: 3,
    commaClauseMinSentenceUnits: 20,
    maxFullStopsPerEntry: 2,
    shortEnumItemMaxUnits: MAX_CHARACTER_ENUM_ITEM_UNITS,
    splitArrows: false,
    slashSplitsStatements: true,
    splitSubClauses: true,
    maxLeadingLabelUnits: 10,
    ...overrides,
  };
}

export function sceneFieldConcisenessPolicy(
  fieldLabel: string,
  overrides?: Partial<ConcisenessPolicy>,
): ConcisenessPolicy {
  return {
    label: fieldLabel,
    targetDisplay: `场景提案「${fieldLabel}」`,
    allowEmpty: true,
    mergeSoftLineBreaks: false,
    maxClauseUnits: MAX_SCENE_CLAUSE_UNITS,
    maxSentenceUnits: MAX_SCENE_SENTENCE_UNITS,
    maxCommaClauses: MAX_SCENE_COMMA_CLAUSES,
    commaClauseMinSentenceUnits: 0,
    shortEnumItemMaxUnits: 10,
    longEnumClauseThresholdUnits: 10,
    maxLongEnumCount: 1,
    splitArrows: true,
    slashSplitsStatements: false,
    splitSubClauses: false,
    maxLeadingLabelUnits: 12,
    ...overrides,
  };
}

function hasLeadingLabel(raw: string, maxUnits: number): boolean {
  if (maxUnits <= 0) return false;
  return stripLeadingLabel(raw, maxUnits) !== raw.trim();
}

function stripLeadingLabel(raw: string, maxUnits: number): string {
  const trimmed = raw.trim();
  if (!trimmed || maxUnits <= 0) return trimmed;

  const bracketMatch = /^(?:【([^】\n]{1,16})】|\[([^\]\n]{1,16})\])\s*(\S[\s\S]*)$/.exec(trimmed);
  if (bracketMatch) {
    const labelText = bracketMatch[1] ?? bracketMatch[2] ?? '';
    if (countEffectiveUnits(labelText) <= maxUnits) {
      return bracketMatch[3]!.trim();
    }
  }

  const colonMatch =
    /^([*_`]*[^：:，,。！？!?；;、/|｜→←↔\n]{1,20}[*_`]*)\s*[：:](?!\/)\s*(\S[\s\S]*)$/.exec(
      trimmed,
    );
  if (colonMatch && countEffectiveUnits(colonMatch[1]!) <= maxUnits) {
    return colonMatch[2]!.trim();
  }

  return trimmed;
}

export function extractLogicalEntries(
  text: string,
  options?: { mergeSoftLineBreaks?: boolean; maxLeadingLabelUnits?: number },
): string[] {
  const mergeSoft = options?.mergeSoftLineBreaks ?? true;
  const maxLabelUnits = options?.maxLeadingLabelUnits ?? 12;
  const entries: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) entries.push(trimmed);
    current = '';
  };

  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith('```') ||
      HORIZONTAL_RULE_RE.test(trimmed) ||
      TABLE_SEPARATOR_RE.test(trimmed)
    ) {
      flush();
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flush();
      const headingText = headingMatch[1]!.trim();
      if (headingText) entries.push(headingText);
      continue;
    }

    const isTableRow =
      (trimmed.startsWith('|') && trimmed.endsWith('|')) ||
      (!mergeSoft && /[|｜]/.test(trimmed));
    if (isTableRow) {
      flush();
      const rawSlice =
        trimmed.startsWith('|') && trimmed.endsWith('|') ? trimmed.slice(1, -1) : trimmed;
      for (const cell of rawSlice.split(/[|｜]/)) {
        const cleanCell = cell
          .trim()
          .replace(/^#{1,6}\s+/, '')
          .replace(LIST_ITEM_PREFIX_RE, '')
          .trim();
        if (cleanCell) entries.push(cleanCell);
      }
      continue;
    }

    const unquoted = trimmed.replace(/^>\s*/, '');
    if (LIST_ITEM_PREFIX_RE.test(unquoted)) {
      flush();
      const itemBody = unquoted.replace(LIST_ITEM_PREFIX_RE, '').trim();
      if (mergeSoft) {
        current = itemBody;
      } else if (itemBody) {
        entries.push(itemBody);
      }
      continue;
    }

    if (!mergeSoft) {
      entries.push(unquoted);
      continue;
    }

    if (hasLeadingLabel(unquoted, maxLabelUnits)) {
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
        const joiner =
          /[A-Za-z0-9]$/.test(current) && /^[A-Za-z0-9]/.test(unquoted) ? ' ' : '';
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

function buildEnumDelimiterRegex(options: {
  splitArrows: boolean;
  includeSlash: boolean;
}): RegExp {
  if (options.splitArrows && options.includeSlash) {
    return /(?:[、/→←↔]+|<->|->|<-|=>)/;
  }
  if (options.splitArrows) {
    return /(?:[、→←↔]+|<->|->|<-|=>)/;
  }
  if (options.includeSlash) {
    return /[、/]+/;
  }
  return /、+/;
}

export function validateConciseProse(
  text: string,
  policy: ConcisenessPolicy,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const target = policy.targetDisplay ?? `「${policy.label}」`;
  const allowEmpty = policy.allowEmpty ?? false;
  const mergeSoftLineBreaks = policy.mergeSoftLineBreaks ?? true;
  const maxClauseUnits = policy.maxClauseUnits ?? MAX_CHARACTER_CLAUSE_UNITS;
  const maxSentenceUnits = policy.maxSentenceUnits ?? MAX_CHARACTER_SENTENCE_UNITS;
  const maxCommaClauses = policy.maxCommaClauses ?? 3;
  const commaClauseMinSentenceUnits = policy.commaClauseMinSentenceUnits ?? 0;
  const maxFullStopsPerEntry = policy.maxFullStopsPerEntry;
  const shortEnumItemMaxUnits = policy.shortEnumItemMaxUnits ?? MAX_CHARACTER_ENUM_ITEM_UNITS;
  const longEnumClauseThresholdUnits = policy.longEnumClauseThresholdUnits;
  const maxLongEnumCount = policy.maxLongEnumCount ?? 1;
  const splitArrows = policy.splitArrows ?? false;
  const slashSplitsStatements = policy.slashSplitsStatements ?? true;
  const splitSubClauses = policy.splitSubClauses ?? true;
  const maxLeadingLabelUnits = policy.maxLeadingLabelUnits ?? 12;

  const entries = extractLogicalEntries(text, {
    mergeSoftLineBreaks,
    maxLeadingLabelUnits,
  });

  if (entries.length === 0 || countEffectiveUnits(text) === 0) {
    if (!allowEmpty) {
      issues.push({
        purpose: 'conciseness',
        code: 'empty_content',
        label: policy.label,
        message: `${target}缺少实质内容，请使用直白词汇或短句填写客观设定。`,
      });
    }
    return issues;
  }

  const statementDelimiterRe = slashSplitsStatements
    ? /[。！？!?；;|｜/]+/
    : /[。！？!?；;|｜]+/;
  const enumDelimiterRe = buildEnumDelimiterRegex({
    splitArrows,
    includeSlash: !slashSplitsStatements,
  });

  for (const rawEntry of entries) {
    const strippedEntry = stripLeadingLabel(rawEntry, maxLeadingLabelUnits);
    const cleanedEntry = sanitizeInlineMarkdown(strippedEntry);
    if (!cleanedEntry) continue;

    if (maxFullStopsPerEntry !== undefined) {
      const fullStopCount = (cleanedEntry.match(/[。！？!?]/g) ?? []).length;
      if (fullStopCount > maxFullStopsPerEntry) {
        issues.push({
          purpose: 'conciseness',
          code: 'paragraph_prose',
          label: policy.label,
          message: `${target}出现多句连贯段落描写（“${previewSnippet(cleanedEntry)}”）；请改为「- 维度：词组 / 短句」列表或用「/」「；」切分，禁止写成段落。`,
        });
        if (policy.stopOnFirstIssue) return issues;
        continue;
      }
    }

    const statements = cleanedEntry
      .split(statementDelimiterRe)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const rawStatement of statements) {
      const statement = stripLeadingLabel(rawStatement, maxLeadingLabelUnits);
      if (!statement) continue;

      const rawSentenceUnits = countEffectiveUnits(statement);
      if (rawSentenceUnits === 0) continue;

      const commaClauses = statement
        .split(/[，,]+/)
        .map((c) => c.trim())
        .filter(Boolean);

      if (
        commaClauses.length > maxCommaClauses &&
        rawSentenceUnits > commaClauseMinSentenceUnits
      ) {
        issues.push({
          purpose: 'conciseness',
          code: 'too_many_commas',
          label: policy.label,
          message: `${target}存在连续逗号长句 / 多逗号连绵复句（“${previewSnippet(rawStatement)}”，含 ${commaClauses.length} 个逗号分句，上限 ${maxCommaClauses} 个）；请遵循「能用词汇就用词汇，其次是短句，严禁使用长句描述」，改为顿号「、」词组罗列或用「/」「；」拆分为独立短词条。`,
        });
        if (policy.stopOnFirstIssue) return issues;
        continue;
      }

      let effectiveSentenceUnits = 0;
      let statementFailed = false;

      for (const clause of commaClauses) {
        const enumItems = clause
          .split(enumDelimiterRe)
          .map((item) => item.trim())
          .filter(Boolean);

        let maxItemUnits = 0;
        let totalEnumUnits = 0;
        let longEnumCount = 0;
        let allShortEnumItems = enumItems.length > 1;

        for (const item of enumItems) {
          const subClauses = splitSubClauses
            ? item
                .split(/[：:（）()——]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [item];

          for (const sub of subClauses) {
            const subUnits = countEffectiveUnits(sub);
            if (subUnits > maxClauseUnits) {
              issues.push({
                purpose: 'conciseness',
                code: 'clause_too_long',
                label: policy.label,
                message: `${target}单分句或词条过长 / 存在过长修饰分句（约 ${subUnits} 字，上限 ${maxClauseUnits} 字：“${previewSnippet(sub)}”）；请遵循「能用词汇就用词汇，其次是短句，严禁使用长句描述」，删去定语堆叠与文学化修饰，优先改用关键词词组或极简短句。`,
              });
              if (policy.stopOnFirstIssue) return issues;
              statementFailed = true;
            }
          }

          const itemUnits = countEffectiveUnits(item);
          if (itemUnits > maxItemUnits) maxItemUnits = itemUnits;
          totalEnumUnits += itemUnits;
          if (itemUnits > shortEnumItemMaxUnits) {
            allShortEnumItems = false;
          }
          if (
            longEnumClauseThresholdUnits !== undefined &&
            itemUnits > longEnumClauseThresholdUnits
          ) {
            longEnumCount += 1;
          }
        }

        if (
          !statementFailed &&
          longEnumClauseThresholdUnits !== undefined &&
          longEnumCount > maxLongEnumCount &&
          totalEnumUnits > maxSentenceUnits
        ) {
          issues.push({
            purpose: 'conciseness',
            code: 'long_enum_chain',
            label: policy.label,
            message: `${target}使用顿号串联了多个较长分句（“${previewSnippet(clause)}”）；请改为简短名词词组或拆分为独立列表项，严禁变相撰写长句描述。`,
          });
          if (policy.stopOnFirstIssue) return issues;
          statementFailed = true;
        }

        if (enumItems.length > 1) {
          if (longEnumClauseThresholdUnits !== undefined) {
            effectiveSentenceUnits +=
              longEnumCount > maxLongEnumCount ? totalEnumUnits : maxItemUnits;
          } else {
            effectiveSentenceUnits += allShortEnumItems ? maxItemUnits : totalEnumUnits;
          }
        } else {
          effectiveSentenceUnits += totalEnumUnits;
        }
      }

      if (!statementFailed && effectiveSentenceUnits > maxSentenceUnits) {
        issues.push({
          purpose: 'conciseness',
          code: 'sentence_too_long',
          label: policy.label,
          message: `${target}单句过长 / 存在超长句（约 ${effectiveSentenceUnits} 字，上限 ${maxSentenceUnits} 字：“${previewSnippet(rawStatement)}”）；请遵循「能用词汇就用词汇，其次是短句，严禁使用长句描述」，删去修辞渲染并用词组、「/」或「；」拆分。`,
        });
        if (policy.stopOnFirstIssue) return issues;
      }
    }
  }

  return issues;
}

export function assertConciseProse(text: string, policy: ConcisenessPolicy): void {
  assertNoIssues(validateConciseProse(text, { ...policy, stopOnFirstIssue: true }));
}

// ── Concise Short Tag List Validation ────────────────────────────────────────

export interface ConciseTagsOptions {
  label: string;
  maxUnits: number;
  targetDisplay?: string;
  forbidLineBreaks?: boolean;
}

export function validateConciseTags(
  items: readonly string[],
  options: ConciseTagsOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const target = options.targetDisplay ?? options.label;
  const forbidLineBreaks = options.forbidLineBreaks ?? true;

  for (const item of items) {
    if (forbidLineBreaks && /[\r\n]/.test(item)) {
      issues.push({
        purpose: 'conciseness',
        code: 'multiline_not_allowed',
        label: options.label,
        message: `${target} 仅允许填写单行简短特征词（“${previewSnippet(item)}”包含换行）。`,
      });
      continue;
    }

    const units = countEffectiveUnits(item);
    if (units > options.maxUnits) {
      issues.push({
        purpose: 'conciseness',
        code: 'tag_too_long',
        label: options.label,
        message: `${target} 仅允许填写简短特征词（“${previewSnippet(item)}”过长）。`,
      });
    }
  }

  return issues;
}

export function assertConciseTags(items: readonly string[], options: ConciseTagsOptions): void {
  assertNoIssues(validateConciseTags(items, options));
}

// ── Source-Proportional Compression Validation ───────────────────────────────

export function stripSourceSpeakerPrefix(
  line: string,
  pattern: RegExp = DEFAULT_SPEAKER_PREFIX_PATTERN,
): string {
  return line.replace(pattern, '');
}

export function measureSourceUnits(
  source: string | readonly string[],
  options?: {
    stripSpeakerPrefix?: boolean | RegExp;
    metric?: LengthMetric;
  },
): number {
  const lines = typeof source === 'string' ? source.replace(/\r\n/g, '\n').split('\n') : source;
  const stripOpt = options?.stripSpeakerPrefix ?? true;
  const prefixPattern =
    stripOpt instanceof RegExp
      ? stripOpt
      : stripOpt
        ? DEFAULT_SPEAKER_PREFIX_PATTERN
        : null;
  const metric = options?.metric ?? 'non_whitespace';

  let total = 0;
  for (const rawLine of lines) {
    const cleaned = prefixPattern ? stripSourceSpeakerPrefix(rawLine, prefixPattern) : rawLine;
    total += measureByMetric(cleaned, metric);
  }
  return total;
}

export function computeProportionalCap(
  sourceUnits: number,
  options?: { ratio?: number; minUnits?: number },
): number {
  const ratio = options?.ratio ?? DEFAULT_PROPORTIONAL_RATIO;
  const minUnits = options?.minUnits ?? DEFAULT_MIN_PROPORTIONAL_UNITS;
  const safeSource = Math.max(0, sourceUnits);
  const scaled = Math.floor(Number((safeSource * ratio).toPrecision(12)));
  return Math.max(minUnits, scaled);
}

export interface ProportionalLengthOptions {
  /** Subject label in error messages, e.g. `"事件 evt-1"`. */
  label?: string;
  /** Pre-computed source unit count; if omitted, `source` is measured. */
  sourceUnits?: number;
  /** Source text or already-extracted source lines (used when `sourceUnits` is omitted). */
  source?: string | readonly string[];
  /** Strip speaker prefixes (e.g. `【玩家】` / `【叙述】`) per line when measuring `source`. Default: `true`. */
  stripSpeakerPrefix?: boolean | RegExp;
  /** Compression ratio cap. Default: `0.2` (1/5). */
  ratio?: number;
  /** Human-readable ratio text in error messages, e.g. `'1/5'`. */
  ratioDisplay?: string;
  /** Minimum allowed floor units regardless of short source length. Default: `30`. */
  minUnits?: number;
  /** Unit counting metric for both summary and source. Default: `'non_whitespace'`. */
  metric?: LengthMetric;
  /** Actionable remediation guidance appended to the error message. */
  guidance?: string;
}

export interface ProportionalLengthMeasurement {
  summaryUnits: number;
  sourceUnits: number;
  maxAllowedUnits: number;
}

export function measureProportionalLength(
  summaryText: string,
  options: ProportionalLengthOptions,
): ProportionalLengthMeasurement {
  const metric = options.metric ?? 'non_whitespace';
  const summaryUnits = measureByMetric(summaryText, metric);
  const sourceUnits =
    options.sourceUnits !== undefined
      ? Math.max(0, options.sourceUnits)
      : measureSourceUnits(options.source ?? '', {
          stripSpeakerPrefix: options.stripSpeakerPrefix,
          metric,
        });
  const maxAllowedUnits = computeProportionalCap(sourceUnits, {
    ratio: options.ratio,
    minUnits: options.minUnits,
  });
  return { summaryUnits, sourceUnits, maxAllowedUnits };
}

export function validateProportionalLength(
  summaryText: string,
  options: ProportionalLengthOptions,
): ValidationIssue[] {
  const { summaryUnits, sourceUnits, maxAllowedUnits } = measureProportionalLength(
    summaryText,
    options,
  );
  if (summaryUnits <= maxAllowedUnits) return [];

  const ratio = options.ratio ?? DEFAULT_PROPORTIONAL_RATIO;
  const minUnits = options.minUnits ?? DEFAULT_MIN_PROPORTIONAL_UNITS;
  const ratioDisplay =
    options.ratioDisplay ?? (ratio === 0.2 ? '1/5' : `${Math.round(ratio * 100)}%`);
  const subject = options.label ? `${options.label} ` : '';
  const guidance =
    options.guidance ??
    '请删去环境与氛围描写、感官修饰、心理铺垫及对话复述，仅用极简索引式的一句话概括谁做了什么或发生了什么关键事实/状态变化后重试。';

  return [
    {
      purpose: 'conciseness',
      code: 'proportional_cap_exceeded',
      ...(options.label ? { label: options.label } : {}),
      message: `${subject}摘要过长（当前字数：${summaryUnits}，所引原文字数：${sourceUnits}，允许上限字数：${maxAllowedUnits}；规则：不超过所引原文有效字数的 ${ratioDisplay}，最低允许 ${minUnits} 字）。${guidance}`,
    },
  ];
}

export function assertProportionalLength(
  summaryText: string,
  options: ProportionalLengthOptions,
): ProportionalLengthMeasurement {
  const measurement = measureProportionalLength(summaryText, options);
  assertNoIssues(
    validateProportionalLength(summaryText, {
      ...options,
      sourceUnits: measurement.sourceUnits,
    }),
  );
  return measurement;
}
