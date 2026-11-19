/**
 * Purpose 2 Validator & Sanitizer: Prevent internal metadata, machine IDs, hashes,
 * numeric confidence scores, Observer scheduling terms, and design-primitive meta-ontology
 * from leaking to player-facing text or cross-boundary prompts (`AGENTS.md` #0 & #1).
 *
 * Pure TypeScript / ECMAScript module — strictly zero Node built-in dependencies so both
 * the Node host and the browser client bundle (`lib/client.js`) share a single source of truth.
 */

import type { ValidationIssue } from './types.ts';

export type MetadataLeakCategory =
  | 'internal_filename'
  | 'machine_id'
  | 'hash_signature'
  | 'confidence_score'
  | 'observer_term'
  | 'meta_ontology';

export interface MetadataLeakIssue extends ValidationIssue {
  purpose: 'metadata_leak';
  code: MetadataLeakCategory;
  label?: string;
  matched: string;
  message: string;
}

export interface MetadataLeakOptions {
  /**
   * Categories to validate. Defaults to `DEFAULT_LEAK_CATEGORIES` (the 5 technical leak categories).
   * Pass `STRICT_NARRATIVE_LEAK_CATEGORIES` to additionally reject `meta_ontology` terms.
   */
  categories?: readonly MetadataLeakCategory[];
  /**
   * Optional location / document / field label prepended to issue messages.
   */
  label?: string;
}

export interface MetadataStripOptions {
  /**
   * Categories to strip. Defaults to `DEFAULT_LEAK_CATEGORIES`.
   */
  categories?: readonly MetadataLeakCategory[];
  /**
   * Strip leading YAML frontmatter (`--- ... ---`) before removing leaks. Defaults to `false`.
   */
  stripYamlFrontmatter?: boolean;
  /**
   * Collapse runs of 3+ consecutive newlines into `\n\n`. Defaults to `true`.
   */
  collapseBlankLines?: boolean;
}

/**
 * Default 5 technical metadata leak categories (internal filenames, machine IDs,
 * hash signatures, numeric confidence scores, and background Observer terms).
 */
export const DEFAULT_LEAK_CATEGORIES: readonly MetadataLeakCategory[] = [
  'internal_filename',
  'machine_id',
  'hash_signature',
  'confidence_score',
  'observer_term',
] as const;

/**
 * Strict 6 narrative/proposal leak categories (`DEFAULT_LEAK_CATEGORIES` + `meta_ontology`).
 */
export const STRICT_NARRATIVE_LEAK_CATEGORIES: readonly MetadataLeakCategory[] = [
  'internal_filename',
  'machine_id',
  'hash_signature',
  'confidence_score',
  'observer_term',
  'meta_ontology',
] as const;

export const ALL_METADATA_LEAK_CATEGORIES: readonly MetadataLeakCategory[] =
  STRICT_NARRATIVE_LEAK_CATEGORIES;

/**
 * Single Source of Truth regex table for all metadata & technical term leak categories.
 * Kept stateless (without `/g`) so `.exec()` / `.test()` never mutate `.lastIndex`.
 */
export const METADATA_LEAK_PATTERNS: Readonly<Record<MetadataLeakCategory, RegExp>> = {
  internal_filename:
    /\b(?:PROFILE|HYPOTHESES|MEMORY|SUMMARY|PROPOSAL|DIRECTION|WORLD|PROTAGONIST|OPENING|CHAPTER|GAME|REVIEW|AGENT|ARCHIVE_DRAFT|FLOW|FLOW_SUMMARY|CHAPTER_DIRECTION|ARC_LEDGER)\.md\b|\b(?:events|turns|text-snapshots)\.jsonl\b|\bCHANNEL_STATE\.json\b|\bsource-[A-Za-z0-9_-]{4,}\.(?:txt|jsonl)\b|(?:subjects|characters|scenes|settings|flow|direction)\/[A-Za-z0-9_.*-]+\.md\b/i,
  machine_id:
    /\b(?:evt|hyp|obs|turn|msg|char|subj|scene|setting|ch|rev|game|wish|node)-(?:[A-Za-z0-9_-]{3,}|\d[A-Za-z0-9_-]*)\b/i,
  hash_signature:
    /\b(?:sha256|sha1|md5|hash)\s*[:=：]\s*[0-9a-f]{6,64}\b|\b[0-9a-f]{24,64}\b/i,
  confidence_score:
    /(?:置信度|确信度|把握度|\bconfidence\b)\s*[:：=]?\s*(?:\d+(?:\.\d+)?%?)|(?:\b0\.\d+\b|\b1\.0+\b|\b\d{1,3}%)\s*(?:置信度|确信度|把握度|\bconfidence\b)/i,
  observer_term:
    /\b(?:CharacterObserver|PlotObserver|WorldObserver|SceneObserver|WritingObserver|FlowObserver|FlowDesigner|ObserverAgent|ObserverCoordinator)\b|\bObservers?(?:\s*(?:调度|队列|游标|状态|后台|分析器))?(?![A-Za-z0-9_])|观察器|观察代理|调度状态|后台观察/i,
  meta_ontology:
    /\b(?:Root|Owner|ownerId|ownerIds)\b|群体意志|神秘意志|主导意志|归属主体/i,
};

