import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventLogRecord, SourceRange } from '../../ui/remote.ts';
import {
  DEFAULT_PROPORTIONAL_RATIO,
  assertProportionalLength,
  computeProportionalCap,
  measureSourceUnits,
} from '../../validators/index.ts';
import {
  DEFAULT_FLOW_NODE_MAX_TURNS,
  MAX_FLOW_NODE_MAX_TURNS,
  MIN_EVENT_LOG_CHARS,
  MIN_FLOW_NODE_MAX_TURNS,
  type FlowNodeRecord,
  type ParsedMarkdownDoc,
  type SceneTrailEntry,
} from './types.ts';

function extractReferencedSourceLines(
  sourceText: string,
  ranges: readonly SourceRange[],
): string[] {
  const allLines = sourceText ? sourceText.replace(/\r\n/g, '\n').split('\n') : [];
  const validRanges = ranges
    .filter(
      (r) =>
        Number.isInteger(r.startLine) &&
        Number.isInteger(r.endLine) &&
        r.startLine >= 1 &&
        r.endLine >= r.startLine &&
        r.endLine <= allLines.length,
    )
    .map((r) => ({ startLine: r.startLine, endLine: r.endLine }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  const merged: SourceRange[] = [];
  for (const r of validRanges) {
    const last = merged.at(-1);
    if (last && r.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, r.endLine);
    } else {
      merged.push({ ...r });
    }
  }

  const referencedLines: string[] = [];
  for (const seg of merged) {
    for (let lineNo = seg.startLine; lineNo <= seg.endLine; lineNo++) {
      referencedLines.push(allLines[lineNo - 1] ?? '');
    }
  }
  return referencedLines;
}

export function measureEventSourceAndCap(
  sourceText: string,
  ranges: readonly SourceRange[],
): { sourceChars: number; maxAllowedChars: number } {
  const referencedLines = extractReferencedSourceLines(sourceText, ranges);
  const sourceChars = measureSourceUnits(referencedLines, {
    stripSpeakerPrefix: true,
    metric: 'non_whitespace',
  });
  const maxAllowedChars = computeProportionalCap(sourceChars, {
    ratio: DEFAULT_PROPORTIONAL_RATIO,
    minUnits: MIN_EVENT_LOG_CHARS,
  });
  return { sourceChars, maxAllowedChars };
}

export function assertConciseEventLogText(
  eventId: string,
  text: string,
  sourceText: string,
  ranges: readonly SourceRange[],
): { logChars: number; sourceChars: number; maxAllowedChars: number } {
  const { sourceChars } = measureEventSourceAndCap(sourceText, ranges);
  const { summaryUnits, maxAllowedUnits } = assertProportionalLength(text, {
    label: `事件 ${eventId}`,
    sourceUnits: sourceChars,
    ratio: DEFAULT_PROPORTIONAL_RATIO,
    ratioDisplay: '1/5',
    minUnits: MIN_EVENT_LOG_CHARS,
    metric: 'non_whitespace',
    guidance:
      '已通过 lines 标注原文位置，请删去环境与氛围描写、感官修饰、心理铺垫及对话复述，仅用极简索引式的一句话概括谁做了什么或发生了什么关键事实/状态变化后重试。',
  });
  return { logChars: summaryUnits, sourceChars, maxAllowedChars: maxAllowedUnits };
}

/**
 * Atomic write via sibling temporary file + rename. Normalize text and preserve raw bytes.
 */
export function writeFileAtomic(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const data = typeof content === 'string' ? content.replace(/\r\n/g, '\n').replace(/\n*$/, '\n') : content;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmpPath, data, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function parseScalarValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner
        .split(',')
        .map((item) => String(parseScalarValue(item) ?? '').trim())
        .filter(Boolean);
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function formatYamlValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  const str = String(value);
  if (
    str === '' ||
    /[:#[\]{}&*!|>'"%@`\n\r]/.test(str) ||
    str.trim() !== str ||
    /^(true|false|null|~|-?\d+)$/i.test(str)
  ) {
    return JSON.stringify(str);
  }
  return str;
}

/**
 * Parse Markdown file with optional YAML frontmatter (`--- ... ---`), `# Title`, and `## Heading` sections.
 */
export function parseMarkdownDocument(rawText: string): ParsedMarkdownDoc {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const frontmatter: Record<string, unknown> = {};
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 3);
    if (closeIdx !== -1) {
      const afterClose = closeIdx + 4;
      if (afterClose === normalized.length || normalized[afterClose] === '\n') {
        const fmLines = normalized.slice(4, closeIdx).split('\n');
        body = normalized.slice(afterClose + (normalized[afterClose] === '\n' ? 1 : 0));
        let currentListKey: string | null = null;
        let currentObjectKey: string | null = null;
        for (const line of fmLines) {
          if (!line.trim() || line.trim().startsWith('#')) continue;
          const listItemMatch = /^  -\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
          if (listItemMatch && currentListKey) {
            const arr = frontmatter[currentListKey] as unknown[];
            arr.push(parseScalarValue(listItemMatch[1]));
            continue;
          }
          const nestedMatch = /^  ([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
          if (nestedMatch && currentObjectKey) {
            const obj = frontmatter[currentObjectKey] as Record<string, unknown>;
            obj[nestedMatch[1]] = parseScalarValue(nestedMatch[2]);
            continue;
          }
          currentListKey = null;
          currentObjectKey = null;
          const kvMatch = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line);
          if (!kvMatch) continue;
          const key = kvMatch[1];
          const rest = (kvMatch[2] ?? '').trim();
          if (rest === '') {
            frontmatter[key] = [];
            currentListKey = key;
          } else {
            frontmatter[key] = parseScalarValue(rest);
          }
        }
        // Second pass for nested object blocks (`newSubject:\n  name: ...`)
        let activeObjKey: string | null = null;
        for (const line of fmLines) {
          if (!line.trim() || line.trim().startsWith('#')) continue;
          const topMatch = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line);
          if (topMatch) {
            activeObjKey = (topMatch[2] ?? '').trim() === '' ? topMatch[1] : null;
            continue;
          }
          const subMatch = /^  ([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
          if (subMatch && activeObjKey) {
            if (Array.isArray(frontmatter[activeObjKey]) && (frontmatter[activeObjKey] as unknown[]).length === 0) {
              frontmatter[activeObjKey] = {};
            }
            if (typeof frontmatter[activeObjKey] === 'object' && !Array.isArray(frontmatter[activeObjKey])) {
              (frontmatter[activeObjKey] as Record<string, unknown>)[subMatch[1]] = parseScalarValue(subMatch[2]);
            }
          }
        }
      }
    }
  }

  const lines = body.split('\n');
  let title = '';
  let startIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1) {
      title = h1[1].trim();
      startIdx = i + 1;
    }
    break;
  }

  const sections = new Map<string, string>();
  const preambleLines: string[] = [];
  let currentHeading: string | null = null;
  let buffer: string[] = [];

  const flush = () => {
    const text = buffer.join('\n').trim();
    if (currentHeading === null) {
      if (text) preambleLines.push(text);
    } else {
      sections.set(currentHeading, text);
    }
    buffer = [];
  };

  for (let i = startIdx; i < lines.length; i++) {
    const h2 = /^##\s+(.+)$/.exec(lines[i]);
    if (h2) {
      flush();
      currentHeading = h2[1].trim();
    } else {
      buffer.push(lines[i]);
    }
  }
  flush();

  return {
    frontmatter,
    title,
    preamble: preambleLines.join('\n\n').trim(),
    sections,
    body: body.trim(),
  };
}