function formatLeakPrefix(label?: string): string {
  const trimmed = label?.trim();
  if (!trimmed) return '文本中';
  return /^[A-Za-z0-9._-]+$/.test(trimmed) ? `${trimmed} ` : trimmed;
}

function formatLeakMessage(category: MetadataLeakCategory, matched: string, label?: string): string {
  const prefix = formatLeakPrefix(label);
  switch (category) {
    case 'internal_filename':
      return `${prefix}不得暴露内部文件名 "${matched}"（不得包含内部文件名引用，请改用自然表述）。`;
    case 'machine_id':
      return `${prefix}不得暴露内部机器编号 "${matched}"，请改用自然名称或自然语言描述，删除内部对象/事件/假设编号。`;
    case 'hash_signature':
      return `${prefix}不得包含哈希或机器签名 "${matched}"，请移除。`;
    case 'confidence_score':
      return `${prefix}不得包含数值置信度 "${matched}"，请改用自然语言描述，不要写数值分数。`;
    case 'observer_term':
      return `${prefix}不得包含后台观察器术语 "${matched}"，请移除后台调度与观察代理术语。`;
    case 'meta_ontology':
      return `${prefix}不得使用 "${matched}" 等元术语，请直接用具体人物、组织、家户或事物的自然名称写明隶属与来源。`;
  }
}

/**
 * Inspect `text` against the configured metadata leak categories and return all category issues found.
 */
export function validateNoMetadataLeak(
  text: string | undefined | null,
  options?: MetadataLeakOptions,
): MetadataLeakIssue[] {
  if (!text || !text.trim()) return [];
  const categories = options?.categories ?? DEFAULT_LEAK_CATEGORIES;
  const label = options?.label?.trim() || undefined;
  const issues: MetadataLeakIssue[] = [];

  for (const category of categories) {
    const match = METADATA_LEAK_PATTERNS[category].exec(text);
    if (match) {
      issues.push({
        purpose: 'metadata_leak',
        code: category,
        ...(label ? { label } : {}),
        matched: match[0],
        message: formatLeakMessage(category, match[0], label),
      });
    }
  }

  return issues;
}

/**
 * Return the first metadata leak error message in `text`, or `undefined` if clean.
 */
export function firstMetadataLeakMessage(
  text: string | undefined | null,
  options?: MetadataLeakOptions,
): string | undefined {
  if (!text || !text.trim()) return undefined;
  const categories = options?.categories ?? DEFAULT_LEAK_CATEGORIES;
  const label = options?.label?.trim() || undefined;

  for (const category of categories) {
    const match = METADATA_LEAK_PATTERNS[category].exec(text);
    if (match) {
      return formatLeakMessage(category, match[0], label);
    }
  }
  return undefined;
}

/**
 * Assert that `text` contains no disallowed metadata or technical term leaks.
 */
export function assertNoMetadataLeak(
  text: string | undefined | null,
  options?: MetadataLeakOptions,
): void {
  const message = firstMetadataLeakMessage(text, options);
  if (message) {
    throw new Error(message);
  }
}