/**
 * Serialize frontmatter, optional `# Title`, optional preamble, and ordered `## Section` blocks to Markdown.
 */
export function serializeMarkdownDocument(spec: {
  frontmatter?: Record<string, unknown>;
  title?: string;
  preamble?: string;
  sections?: [string, string][];
}): string {
  const parts: string[] = [];
  if (spec.frontmatter && Object.keys(spec.frontmatter).length > 0) {
    const fmLines = ['---'];
    for (const [key, value] of Object.entries(spec.frontmatter)) {
      if (value === undefined) continue;
      fmLines.push(`${key}: ${formatYamlValue(value)}`);
    }
    fmLines.push('---');
    parts.push(fmLines.join('\n'));
  }
  if (spec.title) {
    parts.push(`# ${spec.title}`);
  }
  if (spec.preamble?.trim()) {
    parts.push(spec.preamble.trim());
  }
  for (const [heading, content] of spec.sections ?? []) {
    parts.push(`## ${heading}\n\n${content.trim()}`);
  }
  return `${parts.join('\n\n')}\n`;
}

export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function sectionOf(doc: ParsedMarkdownDoc, candidates: readonly string[]): string {
  for (const name of candidates) {
    const exact = doc.sections.get(name);
    if (exact !== undefined) return exact;
  }
  return '';
}

export function parseSourceRangesText(raw: string): SourceRange[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[、,\s]+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => {
      const m = /^(\d+):(\d+)$/.exec(token);
      if (!m) throw new Error(`原文行号范围格式错误：${token}（应为 start:end）`);
      const startLine = Number.parseInt(m[1], 10);
      const endLine = Number.parseInt(m[2], 10);
      if (startLine < 1 || endLine < startLine) {
        throw new Error(`原文行号范围无效：${token}`);
      }
      return { startLine, endLine };
    });
}

export function formatSourceRangesText(ranges: readonly SourceRange[]): string {
  return ranges.map((r) => `${r.startLine}:${r.endLine}`).join(', ');
}