/**
 * Strip leading YAML frontmatter (`--- ... ---`) if present at the start of `raw`.
 */
export function stripLeadingYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && !/^---[ \t]*\n/.test(normalized)) {
    return normalized;
  }
  const firstNewline = normalized.indexOf('\n');
  const closeMatch = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(firstNewline));
  if (!closeMatch) {
    return normalized;
  }
  return normalized.slice(firstNewline + closeMatch.index + closeMatch[0].length);
}

const LEAK_SENTINEL = '\uE000';

const SENTINEL_WRAPPER_PATTERNS: readonly RegExp[] = [
  /`[\s\uE000]*\uE000[\s\uE000]*`/g,
  /（[\s\uE000,，、;；:：|/｜\-与和及]*\uE000[\s\uE000,，、;；:：|/｜\-与和及]*）/g,
  /\([\s\uE000,，、;；:：|/｜\-与和及]*\uE000[\s\uE000,，、;；:：|/｜\-与和及]*\)/g,
  /【[\s\uE000,，、;；:：|/｜\-与和及]*\uE000[\s\uE000,，、;；:：|/｜\-与和及]*】/g,
  /\[[\s\uE000,，、;；:：|/｜\-与和及]*\uE000[\s\uE000,，、;；:：|/｜\-与和及]*\]/g,
];

const EMPTY_LIST_ITEM_RE = /^[ \t]*(?:[-*+•]|\d+[.)、])[ \t]*$/;
const EMPTY_LIST_ITEM_WITH_SENTINEL_RE =
  /^[ \t]*(?:[-*+•]|\d+[.)、])[ \t]*[\s\uE000,，、;；:：|/｜\-。.!！?？]*$/;
const PURE_SENTINEL_LINE_RE =
  /^[\s\uE000,，、;；:：|/｜\-。.!！?？]*\uE000[\s\uE000,，、;；:：|/｜\-。.!！?？]*$/;

/**
 * Sanitize player-facing or cross-context Markdown by removing leaked filenames, machine IDs,
 * hashes, confidence scores, and Observer terms, while cleaning up residual empty brackets,
 * empty list items, and excess blank lines.
 */
export function stripMetadataLeaks(
  raw: string | undefined | null,
  options?: MetadataStripOptions,
): string {
  if (!raw) return '';
  const categories = options?.categories ?? DEFAULT_LEAK_CATEGORIES;
  const collapseBlankLines = options?.collapseBlankLines ?? true;

  let text = String(raw).replace(/\r\n/g, '\n').replace(/\uE000/g, '');
  if (options?.stripYamlFrontmatter) {
    text = stripLeadingYamlFrontmatter(text);
  }

  for (const category of categories) {
    const globalPattern = new RegExp(METADATA_LEAK_PATTERNS[category].source, 'gi');
    text = text.replace(globalPattern, LEAK_SENTINEL);
  }

  for (let pass = 0; pass < 2; pass++) {
    for (const wrapperRe of SENTINEL_WRAPPER_PATTERNS) {
      text = text.replace(wrapperRe, LEAK_SENTINEL);
    }
  }

  const cleanedLines: string[] = [];
  for (const rawLine of text.split('\n')) {
    if (rawLine.includes(LEAK_SENTINEL)) {
      if (EMPTY_LIST_ITEM_WITH_SENTINEL_RE.test(rawLine) || PURE_SENTINEL_LINE_RE.test(rawLine)) {
        continue;
      }
      const lineWithoutSentinel = rawLine
        .replace(/[ \t]+\uE000(?=[，。！？；：、）》】])/g, '')
        .replace(/\uE000/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trimEnd();
      if (!lineWithoutSentinel.trim() || EMPTY_LIST_ITEM_RE.test(lineWithoutSentinel)) {
        continue;
      }
      cleanedLines.push(lineWithoutSentinel);
    } else {
      if (EMPTY_LIST_ITEM_RE.test(rawLine)) {
        continue;
      }
      cleanedLines.push(rawLine.replace(/[ \t]{2,}/g, ' ').trimEnd());
    }
  }

  let result = cleanedLines.join('\n');
  if (collapseBlankLines) {
    result = result.replace(/\n{3,}/g, '\n\n');
  }
  return result.trim();
}