export function parseEventsSection(sectionText: string, chapterId: string): EventLogRecord[] {
  if (!sectionText.trim()) return [];
  const events: EventLogRecord[] = [];
  const lines = sectionText.split('\n');
  let currentHeader: { id: string; ownerIds: string[]; participantIds: string[]; sourceRanges: SourceRange[] } | null =
    null;
  let bodyLines: string[] = [];

  const flush = () => {
    if (!currentHeader) return;
    events.push({
      id: currentHeader.id,
      chapterId,
      text: bodyLines.join('\n').trim(),
      ownerIds: currentHeader.ownerIds,
      ...(currentHeader.participantIds.length > 0 ? { participantIds: currentHeader.participantIds } : {}),
      sourceRanges: currentHeader.sourceRanges,
    });
    currentHeader = null;
    bodyLines = [];
  };

  for (const line of lines) {
    const headerMatch = /^###\s+\[([^\]]+)\]\s*(.*)$/.exec(line.trim());
    if (headerMatch) {
      flush();
      const id = headerMatch[1].trim();
      const metaRaw = headerMatch[2];
      const kv = new Map<string, string>();
      for (const seg of metaRaw.split('|')) {
        const idx = seg.indexOf(':');
        if (idx === -1) continue;
        kv.set(seg.slice(0, idx).trim(), seg.slice(idx + 1).trim());
      }
      const ownerIds = (kv.get('owners') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const participantIds = (kv.get('participants') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const sourceRanges = parseSourceRangesText(kv.get('lines') ?? '');
      currentHeader = { id, ownerIds, participantIds, sourceRanges };
    } else if (currentHeader) {
      bodyLines.push(line);
    }
  }
  flush();
  return events;
}

export function formatEventsSection(events: readonly EventLogRecord[]): string {
  if (events.length === 0) return '';
  return events
    .map((evt) => {
      const parts = [`owners: ${evt.ownerIds.join(', ')}`];
      if (evt.participantIds && evt.participantIds.length > 0) {
        parts.push(`participants: ${evt.participantIds.join(', ')}`);
      }
      parts.push(`lines: ${formatSourceRangesText(evt.sourceRanges)}`);
      return `### [${evt.id}] ${parts.join(' | ')}\n\n${evt.text.trim()}`;
    })
    .join('\n\n');
}

export function parseSceneTrail(sectionText: string): SceneTrailEntry[] {
  if (!sectionText.trim()) return [];
  const entries: SceneTrailEntry[] = [];
  for (const line of sectionText.split('\n')) {
    const m = /^-\s*seq:\s*(-?\d+)\s*\|\s*scene:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const seq = Number.parseInt(m[1], 10);
    const rawScene = m[2].trim();
    entries.push({ seq, sceneId: rawScene === 'none' || rawScene === 'null' ? null : rawScene });
  }
  return entries;
}

export function formatSceneTrail(entries: readonly SceneTrailEntry[]): string {
  if (entries.length === 0) return '';
  return entries.map((e) => `- seq: ${e.seq} | scene: ${e.sceneId ?? 'none'}`).join('\n');
}

export function parseFlowNodesSection(sectionText: string): FlowNodeRecord[] {
  if (!sectionText.trim()) return [];
  const nodes: FlowNodeRecord[] = [];
  const lines = sectionText.split('\n');
  let currentHeader: { id: string; maxTurns: number; ownerNames: string[] } | null = null;
  let bodyLines: string[] = [];

  const flush = () => {
    if (!currentHeader) return;
    nodes.push({
      id: currentHeader.id,
      maxTurns: currentHeader.maxTurns,
      ownerNames: currentHeader.ownerNames,
      summary: bodyLines.join('\n').trim(),
    });
    currentHeader = null;
    bodyLines = [];
  };

  for (const line of lines) {
    const headerMatch = /^###\s+\[([^\]]+)\]\s*(.*)$/.exec(line.trim());
    if (headerMatch) {
      flush();
      const id = headerMatch[1].trim();
      const metaRaw = headerMatch[2];
      const kv = new Map<string, string>();
      for (const seg of metaRaw.split('|')) {
        const idx = seg.indexOf(':');
        if (idx === -1) continue;
        kv.set(seg.slice(0, idx).trim(), seg.slice(idx + 1).trim());
      }
      const rawTurns = kv.get('maxTurns') ?? kv.get('turns') ?? '';
      let maxTurns = DEFAULT_FLOW_NODE_MAX_TURNS;
      if (rawTurns.trim()) {
        const parsed = Number.parseInt(rawTurns.trim(), 10);
        if (
          !Number.isInteger(parsed) ||
          parsed < MIN_FLOW_NODE_MAX_TURNS ||
          parsed > MAX_FLOW_NODE_MAX_TURNS
        ) {
          throw new Error(
            `节点 ${id} 的 maxTurns (${rawTurns.trim()}) 无效，必须为 ${MIN_FLOW_NODE_MAX_TURNS}..${MAX_FLOW_NODE_MAX_TURNS} 之间的整数`,
          );
        }
        maxTurns = parsed;
      }
      const rawOwners = kv.get('owners') ?? kv.get('subjects') ?? '';
      const ownerNames = rawOwners
        .split(/[、,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      currentHeader = { id, maxTurns, ownerNames };
    } else if (currentHeader) {
      bodyLines.push(line);
    }
  }
  flush();
  return nodes;
}

export function formatFlowNodesSection(nodes: readonly FlowNodeRecord[]): string {
  if (nodes.length === 0) return '';
  return nodes
    .map(
      (node) =>
        `### [${node.id}] maxTurns: ${node.maxTurns} | owners: ${node.ownerNames.join(', ')}\n\n${node.summary.trim()}`,
    )
    .join('\n\n');
}
