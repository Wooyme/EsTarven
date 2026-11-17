import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  OBSERVER_DOMAINS,
  SUBJECT_KINDS,
  type ArchiveDraftData,
  type ArchiveEventTransfer,
  type ArchiveSettingChange,
  type ChapterKind,
  type ChapterRecord,
  type ChapterWishPublic,
  type CharacterCard,
  type CharacterProposalPublic,
  type DashboardState,
  type EntityCard,
  type EventLogRecord,
  type FeedbackFailureNotice,
  type FeedbackPolarity,
  type FeedbackTarget,
  type FeedbackUiEntry,
  type GameInfo,
  type GamePhase,
  type GameSummary,
  type ObserverDomain,
  type PlayerCharacter,
  type SceneCard,
  type ScenePositionState,
  type SceneProposalPublic,
  type SourceRange,
  type SubjectKind,
  type SubjectRecord,
  type TurnCheckpoint,
  type WorldSettingCard,
} from '../ui/remote.ts';
import {
  DEFAULT_MIN_PROPORTIONAL_UNITS,
  DEFAULT_PROPORTIONAL_RATIO,
  assertProportionalLength,
  assertSafeIdentifier,
  computeProportionalCap,
  countNonWhitespaceChars,
  measureSourceUnits,
  stripSourceSpeakerPrefix,
} from '../validators/index.ts';

export interface ParsedMarkdownDoc {
  frontmatter: Record<string, unknown>;
  title: string;
  preamble: string;
  sections: Map<string, string>;
  body: string;
}

export interface CharacterProposalRecord extends CharacterProposalPublic {
  candidateKeywords: string[];
  explorationKeywords: string[];
  rationale: string;
}

export interface ObservationEnvelope {
  schemaVersion: 1;
  eventId: string;
  kind: 'Hypothesis' | 'Exposure' | 'Feedback' | 'Inference' | 'Processed';
  domain: ObserverDomain | 'shared';
  gameId: string;
  chapterId?: string;
  turnId?: string;
  createdAt: string;
  sourceRefs: string[];
  target?: FeedbackTarget;
  payload: Record<string, unknown>;
}

export interface TranscriptTurnInput {
  role: 'user' | 'assistant';
  text: string;
  messageId?: string;
  seq?: number;
}

export interface ChapterSourceSnapshot {
  id: string;
  text: string;
  lineCount: number;
  ranges: { role: 'user' | 'assistant'; messageId?: string; seq?: number; startLine: number; endLine: number }[];
}

export interface ArchiveDraftState extends ArchiveDraftData {
  title?: string;
}

export const DEFAULT_FLOW_NODE_MAX_TURNS = 3;
export const MIN_FLOW_NODE_MAX_TURNS = 1;
export const MAX_FLOW_NODE_MAX_TURNS = 10;

export interface FlowNodeRecord {
  id: string;
  maxTurns: number;
  ownerNames: string[];
  summary: string;
}

export interface FlowProposalRecord {
  emotionalComparison: string;
  logicalComparison: string;
  nodes: FlowNodeRecord[];
}

export interface ChapterFlowState {
  wishId: string;
  wish: string;
  status: 'active' | 'completed';
  createdAt: string;
  wishStartSeq: number;
  lastDesignSeq: number;
  lastAdvanceSeq?: number;
  currentNodeIndex: number;
  turnCounter: number;
  designVersion: number;
  emotionalComparison: string;
  logicalComparison: string;
  nodes: FlowNodeRecord[];
}

export const MIN_EVENT_LOG_CHARS = DEFAULT_MIN_PROPORTIONAL_UNITS;

export { countNonWhitespaceChars, stripSourceSpeakerPrefix };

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

function assertSafeId(id: string, label = 'ID'): string {
  return assertSafeIdentifier(id, { label, mode: 'path_segment' });
}

/**
 * Atomic UTF-8 LF file write via sibling temporary file + rename.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const normalized = content.replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmpPath, normalized, 'utf-8');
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
            // Peek semantics: initialize empty array or object depending on following lines; default array, upgraded if nested kv seen.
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

function asStringArray(value: unknown): string[] {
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

function parseSourceRangesText(raw: string): SourceRange[] {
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

function formatSourceRangesText(ranges: readonly SourceRange[]): string {
  return ranges.map((r) => `${r.startLine}:${r.endLine}`).join(', ');
}

function parseEventsSection(sectionText: string, chapterId: string): EventLogRecord[] {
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

function formatEventsSection(events: readonly EventLogRecord[]): string {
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

interface SceneTrailEntry {
  seq: number;
  sceneId: string | null;
}

function parseSceneTrail(sectionText: string): SceneTrailEntry[] {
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

function formatSceneTrail(entries: readonly SceneTrailEntry[]): string {
  if (entries.length === 0) return '';
  return entries.map((e) => `- seq: ${e.seq} | scene: ${e.sceneId ?? 'none'}`).join('\n');
}

function parseFlowNodesSection(sectionText: string): FlowNodeRecord[] {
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

function formatFlowNodesSection(nodes: readonly FlowNodeRecord[]): string {
  if (nodes.length === 0) return '';
  return nodes
    .map(
      (node) =>
        `### [${node.id}] maxTurns: ${node.maxTurns} | owners: ${node.ownerNames.join(', ')}\n\n${node.summary.trim()}`,
    )
    .join('\n\n');
}

function sectionOf(doc: ParsedMarkdownDoc, candidates: readonly string[]): string {
  for (const name of candidates) {
    const exact = doc.sections.get(name);
    if (exact !== undefined) return exact;
  }
  return '';
}

/**
 * Markdown-first persistence layer for all games under `<workspaceRoot>/games/<gameId>/`.
 */
export class GameWorkspace {
  readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    fs.mkdirSync(this.gamesRoot(), { recursive: true });
  }

  gamesRoot(): string {
    return path.join(this.workspaceRoot, 'games');
  }

  gameDir(gameId: string): string {
    return path.join(this.gamesRoot(), assertSafeId(gameId, '游戏 ID'));
  }

  worldDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'world');
  }

  subjectsDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'subjects');
  }

  charactersDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'characters');
  }

  scenesDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'scenes');
  }

  settingsDir(gameId: string): string {
    return path.join(this.worldDir(gameId), 'settings');
  }

  chaptersDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'chapters');
  }

  chapterDir(gameId: string, chapterId: string): string {
    return path.join(this.chaptersDir(gameId), assertSafeId(chapterId, '章节 ID'));
  }

  chapterDraftDir(gameId: string, chapterId: string): string {
    return path.join(this.chapterDir(gameId, chapterId), 'draft');
  }

  chapterFlowDir(gameId: string, chapterId: string): string {
    return path.join(this.chapterDir(gameId, chapterId), 'flow');
  }

  stagingDir(gameId: string, reviewId: string): string {
    return path.join(this.gameDir(gameId), '.staging', assertSafeId(reviewId, '审核 ID'));
  }

  playerDir(gameId: string): string {
    return path.join(this.gameDir(gameId), 'player');
  }

  observerDir(gameId: string, domain: ObserverDomain): string {
    if (!OBSERVER_DOMAINS.includes(domain)) throw new Error(`未知观察领域：${domain}`);
    return path.join(this.playerDir(gameId), 'observers', domain);
  }

  observerEventsDir(gameId: string): string {
    return path.join(this.playerDir(gameId), 'observer-events');
  }

  // ── Game Lifecycle & Co-Creation ─────────────────────────────────────────────

  createGame(options: {
    gameId?: string;
    title?: string;
    workspaceId?: string;
    coCreationSessionId?: string;
    inheritFromGameId?: string;
  } = {}): GameInfo {
    const gameId = assertSafeId(options.gameId ?? `game-${crypto.randomUUID().slice(0, 8)}`, '游戏 ID');
    const dir = this.gameDir(gameId);
    if (fs.existsSync(path.join(dir, 'GAME.md'))) {
      throw new Error(`篇章已存在：${gameId}`);
    }

    for (const sub of [
      this.worldDir(gameId),
      this.subjectsDir(gameId),
      this.charactersDir(gameId),
      this.scenesDir(gameId),
      this.settingsDir(gameId),
      this.chaptersDir(gameId),
      this.observerEventsDir(gameId),
    ]) {
      fs.mkdirSync(sub, { recursive: true });
    }

    this.ensureObserverDirectories(gameId);
    if (options.inheritFromGameId) {
      this.inheritPlayerPreferences(options.inheritFromGameId, gameId);
    }

    const createdAt = new Date().toISOString();
    const title = options.title?.trim() || '未命名篇章';
    writeFileAtomic(
      path.join(dir, 'GAME.md'),
      serializeMarkdownDocument({
        frontmatter: {
          gameId,
          workspaceId: options.workspaceId ?? null,
          phase: 'co_creation',
          coCreationConfirmed: false,
          coCreationSessionId: options.coCreationSessionId ?? null,
          createdAt,
        },
        title,
      }),
    );

    writeFileAtomic(path.join(this.worldDir(gameId), 'WORLD.md'), `# ${title}\n`);
    writeFileAtomic(
      path.join(this.worldDir(gameId), 'PROTAGONIST.md'),
      serializeMarkdownDocument({
        frontmatter: { revision: 1, name: '' },
        title: '待确认主角',
      }),
    );
    writeFileAtomic(path.join(this.worldDir(gameId), 'DIRECTION.md'), '# 本篇故事基调\n');
    writeFileAtomic(path.join(this.worldDir(gameId), 'OPENING.md'), '# 开篇情境\n');

    return this.getGame(gameId);
  }

  hasGame(gameId: string): boolean {
    try {
      return fs.existsSync(path.join(this.gameDir(gameId), 'GAME.md'));
    } catch {
      return false;
    }
  }

  listGames(): GameSummary[] {
    if (!fs.existsSync(this.gamesRoot())) return [];
    const summaries: GameSummary[] = [];
    for (const entry of fs.readdirSync(this.gamesRoot(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const gameFile = path.join(this.gamesRoot(), entry.name, 'GAME.md');
      if (!fs.existsSync(gameFile)) continue;
      try {
        const info = this.getGame(entry.name);
        summaries.push({
          gameId: info.gameId,
          title: info.title,
          createdAt: info.createdAt,
          ...(info.workspaceId ? { workspaceId: info.workspaceId } : {}),
          phase: info.phase,
        });
      } catch {
        // Ignore malformed non-game directory
      }
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getGame(gameId: string): GameInfo {
    const gameFile = path.join(this.gameDir(gameId), 'GAME.md');
    if (!fs.existsSync(gameFile)) throw new Error(`未找到篇章：${gameId}`);
    const doc = parseMarkdownDocument(fs.readFileSync(gameFile, 'utf-8'));
    const worldMd = this.readWorldMd(gameId);
    const worldDoc = parseMarkdownDocument(worldMd);
    const protagonist = this.readPlayerCharacter(gameId);
    const openingMd = this.readOpeningMd(gameId);
    const openingDoc = parseMarkdownDocument(openingMd);
    const openingBody = (openingDoc.preamble || [...openingDoc.sections.values()].join('\n\n')).trim();
    const worldBody = (worldDoc.preamble || [...worldDoc.sections.values()].join('\n\n')).trim();

    const title = (worldDoc.title && worldDoc.title !== '未命名篇章' ? worldDoc.title : doc.title) || '未命名篇章';
    const phase: GamePhase = doc.frontmatter.phase === 'playing' ? 'playing' : 'co_creation';
    const coCreationConfirmed = Boolean(doc.frontmatter.coCreationConfirmed) || phase === 'playing';
    const readyToStart = Boolean(protagonist?.name.trim() && worldBody && openingBody);
    const workspaceId =
      typeof doc.frontmatter.workspaceId === 'string' && doc.frontmatter.workspaceId
        ? doc.frontmatter.workspaceId
        : undefined;
    const coCreationSessionId =
      typeof doc.frontmatter.coCreationSessionId === 'string' && doc.frontmatter.coCreationSessionId
        ? doc.frontmatter.coCreationSessionId
        : undefined;

    return {
      gameId,
      title,
      createdAt: typeof doc.frontmatter.createdAt === 'string' ? doc.frontmatter.createdAt : new Date(0).toISOString(),
      ...(workspaceId ? { workspaceId } : {}),
      phase,
      ...(coCreationSessionId ? { coCreationSessionId } : {}),
      coCreationConfirmed,
      readyToStart,
      openingSummary: openingBody,
    };
  }

  updateGameMeta(
    gameId: string,
    patch: {
      title?: string;
      workspaceId?: string;
      phase?: GamePhase;
      coCreationConfirmed?: boolean;
      coCreationSessionId?: string;
    },
  ): GameInfo {
    const gameFile = path.join(this.gameDir(gameId), 'GAME.md');
    if (!fs.existsSync(gameFile)) throw new Error(`未找到篇章：${gameId}`);
    const doc = parseMarkdownDocument(fs.readFileSync(gameFile, 'utf-8'));
    const nextFm: Record<string, unknown> = {
      ...doc.frontmatter,
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.coCreationConfirmed !== undefined ? { coCreationConfirmed: patch.coCreationConfirmed } : {}),
      ...(patch.coCreationSessionId !== undefined ? { coCreationSessionId: patch.coCreationSessionId } : {}),
    };
    writeFileAtomic(
      gameFile,
      serializeMarkdownDocument({
        frontmatter: nextFm,
        title: patch.title?.trim() || doc.title || '未命名篇章',
        preamble: doc.preamble,
        sections: [...doc.sections.entries()],
      }),
    );
    return this.getGame(gameId);
  }

  confirmCoCreation(gameId: string): { game: GameInfo; chapter: ChapterRecord } {
    const current = this.getGame(gameId);
    if (current.coCreationConfirmed) {
      const existingChapter = this.listChapters(gameId)[0];
      if (!existingChapter) throw new Error('主线首章不存在');
      return { game: current, chapter: existingChapter };
    }
    const protagonist = this.readPlayerCharacter(gameId);
    if (!current.readyToStart || !protagonist?.name.trim()) {
      throw new Error('请先在共创中确认世界背景、玩家姓名与角色设定以及开篇情境');
    }

    this.upsertSubject(gameId, {
      id: 'protagonist',
      name: protagonist.name.trim(),
      kind: 'individual',
      knownFacts: protagonist.description.trim(),
    });

    const existingChapters = this.listChapters(gameId);
    const chapter =
      existingChapters.length > 0
        ? existingChapters[0]
        : this.createChapter(gameId, {
            kind: 'mainline',
            opening: current.openingSummary,
          });

    const updated = this.updateGameMeta(gameId, {
      title: current.title,
      phase: 'playing',
      coCreationConfirmed: true,
    });
    return { game: updated, chapter };
  }

  // ── World Files & Player Character ───────────────────────────────────────────

  readWorldMd(gameId: string): string {
    const p = path.join(this.worldDir(gameId), 'WORLD.md');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
  }

  writeWorldMd(gameId: string, content: string): void {
    writeFileAtomic(path.join(this.worldDir(gameId), 'WORLD.md'), content);
  }

  readDirectionMd(gameId: string): string {
    const p = path.join(this.worldDir(gameId), 'DIRECTION.md');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
  }

  writeDirectionMd(gameId: string, directive: string, action: 'append' | 'replace' = 'append'): string {
    const trimmed = directive.trim();
    if (!trimmed) throw new Error('故事基调内容不能为空');
    const current = this.readDirectionMd(gameId).trim();
    const next =
      action === 'replace' || !current || current === '# 本篇故事基调'
        ? `# 本篇故事基调\n\n- ${trimmed}\n`
        : `${current}\n- ${trimmed}\n`;
    writeFileAtomic(path.join(this.worldDir(gameId), 'DIRECTION.md'), next);
    return this.readDirectionMd(gameId);
  }

  readOpeningMd(gameId: string): string {
    const p = path.join(this.worldDir(gameId), 'OPENING.md');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
  }

  readPlayerCharacter(gameId: string): PlayerCharacter | null {
    const p = path.join(this.worldDir(gameId), 'PROTAGONIST.md');
    if (!fs.existsSync(p)) return null;
    const doc = parseMarkdownDocument(fs.readFileSync(p, 'utf-8'));
    const fmName = typeof doc.frontmatter.name === 'string' ? doc.frontmatter.name.trim() : '';
    const titleName = doc.title && doc.title !== '待确认主角' && doc.title !== '我的角色' ? doc.title.trim() : '';
    const name = fmName || titleName;
    const revision =
      typeof doc.frontmatter.revision === 'number' && doc.frontmatter.revision >= 1 ? doc.frontmatter.revision : 1;
    const parts: string[] = [];
    if (doc.preamble) parts.push(doc.preamble);
    for (const [heading, content] of doc.sections.entries()) {
      parts.push(doc.sections.size === 1 && heading === '角色描述' ? content : `## ${heading}\n\n${content}`);
    }
    return {
      name,
      description: parts.join('\n\n').trim(),
      revision,
    };
  }

  updatePlayerCharacter(
    gameId: string,
    input: { revision: number; name: string; description: string },
  ): PlayerCharacter {
    const name = input.name.trim();
    if (!name) throw new Error('主角姓名不能为空');
    const current = this.readPlayerCharacter(gameId) ?? { name: '', description: '', revision: 1 };
    if (input.revision !== current.revision) {
      throw new Error('主角资料已更新，请刷新后重试');
    }
    const nextRevision = current.revision + 1;
    writeFileAtomic(
      path.join(this.worldDir(gameId), 'PROTAGONIST.md'),
      serializeMarkdownDocument({
        frontmatter: { revision: nextRevision, name },
        title: name,
        preamble: input.description.trim(),
      }),
    );
    if (this.hasSubject(gameId, 'protagonist') || this.getGame(gameId).coCreationConfirmed) {
      this.upsertSubject(gameId, {
        id: 'protagonist',
        name,
        kind: 'individual',
        knownFacts: input.description.trim(),
      });
    }
    return { name, description: input.description.trim(), revision: nextRevision };
  }

  // ── Subjects (`world/subjects/*.md`) ─────────────────────────────────────────

  hasSubject(gameId: string, subjectId: string): boolean {
    try {
      return fs.existsSync(path.join(this.subjectsDir(gameId), `${assertSafeId(subjectId, '主体 ID')}.md`));
    } catch {
      return false;
    }
  }

  getSubject(gameId: string, subjectId: string): SubjectRecord {
    const file = path.join(this.subjectsDir(gameId), `${assertSafeId(subjectId, '主体 ID')}.md`);
    if (!fs.existsSync(file)) throw new Error(`主体不存在：${subjectId}`);
    return this.parseSubjectFile(subjectId, fs.readFileSync(file, 'utf-8'));
  }

  listSubjects(gameId: string): SubjectRecord[] {
    const dir = this.subjectsDir(gameId);
    if (!fs.existsSync(dir)) return [];
    const records: SubjectRecord[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3);
      records.push(this.parseSubjectFile(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
    }
    return records.sort((a, b) => (a.id === 'protagonist' ? -1 : b.id === 'protagonist' ? 1 : a.id.localeCompare(b.id)));
  }

  private parseSubjectFile(fallbackId: string, raw: string): SubjectRecord {
    const doc = parseMarkdownDocument(raw);
    const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
    const rawKind = typeof doc.frontmatter.kind === 'string' ? doc.frontmatter.kind.trim() : 'individual';
    const kind: SubjectKind = (SUBJECT_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as SubjectKind)
      : 'individual';
    const name =
      (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
    const knownFacts = (sectionOf(doc, ['已知信息', '已知事实']) || doc.preamble).trim();
    const heldItemsAndInfo = sectionOf(doc, ['相关线索与物品', '所持信息与器物']).trim();
    return {
      id,
      name,
      kind,
      knownFacts,
      ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}),
    };
  }

  upsertSubject(gameId: string, subject: SubjectRecord): SubjectRecord {
    const id = assertSafeId(subject.id, '主体 ID');
    const name = subject.name.trim();
    if (!name) throw new Error('主体名称不能为空');
    if (!(SUBJECT_KINDS as readonly string[]).includes(subject.kind)) {
      throw new Error(`非法主体类型：${String(subject.kind)}`);
    }
    const existing = this.hasSubject(gameId, id) ? this.getSubject(gameId, id) : undefined;
    const held = subject.heldItemsAndInfo?.trim() ?? existing?.heldItemsAndInfo ?? '';
    const sections: [string, string][] = [['已知信息', subject.knownFacts.trim()]];
    if (held) {
      sections.push(['相关线索与物品', held]);
    }
    writeFileAtomic(
      path.join(this.subjectsDir(gameId), `${id}.md`),
      serializeMarkdownDocument({
        frontmatter: { id, name, kind: subject.kind },
        title: name,
        sections,
      }),
    );
    return this.getSubject(gameId, id);
  }

  // ── Characters (`world/characters/*.md`) ─────────────────────────────────────

  hasCharacter(gameId: string, charId: string): boolean {
    try {
      return fs.existsSync(path.join(this.charactersDir(gameId), `${assertSafeId(charId, '人物 ID')}.md`));
    } catch {
      return false;
    }
  }

  listCharacters(gameId: string): CharacterCard[] {
    const dir = this.charactersDir(gameId);
    if (!fs.existsSync(dir)) return [];
    const items: CharacterCard[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3);
      items.push(this.parseCharacterCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
    }
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }

  getCharacter(gameId: string, charId: string): CharacterCard {
    const file = path.join(this.charactersDir(gameId), `${assertSafeId(charId, '人物 ID')}.md`);
    if (!fs.existsSync(file)) throw new Error(`人物档案不存在：${charId}`);
    return this.parseCharacterCard(charId, fs.readFileSync(file, 'utf-8'));
  }

  private parseCharacterCard(fallbackId: string, raw: string): CharacterCard {
    const doc = parseMarkdownDocument(raw);
    const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
    const name = (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
    const gender = typeof doc.frontmatter.gender === 'string' ? doc.frontmatter.gender.trim() : '未知';
    const affiliations = asStringArray(doc.frontmatter.affiliations);
    return {
      id,
      type: 'character',
      name,
      gender,
      affiliations,
      content: doc.body,
    };
  }

  // ── Scenes (`world/scenes/*.md`) ─────────────────────────────────────────────

  listScenes(gameId: string): SceneCard[] {
    const dir = this.scenesDir(gameId);
    if (!fs.existsSync(dir)) return [];
    const subjects = new Map(this.listSubjects(gameId).map((s) => [s.id, s]));
    const items: SceneCard[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3);
      items.push(this.parseSceneCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8'), subjects));
    }
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }

  getScene(gameId: string, sceneId: string): SceneCard {
    const file = path.join(this.scenesDir(gameId), `${assertSafeId(sceneId, '场景 ID')}.md`);
    if (!fs.existsSync(file)) throw new Error(`场景档案不存在：${sceneId}`);
    const subjects = new Map(this.listSubjects(gameId).map((s) => [s.id, s]));
    return this.parseSceneCard(sceneId, fs.readFileSync(file, 'utf-8'), subjects);
  }

  private parseSceneCard(
    fallbackId: string,
    raw: string,
    subjects: ReadonlyMap<string, SubjectRecord>,
  ): SceneCard {
    const doc = parseMarkdownDocument(raw);
    const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
    const name = (typeof doc.frontmatter.name === 'string' && doc.frontmatter.name.trim()) || doc.title || id;
    const spaceType = typeof doc.frontmatter.spaceType === 'string' ? doc.frontmatter.spaceType.trim() : '场所';
    const parentSceneId =
      typeof doc.frontmatter.parentSceneId === 'string' && doc.frontmatter.parentSceneId.trim()
        ? doc.frontmatter.parentSceneId.trim()
        : null;
    const ownerId = typeof doc.frontmatter.ownerId === 'string' ? doc.frontmatter.ownerId.trim() : '';
    const ownerName = subjects.get(ownerId)?.name ?? ownerId;
    const structure = sectionOf(doc, ['空间结构']).trim();
    const atmosphere = sectionOf(doc, ['氛围与细节', '氛围与风物']).trim();
    return {
      id,
      type: 'location',
      name,
      spaceType,
      parentSceneId,
      ownerId,
      ownerName,
      structure,
      atmosphere,
      content: doc.body,
    };
  }

  sceneRevision(gameId: string): number {
    const scenes = this.listScenes(gameId);
    const hash = crypto.createHash('sha1');
    for (const s of scenes) {
      hash.update(`${s.id}:${s.ownerId}:${s.parentSceneId ?? ''}:${s.content.length};`);
    }
    return Number.parseInt(hash.digest('hex').slice(0, 8), 16);
  }

  // ── World Settings (`world/settings/*.md`) ───────────────────────────────────

  listWorldSettings(gameId: string): WorldSettingCard[] {
    const dir = this.settingsDir(gameId);
    if (!fs.existsSync(dir)) return [];
    const items: WorldSettingCard[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3);
      items.push(this.parseWorldSettingCard(id, fs.readFileSync(path.join(dir, entry.name), 'utf-8')));
    }
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }

  upsertWorldSetting(
    gameId: string,
    input: { id?: string; title: string; ownerIds: string[]; content: string },
  ): WorldSettingCard {
    const title = input.title.trim();
    if (!title) throw new Error('世界设定标题不能为空');
    const ownerIds = [...new Set(input.ownerIds.map((id) => id.trim()).filter(Boolean))];
    if (ownerIds.length === 0) {
      throw new Error('世界设定条目必须绑定至少一个归属主体 (ownerIds)');
    }
    for (const ownerId of ownerIds) {
      if (!this.hasSubject(gameId, ownerId)) {
        throw new Error(`世界设定的归属主体不存在：${ownerId}`);
      }
    }
    const id = assertSafeId(input.id ?? `setting-${crypto.randomUUID().slice(0, 8)}`, '设定 ID');
    writeFileAtomic(
      path.join(this.settingsDir(gameId), `${id}.md`),
      serializeMarkdownDocument({
        frontmatter: { id, title, ownerIds },
        title,
        sections: [['设定说明', input.content.trim()]],
      }),
    );
    return this.parseWorldSettingCard(id, fs.readFileSync(path.join(this.settingsDir(gameId), `${id}.md`), 'utf-8'));
  }

  private parseWorldSettingCard(fallbackId: string, raw: string): WorldSettingCard {
    const doc = parseMarkdownDocument(raw);
    const id = typeof doc.frontmatter.id === 'string' && doc.frontmatter.id.trim() ? doc.frontmatter.id.trim() : fallbackId;
    const title = (typeof doc.frontmatter.title === 'string' && doc.frontmatter.title.trim()) || doc.title || id;
    const ownerIds = asStringArray(doc.frontmatter.ownerIds);
    return {
      id,
      type: 'world_setting',
      title,
      name: title,
      ownerIds,
      content: doc.body,
    };
  }

  listEntityCards(gameId: string): EntityCard[] {
    return [
      ...this.listCharacters(gameId),
      ...this.listScenes(gameId),
      ...this.listWorldSettings(gameId),
    ];
  }

  // ── Staging Proposals (`CharacterDesigner` & `SceneDesigner`) ───────────────

  writeCharacterProposal(gameId: string, reviewId: string, proposal: CharacterProposalRecord): string {
    const dir = this.stagingDir(gameId, reviewId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'PROPOSAL.md');
    const sections: [string, string][] = [
      ['身份与背景', proposal.identity.trim()],
      ['外貌与穿搭', proposal.appearance.trim()],
      ['性格与处事', proposal.personality.trim()],
    ];
    if (proposal.heldItemsAndInfo?.trim()) {
      sections.push(['相关线索与物品', proposal.heldItemsAndInfo.trim()]);
    }
    writeFileAtomic(
      file,
      serializeMarkdownDocument({
        frontmatter: {
          name: proposal.name.trim(),
          gender: proposal.gender.trim() || '未知',
          affiliations: proposal.affiliations,
          candidateKeywords: proposal.candidateKeywords,
          explorationKeywords: proposal.explorationKeywords,
          rationale: proposal.rationale.trim(),
        },
        title: proposal.name.trim(),
        sections,
      }),
    );
    return file;
  }

  parseCharacterProposal(gameId: string, reviewId: string): CharacterProposalRecord {
    const file = path.join(this.stagingDir(gameId, reviewId), 'PROPOSAL.md');
    if (!fs.existsSync(file)) {
      throw new Error('未找到人物提案文件 PROPOSAL.md，请先在当前目录写入 PROPOSAL.md');
    }
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const name = ((typeof doc.frontmatter.name === 'string' ? doc.frontmatter.name : '') || doc.title).trim();
    const gender = (typeof doc.frontmatter.gender === 'string' ? doc.frontmatter.gender : '').trim();
    const identity = sectionOf(doc, ['身份与背景', '身份']).trim();
    const appearance = sectionOf(doc, ['外貌与穿搭', '外貌']).trim();
    const personality = sectionOf(doc, ['性格与处事', '性格']).trim();
    const heldItemsAndInfo = sectionOf(doc, ['相关线索与物品', '所持信息与器物']).trim();
    if (!name) throw new Error('PROPOSAL.md 缺少人物姓名（name 或一级标题）');
    if (!gender) throw new Error('PROPOSAL.md 缺少 frontmatter 字段 gender');
    if (!identity || !appearance || !personality) {
      throw new Error('PROPOSAL.md 必须包含「## 身份与背景」「## 外貌与穿搭」「## 性格与处事」三个完整章节');
    }
    const affiliations = asStringArray(doc.frontmatter.affiliations).filter((id) => this.hasSubject(gameId, id));
    const candidateKeywords = asStringArray(doc.frontmatter.candidateKeywords);
    const explorationKeywords = asStringArray(doc.frontmatter.explorationKeywords);
    const rationale = typeof doc.frontmatter.rationale === 'string' ? doc.frontmatter.rationale.trim() : '';

    return {
      name,
      gender,
      identity,
      appearance,
      personality,
      ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}),
      affiliations,
      content: doc.body,
      candidateKeywords,
      explorationKeywords,
      rationale,
    };
  }

  promoteCharacterProposal(
    gameId: string,
    reviewId: string,
    options: {
      charId?: string;
      fromSubjectId?: string;
      expectedSubjectSnapshot?: SubjectRecord;
    } = {},
  ): CharacterCard {
    const proposal = this.parseCharacterProposal(gameId, reviewId);
    if (options.fromSubjectId) {
      if (options.fromSubjectId === 'protagonist') {
        throw new Error('玩家角色资料由玩家自行维护，不能作为人物设计转移来源');
      }
      if (this.hasCharacter(gameId, options.fromSubjectId)) {
        throw new Error('已有完整人物档案，不能重复设计转移');
      }
      const currentSubj = this.getSubject(gameId, options.fromSubjectId);
      if (
        options.expectedSubjectSnapshot &&
        (currentSubj.name !== options.expectedSubjectSnapshot.name ||
          currentSubj.knownFacts !== options.expectedSubjectSnapshot.knownFacts)
      ) {
        throw new Error('原简单主体资料已发生变化，请重新发起人物设计');
      }
    }

    const charId = assertSafeId(options.charId ?? `char-${crypto.randomUUID().slice(0, 8)}`, '人物 ID');
    const sections: [string, string][] = [
      ['身份与背景', proposal.identity],
      ['外貌与穿搭', proposal.appearance],
      ['性格与处事', proposal.personality],
    ];
    if (proposal.heldItemsAndInfo) {
      sections.push(['相关线索与物品', proposal.heldItemsAndInfo]);
    }

    writeFileAtomic(
      path.join(this.charactersDir(gameId), `${charId}.md`),
      serializeMarkdownDocument({
        frontmatter: {
          id: charId,
          name: proposal.name,
          gender: proposal.gender,
          affiliations: proposal.affiliations,
        },
        title: proposal.name,
        sections,
      }),
    );

    this.upsertSubject(gameId, {
      id: charId,
      name: proposal.name,
      kind: 'individual',
      knownFacts: `${proposal.identity}\n${proposal.personality}`.trim(),
      ...(proposal.heldItemsAndInfo ? { heldItemsAndInfo: proposal.heldItemsAndInfo } : {}),
    });

    if (options.fromSubjectId) {
      this.transferSubjectReferences(gameId, options.fromSubjectId, charId);
    }

    fs.rmSync(this.stagingDir(gameId, reviewId), { recursive: true, force: true });
    return this.getCharacter(gameId, charId);
  }

  writeSceneProposal(gameId: string, reviewId: string, proposal: SceneProposalPublic): string {
    const dir = this.stagingDir(gameId, reviewId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'PROPOSAL.md');
    writeFileAtomic(
      file,
      serializeMarkdownDocument({
        frontmatter: {
          name: proposal.name.trim(),
          spaceType: proposal.spaceType.trim(),
          parentSceneId: proposal.parentSceneId ?? null,
          ...(proposal.ownerId ? { ownerId: proposal.ownerId } : {}),
          ...(proposal.newSubject ? { newSubject: proposal.newSubject } : {}),
        },
        title: proposal.name.trim(),
        sections: [
          ['空间结构', proposal.structure.trim()],
          ['氛围与细节', proposal.atmosphere.trim()],
        ],
      }),
    );
    return file;
  }

  parseSceneProposal(gameId: string, reviewId: string): SceneProposalPublic {
    const file = path.join(this.stagingDir(gameId, reviewId), 'PROPOSAL.md');
    if (!fs.existsSync(file)) {
      throw new Error('未找到场景提案文件 PROPOSAL.md，请先在当前目录写入 PROPOSAL.md');
    }
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const name = ((typeof doc.frontmatter.name === 'string' ? doc.frontmatter.name : '') || doc.title).trim();
    const spaceType = (typeof doc.frontmatter.spaceType === 'string' ? doc.frontmatter.spaceType : '').trim();
    const parentSceneId =
      typeof doc.frontmatter.parentSceneId === 'string' && doc.frontmatter.parentSceneId.trim()
        ? doc.frontmatter.parentSceneId.trim()
        : null;
    if (parentSceneId && !fs.existsSync(path.join(this.scenesDir(gameId), `${parentSceneId}.md`))) {
      throw new Error(`父空间不存在：${parentSceneId}`);
    }

    const ownerId =
      typeof doc.frontmatter.ownerId === 'string' && doc.frontmatter.ownerId.trim()
        ? doc.frontmatter.ownerId.trim()
        : undefined;
    const rawNewSubject = doc.frontmatter.newSubject;
    const hasNewSubject = rawNewSubject !== undefined && rawNewSubject !== null;

    if ((ownerId ? 1 : 0) + (hasNewSubject ? 1 : 0) !== 1) {
      throw new Error('场景提案必须且只能提供 ownerId（已有主体）或 newSubject（新建简单主体）其中之一');
    }

    let ownerName: string | undefined;
    let newSubject: SceneProposalPublic['newSubject'];

    if (ownerId) {
      if (fs.existsSync(path.join(this.scenesDir(gameId), `${ownerId}.md`)) && !this.hasSubject(gameId, ownerId)) {
        throw new Error('空间本身不能作为归属主体');
      }
      if (!this.hasSubject(gameId, ownerId)) {
        throw new Error(`归属主体不存在于当前篇章主体目录：${ownerId}`);
      }
      ownerName = this.getSubject(gameId, ownerId).name;
    } else if (typeof rawNewSubject === 'object' && !Array.isArray(rawNewSubject)) {
      const record = rawNewSubject as Record<string, unknown>;
      const allowedKeys = new Set(['name', 'kind', 'knownFacts']);
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          throw new Error(`newSubject 包含不允许的字段 ${key}（场景提案不得夹带完整人物档案字段）`);
        }
      }
      const subjName = typeof record.name === 'string' ? record.name.trim() : '';
      const subjKind = typeof record.kind === 'string' ? record.kind.trim() : '';
      const subjFacts = typeof record.knownFacts === 'string' ? record.knownFacts.trim() : '';
      if (!subjName || !(SUBJECT_KINDS as readonly string[]).includes(subjKind) || !subjFacts) {
        throw new Error('newSubject 必须提供非空的 name、合法 kind 与 knownFacts');
      }
      newSubject = { name: subjName, kind: subjKind as SubjectKind, knownFacts: subjFacts };
      ownerName = subjName;
    } else {
      throw new Error('newSubject 格式无效');
    }

    const structure = sectionOf(doc, ['空间结构']).trim();
    const atmosphere = sectionOf(doc, ['氛围与细节', '氛围与风物']).trim();
    if (!name || !spaceType || !structure || !atmosphere) {
      throw new Error('场景提案必须包含名称、spaceType、「## 空间结构」与「## 氛围与细节」');
    }

    return {
      name,
      spaceType,
      parentSceneId,
      structure,
      atmosphere,
      ...(ownerId ? { ownerId } : {}),
      ...(ownerName ? { ownerName } : {}),
      ...(newSubject ? { newSubject } : {}),
    };
  }

  promoteSceneProposal(
    gameId: string,
    reviewId: string,
    options: {
      chapterId: string;
      sceneId?: string;
      expectedSceneRevision?: number;
      operationSeq?: number;
    },
  ): SceneCard {
    if (options.expectedSceneRevision !== undefined && this.sceneRevision(gameId) !== options.expectedSceneRevision) {
      throw new Error('空间状态已变化，请重试场景构思');
    }
    const proposal = this.parseSceneProposal(gameId, reviewId);
    let resolvedOwnerId = proposal.ownerId;
    if (!resolvedOwnerId && proposal.newSubject) {
      resolvedOwnerId = `subj-${crypto.randomUUID().slice(0, 8)}`;
      this.upsertSubject(gameId, {
        id: resolvedOwnerId,
        name: proposal.newSubject.name,
        kind: proposal.newSubject.kind,
        knownFacts: proposal.newSubject.knownFacts,
      });
    }
    const sceneId = assertSafeId(options.sceneId ?? `scene-${crypto.randomUUID().slice(0, 8)}`, '场景 ID');
    writeFileAtomic(
      path.join(this.scenesDir(gameId), `${sceneId}.md`),
      serializeMarkdownDocument({
        frontmatter: {
          id: sceneId,
          name: proposal.name,
          spaceType: proposal.spaceType,
          parentSceneId: proposal.parentSceneId,
          ownerId: resolvedOwnerId!,
        },
        title: proposal.name,
        sections: [
          ['空间结构', proposal.structure],
          ['氛围与细节', proposal.atmosphere],
        ],
      }),
    );

    this.enterScene(gameId, options.chapterId, sceneId, options.operationSeq ?? 0);
    fs.rmSync(this.stagingDir(gameId, reviewId), { recursive: true, force: true });
    return this.getScene(gameId, sceneId);
  }

  // ── Subject -> Character Reference Transfer ─────────────────────────────────

  transferSubjectReferences(gameId: string, fromSubjectId: string, toCharacterId: string): void {
    if (fromSubjectId === toCharacterId) {
      throw new Error('转移来源与目标不能相同');
    }
    if (!this.hasSubject(gameId, fromSubjectId)) {
      throw new Error(`待转移的简单主体不存在：${fromSubjectId}`);
    }
    if (this.hasCharacter(gameId, fromSubjectId)) {
      throw new Error(`完整人物不能作为简单主体转移来源：${fromSubjectId}`);
    }
    if (!this.hasCharacter(gameId, toCharacterId) || !this.hasSubject(gameId, toCharacterId)) {
      throw new Error(`转移目标必须是已有完整人物：${toCharacterId}`);
    }

    // 1. Transfer heldItemsAndInfo if source had any
    const fromSubj = this.getSubject(gameId, fromSubjectId);
    const toSubj = this.getSubject(gameId, toCharacterId);
    if (fromSubj.heldItemsAndInfo && !toSubj.heldItemsAndInfo?.includes(fromSubj.heldItemsAndInfo)) {
      this.upsertSubject(gameId, {
        ...toSubj,
        heldItemsAndInfo: [toSubj.heldItemsAndInfo, fromSubj.heldItemsAndInfo].filter(Boolean).join('\n'),
      });
    }

    // 2. Rewrite EventLog ownerIds & participantIds across all chapters
    for (const chapter of this.listChapters(gameId)) {
      let touched = false;
      const updatedEvents = chapter.events.map((evt) => {
        const nextOwners = [...new Set(evt.ownerIds.map((id) => (id === fromSubjectId ? toCharacterId : id)))];
        const nextParticipants = evt.participantIds
          ? [
              ...new Set(
                evt.participantIds
                  .map((id) => (id === fromSubjectId ? toCharacterId : id))
                  .filter((id) => !nextOwners.includes(id)),
              ),
            ]
          : undefined;
        if (
          nextOwners.join(',') !== evt.ownerIds.join(',') ||
          (nextParticipants ?? []).join(',') !== (evt.participantIds ?? []).join(',')
        ) {
          touched = true;
        }
        return {
          ...evt,
          ownerIds: nextOwners,
          ...(nextParticipants && nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
      });
      if (touched) {
        this.saveChapterRecord(gameId, {
          ...chapter,
          revision: chapter.revision + 1,
          events: updatedEvents,
        });
      }
    }

    // 3. Rewrite Scene ownerId references
    const scenesDir = this.scenesDir(gameId);
    if (fs.existsSync(scenesDir)) {
      for (const entry of fs.readdirSync(scenesDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const filePath = path.join(scenesDir, entry.name);
        const doc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
        if (doc.frontmatter.ownerId === fromSubjectId) {
          writeFileAtomic(
            filePath,
            serializeMarkdownDocument({
              frontmatter: { ...doc.frontmatter, ownerId: toCharacterId },
              title: doc.title,
              preamble: doc.preamble,
              sections: [...doc.sections.entries()],
            }),
          );
        }
      }
    }

    // 4. Rewrite WorldSetting ownerIds references
    const settingsDir = this.settingsDir(gameId);
    if (fs.existsSync(settingsDir)) {
      for (const entry of fs.readdirSync(settingsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const filePath = path.join(settingsDir, entry.name);
        const doc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
        const owners = asStringArray(doc.frontmatter.ownerIds);
        if (owners.includes(fromSubjectId)) {
          const nextOwners = [...new Set(owners.map((id) => (id === fromSubjectId ? toCharacterId : id)))];
          writeFileAtomic(
            filePath,
            serializeMarkdownDocument({
              frontmatter: { ...doc.frontmatter, ownerIds: nextOwners },
              title: doc.title,
              preamble: doc.preamble,
              sections: [...doc.sections.entries()],
            }),
          );
        }
      }
    }

    // 5. Delete original simple subject file
    fs.rmSync(path.join(this.subjectsDir(gameId), `${fromSubjectId}.md`), { force: true });
  }

  // ── Chapters, Scene Trail & Archive (`chapters/<chapterId>/CHAPTER.md`) ─────

  listChapters(gameId: string): ChapterRecord[] {
    const dir = this.chaptersDir(gameId);
    if (!fs.existsSync(dir)) return [];
    const chapters: ChapterRecord[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const chapterFile = path.join(dir, entry.name, 'CHAPTER.md');
      if (!fs.existsSync(chapterFile)) continue;
      chapters.push(this.readChapter(gameId, entry.name));
    }
    return chapters.sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  }

  readChapter(gameId: string, chapterId: string): ChapterRecord {
    const file = path.join(this.chapterDir(gameId, chapterId), 'CHAPTER.md');
    if (!fs.existsSync(file)) throw new Error(`未找到章节：${chapterId}`);
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const fm = doc.frontmatter;
    const id = typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : chapterId;
    const number = typeof fm.number === 'number' ? fm.number : 1;
    const kind: ChapterKind = fm.kind === 'episode' ? 'episode' : 'mainline';
    const status = fm.status === 'archived' ? 'archived' : 'playing';
    const revision = typeof fm.revision === 'number' && fm.revision >= 1 ? fm.revision : 1;
    const sessionId = typeof fm.sessionId === 'string' && fm.sessionId ? fm.sessionId : undefined;
    const summarySessionId =
      typeof fm.summarySessionId === 'string' && fm.summarySessionId ? fm.summarySessionId : undefined;
    const trail = parseSceneTrail(sectionOf(doc, ['空间轨迹']));
    const currentSceneId =
      trail.length > 0
        ? trail.at(-1)!.sceneId
        : typeof fm.currentSceneId === 'string' && fm.currentSceneId
          ? fm.currentSceneId
          : null;
    const characterIds = asStringArray(fm.characterIds);
    const locationId = typeof fm.locationId === 'string' && fm.locationId ? fm.locationId : null;
    const sourceId = typeof fm.sourceId === 'string' && fm.sourceId ? fm.sourceId : undefined;
    const opening = sectionOf(doc, ['开篇情境']).trim();
    const continuation = sectionOf(doc, ['接续状态']).trim();
    const events = parseEventsSection(sectionOf(doc, ['事件记录']), id);
    const flow = this.readChapterFlow(gameId, id);
    const activeWish: ChapterWishPublic | undefined = flow
      ? {
          wishId: flow.wishId,
          wish: flow.wish,
          status: flow.status,
          createdAt: flow.createdAt,
        }
      : undefined;

    return {
      id,
      number,
      kind,
      title: doc.title || (kind === 'episode' ? `单元剧 ${number}` : `第 ${number} 章`),
      status,
      revision,
      ...(sessionId ? { sessionId } : {}),
      ...(summarySessionId ? { summarySessionId } : {}),
      currentSceneId,
      characterIds,
      locationId,
      ...(opening ? { opening } : {}),
      ...(sourceId ? { sourceId } : {}),
      continuation,
      events,
      ...(activeWish ? { activeWish } : {}),
    };
  }

  private readSceneTrail(gameId: string, chapterId: string): SceneTrailEntry[] {
    const file = path.join(this.chapterDir(gameId, chapterId), 'CHAPTER.md');
    if (!fs.existsSync(file)) return [];
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    return parseSceneTrail(sectionOf(doc, ['空间轨迹']));
  }

  private saveChapterRecord(gameId: string, chapter: ChapterRecord, explicitTrail?: SceneTrailEntry[]): ChapterRecord {
    const trail = explicitTrail ?? this.readSceneTrail(gameId, chapter.id);
    const currentSceneId = trail.length > 0 ? trail.at(-1)!.sceneId : (chapter.currentSceneId ?? null);
    const dir = this.chapterDir(gameId, chapter.id);
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(
      path.join(dir, 'CHAPTER.md'),
      serializeMarkdownDocument({
        frontmatter: {
          id: chapter.id,
          number: chapter.number,
          kind: chapter.kind,
          status: chapter.status,
          revision: chapter.revision,
          sessionId: chapter.sessionId ?? null,
          summarySessionId: chapter.summarySessionId ?? null,
          currentSceneId,
          characterIds: chapter.characterIds,
          locationId: chapter.locationId ?? null,
          sourceId: chapter.sourceId ?? null,
        },
        title: chapter.title,
        sections: [
          ['开篇情境', chapter.opening ?? ''],
          ['空间轨迹', formatSceneTrail(trail)],
          ['事件记录', formatEventsSection(chapter.events)],
          ['接续状态', chapter.continuation ?? ''],
        ],
      }),
    );
    return this.readChapter(gameId, chapter.id);
  }

  createChapter(
    gameId: string,
    input: {
      kind: ChapterKind;
      title?: string;
      characterIds?: string[];
      locationId?: string;
      opening?: string;
    },
  ): ChapterRecord {
    const existing = this.listChapters(gameId);
    if (existing.some((c) => c.kind === input.kind && c.status !== 'archived')) {
      throw new Error(
        input.kind === 'mainline' ? '已有进行中的主线章节，请先结束并归档' : '已有进行中的单元剧，请先结束并归档',
      );
    }

    let characterIds: string[] = [];
    let locationId: string | null = null;
    let initialSceneId: string | null = null;

    if (input.kind === 'episode') {
      characterIds = [...new Set((input.characterIds ?? []).map((id) => id.trim()).filter(Boolean))];
      if (characterIds.length === 0) throw new Error('单元剧必须至少选择一位已有人物');
      for (const cid of characterIds) {
        if (!this.hasCharacter(gameId, cid)) throw new Error(`单元剧所选人物不存在：${cid}`);
      }
      if (!input.locationId?.trim() || !fs.existsSync(path.join(this.scenesDir(gameId), `${input.locationId.trim()}.md`))) {
        throw new Error('单元剧必须选择一个已有地点');
      }
      locationId = input.locationId.trim();
      initialSceneId = locationId;
    } else {
      const lastMainline = existing.filter((c) => c.kind === 'mainline' && c.status === 'archived').at(-1);
      initialSceneId = lastMainline?.currentSceneId ?? null;
    }

    const sameKindCount = existing.filter((c) => c.kind === input.kind).length;
    const number = existing.length + 1;
    const id = `ch-${String(number).padStart(2, '0')}-${crypto.randomUUID().slice(0, 6)}`;
    const title =
      input.title?.trim() ||
      (input.kind === 'episode' ? `单元剧 ${sameKindCount + 1}` : `第 ${sameKindCount + 1} 章`);

    const trail: SceneTrailEntry[] = initialSceneId ? [{ seq: 0, sceneId: initialSceneId }] : [];
    return this.saveChapterRecord(
      gameId,
      {
        id,
        number,
        kind: input.kind,
        title,
        status: 'playing',
        revision: 1,
        currentSceneId: initialSceneId,
        characterIds,
        locationId,
        ...(input.opening?.trim() ? { opening: input.opening.trim() } : {}),
        continuation: '',
        events: [],
      },
      trail,
    );
  }

  updateChapter(
    gameId: string,
    chapterId: string,
    mutator: (chapter: ChapterRecord) => ChapterRecord | void,
  ): ChapterRecord {
    const current = this.readChapter(gameId, chapterId);
    const copy = structuredClone(current);
    const returned = mutator(copy);
    return this.saveChapterRecord(gameId, returned ?? copy);
  }

  bindChapterSession(gameId: string, chapterId: string, sessionId: string): ChapterRecord {
    return this.updateChapter(gameId, chapterId, (chapter) => {
      if (chapter.sessionId && chapter.sessionId !== sessionId) {
        throw new Error('该章节已绑定其他会话');
      }
      chapter.sessionId = sessionId;
    });
  }

  enterScene(gameId: string, chapterId: string, sceneId: string, operationSeq = 0): ScenePositionState {
    const chapter = this.readChapter(gameId, chapterId);
    if (chapter.status !== 'playing') throw new Error('已归档章节不能移动场景');
    if (chapter.kind === 'episode' && chapter.locationId !== sceneId) {
      throw new Error('单元剧只能在所选固定地点内进行');
    }
    this.getScene(gameId, sceneId); // Ensure exists
    const trail = this.readSceneTrail(gameId, chapterId);
    trail.push({ seq: operationSeq, sceneId });
    this.saveChapterRecord(gameId, { ...chapter, currentSceneId: sceneId }, trail);
    return this.getScenePosition(gameId, chapterId);
  }

  rewindScenePosition(gameId: string, chapterId: string, fromSeq: number): ScenePositionState {
    const chapter = this.readChapter(gameId, chapterId);
    const trail = this.readSceneTrail(gameId, chapterId).filter((entry) => entry.seq < fromSeq);
    const currentSceneId = trail.length > 0 ? trail.at(-1)!.sceneId : (chapter.kind === 'episode' ? chapter.locationId ?? null : null);
    this.saveChapterRecord(gameId, { ...chapter, currentSceneId }, trail);
    return this.getScenePosition(gameId, chapterId);
  }

  getScenePosition(gameId: string, chapterId: string): ScenePositionState {
    const chapter = this.readChapter(gameId, chapterId);
    const allScenes = this.listScenes(gameId);
    const byId = new Map(allScenes.map((s) => [s.id, s]));
    const currentScene = chapter.currentSceneId ? (byId.get(chapter.currentSceneId) ?? null) : null;
    const pathChain: SceneCard[] = [];
    const seen = new Set<string>();
    let cursor = currentScene;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      pathChain.unshift(cursor);
      cursor = cursor.parentSceneId ? (byId.get(cursor.parentSceneId) ?? null) : null;
    }
    const children = currentScene ? allScenes.filter((s) => s.parentSceneId === currentScene.id) : [];
    const siblings = currentScene
      ? allScenes.filter((s) => s.parentSceneId === currentScene.parentSceneId && s.id !== currentScene.id)
      : [];
    return {
      currentSceneId: currentScene?.id ?? null,
      currentScene,
      path: pathChain,
      children,
      siblings,
      revision: this.sceneRevision(gameId),
    };
  }

  // ── Chapter Transcript Snapshot & Archive Draft / Publish ───────────────────

  snapshotChapterTranscript(
    gameId: string,
    chapterId: string,
    turns: readonly TranscriptTurnInput[],
  ): ChapterSourceSnapshot {
    const filtered = turns.map((t) => ({ ...t, text: t.text.replace(/\r\n/g, '\n').trim() })).filter((t) => t.text);
    if (filtered.length === 0) {
      return { id: '', text: '', lineCount: 0, ranges: [] };
    }
    const blocks: string[] = [];
    const ranges: ChapterSourceSnapshot['ranges'] = [];
    let currentLine = 1;
    for (let i = 0; i < filtered.length; i++) {
      const turn = filtered[i];
      const speaker = turn.role === 'user' ? '【玩家】' : '【叙述】';
      const block = `${speaker}\n${turn.text}`;
      const blockLines = block.split('\n').length;
      const startLine = currentLine;
      const endLine = currentLine + blockLines - 1;
      ranges.push({
        role: turn.role,
        ...(turn.messageId ? { messageId: turn.messageId } : {}),
        ...(turn.seq !== undefined ? { seq: turn.seq } : {}),
        startLine,
        endLine,
      });
      blocks.push(block);
      currentLine = endLine + 2; // 1 blank line separator between blocks
    }
    const text = blocks.join('\n\n');
    const id = crypto.createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16);
    const dir = this.chapterDir(gameId, chapterId);
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, `source-${id}.txt`), text);
    writeFileAtomic(
      path.join(dir, `source-${id}.jsonl`),
      ranges.map((r) => JSON.stringify(r)).join('\n'),
    );
    return {
      id,
      text,
      lineCount: text.split('\n').length,
      ranges,
    };
  }

  readChapterSource(
    gameId: string,
    chapterId: string,
    sourceId?: string,
  ): { id: string; text: string; lineCount: number; ranges: ChapterSourceSnapshot['ranges'] } {
    const chapter = this.readChapter(gameId, chapterId);
    const resolvedId = sourceId ?? chapter.sourceId;
    if (!resolvedId) throw new Error('该章节尚未生成原文快照');
    const txtPath = path.join(this.chapterDir(gameId, chapterId), `source-${assertSafeId(resolvedId, '原文 ID')}.txt`);
    if (!fs.existsSync(txtPath)) throw new Error('原文快照文件不存在');
    const text = fs.readFileSync(txtPath, 'utf-8').replace(/\r\n/g, '\n').replace(/\n$/, '');
    const actualHash = crypto.createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16);
    if (actualHash !== resolvedId) {
      throw new Error('原文快照校验失败：内容与 sourceId 不一致');
    }
    const rangesPath = path.join(this.chapterDir(gameId, chapterId), `source-${resolvedId}.jsonl`);
    const ranges: ChapterSourceSnapshot['ranges'] = fs.existsSync(rangesPath)
      ? fs
          .readFileSync(rangesPath, 'utf-8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    return {
      id: resolvedId,
      text,
      lineCount: text ? text.split('\n').length : 0,
      ranges,
    };
  }

  writeArchiveDraft(gameId: string, chapterId: string, draft: ArchiveDraftState): string {
    const dir = this.chapterDraftDir(gameId, chapterId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'ARCHIVE_DRAFT.md');
    const customTitle = draft.title?.trim();
    writeFileAtomic(
      file,
      serializeMarkdownDocument({
        frontmatter: {
          sourceId: draft.sourceId,
          ...(customTitle ? { chapterTitle: customTitle } : {}),
          subjects: draft.subjects,
          eventTransfers: draft.eventTransfers,
        },
        title: customTitle || '章节归档草稿',
        sections: [
          ['事件记录', formatEventsSection(draft.events)],
          ['接续状态', draft.continuation.trim()],
        ],
      }),
    );
    const changesDir = path.join(dir, 'changes');
    fs.rmSync(changesDir, { recursive: true, force: true });
    if (draft.changes.length > 0) {
      fs.mkdirSync(changesDir, { recursive: true });
      draft.changes.forEach((change, idx) => {
        const sections: [string, string][] =
          change.type === 'location'
            ? [
                ['空间结构', change.structure?.trim() ?? ''],
                ['氛围与细节', change.atmosphere?.trim() ?? ''],
              ]
            : [['设定内容', change.content?.trim() ?? '']];
        writeFileAtomic(
          path.join(changesDir, `${String(idx + 1).padStart(2, '0')}-${change.type}-${change.id}.md`),
          serializeMarkdownDocument({
            frontmatter: {
              type: change.type,
              id: change.id,
              ...(change.title ? { title: change.title } : {}),
              ...(change.ownerIds ? { ownerIds: change.ownerIds } : {}),
            },
            title: change.title || change.id,
            sections,
          }),
        );
      });
    }
    return file;
  }

  private readDraftSettingChanges(gameId: string, draftDir: string): ArchiveSettingChange[] {
    const changes: ArchiveSettingChange[] = [];
    const changesDir = path.join(draftDir, 'changes');
    if (!fs.existsSync(changesDir)) return changes;
    for (const entry of fs.readdirSync(changesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const cDoc = parseMarkdownDocument(fs.readFileSync(path.join(changesDir, entry.name), 'utf-8'));
      const type = String(cDoc.frontmatter.type ?? '').trim() as ArchiveSettingChange['type'];
      const id = String(cDoc.frontmatter.id ?? '').trim();
      if (!['world', 'character', 'location', 'world_setting'].includes(type) || !id) {
        throw new Error(`设定变更文件 ${entry.name} 缺少合法的 type 或 id`);
      }
      if (type === 'location') {
        const structure = sectionOf(cDoc, ['空间结构']).trim();
        const atmosphere = sectionOf(cDoc, ['氛围与细节', '氛围与风物']).trim();
        if (!structure || !atmosphere) {
          throw new Error(`场景设定变更 ${id} 必须同时包含「## 空间结构」与「## 氛围与细节」`);
        }
        if (!fs.existsSync(path.join(this.scenesDir(gameId), `${id}.md`))) {
          throw new Error(`待更新的场景不存在：${id}`);
        }
        changes.push({ type, id, structure, atmosphere });
      } else {
        const content = (sectionOf(cDoc, ['设定内容', '设定说明']) || cDoc.body).trim();
        if (!content) throw new Error(`设定变更 ${id} 内容不能为空`);
        if (type === 'world' && id !== 'world') throw new Error('世界总览变更的 id 必须为 world');
        if (type === 'character' && !this.hasCharacter(gameId, id)) throw new Error(`待更新的人物不存在：${id}`);
        const title = typeof cDoc.frontmatter.title === 'string' ? cDoc.frontmatter.title.trim() : cDoc.title || id;
        const ownerIds = asStringArray(cDoc.frontmatter.ownerIds);
        changes.push({ type, id, title, ...(ownerIds.length > 0 ? { ownerIds } : {}), content });
      }
    }
    return changes;
  }

  /**
   * Read an in-progress `ARCHIVE_DRAFT.md` (allowing empty `events` or `continuation` while tools assemble it).
   * Returns `null` when `ARCHIVE_DRAFT.md` does not exist yet or belongs to an older `sourceId`.
   */
  readArchiveDraftState(gameId: string, chapterId: string): ArchiveDraftState | null {
    const chapter = this.readChapter(gameId, chapterId);
    const draftDir = this.chapterDraftDir(gameId, chapterId);
    const file = path.join(draftDir, 'ARCHIVE_DRAFT.md');
    if (!fs.existsSync(file)) return null;
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const sourceId = typeof doc.frontmatter.sourceId === 'string' ? doc.frontmatter.sourceId.trim() : '';
    if (!sourceId || sourceId !== chapter.sourceId) return null;

    const fmTitle = typeof doc.frontmatter.chapterTitle === 'string' ? doc.frontmatter.chapterTitle.trim() : '';
    const h1Title = doc.title && doc.title !== '章节归档草稿' ? doc.title.trim() : '';
    const title = fmTitle || h1Title || undefined;

    const rawSubjects = Array.isArray(doc.frontmatter.subjects) ? doc.frontmatter.subjects : [];
    const subjects: SubjectRecord[] = [];
    for (const item of rawSubjects) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = String(rec.id ?? '').trim();
      const name = String(rec.name ?? '').trim();
      const kind = String(rec.kind ?? 'individual').trim() as SubjectKind;
      const knownFacts = String(rec.knownFacts ?? '').trim();
      const heldItemsAndInfo = typeof rec.heldItemsAndInfo === 'string' ? rec.heldItemsAndInfo.trim() : '';
      if (!id || !name || !(SUBJECT_KINDS as readonly string[]).includes(kind) || !knownFacts) continue;
      subjects.push({ id, name, kind, knownFacts, ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}) });
    }

    const rawTransfers = Array.isArray(doc.frontmatter.eventTransfers) ? doc.frontmatter.eventTransfers : [];
    const eventTransfers: ArchiveEventTransfer[] = [];
    for (const item of rawTransfers) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const fromSubjectId = String(rec.fromSubjectId ?? '').trim();
      const toCharacterId = String(rec.toCharacterId ?? '').trim();
      if (fromSubjectId && toCharacterId && fromSubjectId !== toCharacterId) {
        eventTransfers.push({ fromSubjectId, toCharacterId });
      }
    }

    const events = parseEventsSection(sectionOf(doc, ['事件记录']), chapterId);
    const continuation = sectionOf(doc, ['接续状态']).trim();
    let changes: ArchiveSettingChange[] = [];
    try {
      changes = this.readDraftSettingChanges(gameId, draftDir);
    } catch {
      changes = [];
    }

    return {
      sourceId,
      ...(title ? { title } : {}),
      continuation,
      events,
      subjects,
      eventTransfers,
      changes,
    };
  }

  parseArchiveDraft(
    gameId: string,
    chapterId: string,
    options?: { enforceConciseLength?: boolean },
  ): ArchiveDraftState {
    const chapter = this.readChapter(gameId, chapterId);
    const draftDir = this.chapterDraftDir(gameId, chapterId);
    const file = path.join(draftDir, 'ARCHIVE_DRAFT.md');
    if (!fs.existsSync(file)) {
      throw new Error(
        '尚未生成章节归档草稿 ARCHIVE_DRAFT.md，请先调用 record_archive_event 登记事件并调用 update_archive_overview 填写接续状态',
      );
    }
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const sourceId = typeof doc.frontmatter.sourceId === 'string' ? doc.frontmatter.sourceId.trim() : '';
    if (!sourceId || sourceId !== chapter.sourceId) {
      throw new Error(`ARCHIVE_DRAFT.md 的 sourceId (${sourceId || '空'}) 与当前章节原文 (${chapter.sourceId}) 不匹配`);
    }
    const source = this.readChapterSource(gameId, chapterId, sourceId);

    const fmTitle = typeof doc.frontmatter.chapterTitle === 'string' ? doc.frontmatter.chapterTitle.trim() : '';
    const h1Title = doc.title && doc.title !== '章节归档草稿' ? doc.title.trim() : '';
    const title = fmTitle || h1Title || undefined;

    const rawSubjects = Array.isArray(doc.frontmatter.subjects) ? doc.frontmatter.subjects : [];
    const subjects: SubjectRecord[] = rawSubjects.map((item) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const id = assertSafeId(String(rec.id ?? ''), '主体 ID');
      if (id === 'protagonist') throw new Error('章节整理不能修改玩家自身角色资料 (protagonist)');
      const name = String(rec.name ?? '').trim();
      const kind = String(rec.kind ?? 'individual').trim() as SubjectKind;
      const knownFacts = String(rec.knownFacts ?? '').trim();
      const heldItemsAndInfo = typeof rec.heldItemsAndInfo === 'string' ? rec.heldItemsAndInfo.trim() : '';
      if (!name || !knownFacts) {
        throw new Error(`主体变更项 ${id} 缺少有效的 name 或 knownFacts`);
      }
      if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) {
        throw new Error(`主体变更项 ${id} 的 kind (${kind}) 无效，允许值为：${SUBJECT_KINDS.join(' / ')}`);
      }
      return { id, name, kind, knownFacts, ...(heldItemsAndInfo ? { heldItemsAndInfo } : {}) };
    });

    const rawTransfers = Array.isArray(doc.frontmatter.eventTransfers) ? doc.frontmatter.eventTransfers : [];
    const seenFrom = new Set<string>();
    const eventTransfers: ArchiveEventTransfer[] = rawTransfers.map((item) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const fromSubjectId = String(rec.fromSubjectId ?? '').trim();
      const toCharacterId = String(rec.toCharacterId ?? '').trim();
      if (!fromSubjectId || !toCharacterId || fromSubjectId === toCharacterId) {
        throw new Error('eventTransfers 必须包含不同的 fromSubjectId 与 toCharacterId');
      }
      if (seenFrom.has(fromSubjectId)) {
        throw new Error(`重复的事件转移来源：${fromSubjectId}`);
      }
      seenFrom.add(fromSubjectId);
      if (!this.hasSubject(gameId, fromSubjectId) || this.hasCharacter(gameId, fromSubjectId) || fromSubjectId === 'protagonist') {
        throw new Error(`事件转移来源必须是已有简单主体：${fromSubjectId}`);
      }
      if (!this.hasCharacter(gameId, toCharacterId)) {
        throw new Error(`事件转移目标必须是已有完整人物：${toCharacterId}`);
      }
      return { fromSubjectId, toCharacterId };
    });

    const changes = this.readDraftSettingChanges(gameId, draftDir);

    if (chapter.kind === 'episode' && (subjects.length > 0 || eventTransfers.length > 0 || changes.length > 0)) {
      throw new Error('单元剧不能新增或修改主体、转移事迹或发布设定变更');
    }

    // Build effective subject ID set after proposed additions & transfers
    const effectiveSubjectIds = new Set(this.listSubjects(gameId).map((s) => s.id));
    for (const s of subjects) effectiveSubjectIds.add(s.id);
    for (const t of eventTransfers) effectiveSubjectIds.delete(t.fromSubjectId);

    const events = parseEventsSection(sectionOf(doc, ['事件记录']), chapterId).map((evt) => {
      const mappedOwners = [
        ...new Set(
          evt.ownerIds.map((id) => eventTransfers.find((t) => t.fromSubjectId === id)?.toCharacterId ?? id),
        ),
      ];
      const mappedParticipants = evt.participantIds
        ? [
            ...new Set(
              evt.participantIds
                .map((id) => eventTransfers.find((t) => t.fromSubjectId === id)?.toCharacterId ?? id)
                .filter((id) => !mappedOwners.includes(id)),
            ),
          ]
        : undefined;
      return {
        ...evt,
        ownerIds: mappedOwners,
        ...(mappedParticipants && mappedParticipants.length > 0 ? { participantIds: mappedParticipants } : {}),
      };
    });

    this.validateEventsAgainstSource(events, effectiveSubjectIds, source.lineCount, {
      enforceConciseLength: options?.enforceConciseLength,
      sourceText: source.text,
    });
    const continuation = sectionOf(doc, ['接续状态']).trim();
    if (!continuation) {
      throw new Error('章节归档草稿缺少「接续状态」，请调用 update_archive_overview 填写本章收尾时的即时处境');
    }

    return {
      sourceId,
      ...(title ? { title } : {}),
      continuation,
      events,
      subjects,
      eventTransfers,
      changes,
    };
  }

  validateEventsAgainstSource(
    events: readonly EventLogRecord[],
    validSubjectIds: ReadonlySet<string>,
    lineCount: number,
    options?: { enforceConciseLength?: boolean; sourceText?: string },
  ): void {
    if (events.length === 0) {
      throw new Error('章节事件记录不能为空');
    }
    const seenIds = new Set<string>();
    for (const evt of events) {
      if (!evt.id.trim() || seenIds.has(evt.id)) {
        throw new Error(`事件 ID 无效或重复：${evt.id}`);
      }
      seenIds.add(evt.id);
      if (!evt.text.trim()) {
        throw new Error(`事件 ${evt.id} 正文不能为空`);
      }
      if (evt.ownerIds.length === 0) {
        throw new Error(`事件 ${evt.id} 必须指定至少一个归属主体 (owners)`);
      }
      for (const ownerId of evt.ownerIds) {
        if (!validSubjectIds.has(ownerId)) {
          throw new Error(`事件 ${evt.id} 引用了不存在的归属主体：${ownerId}`);
        }
      }
      for (const pid of evt.participantIds ?? []) {
        if (!validSubjectIds.has(pid)) {
          throw new Error(`事件 ${evt.id} 引用了不存在的参与主体：${pid}`);
        }
      }
      if (evt.sourceRanges.length === 0) {
        throw new Error(`事件 ${evt.id} 必须标注原文行号范围 (lines)`);
      }
      for (const range of evt.sourceRanges) {
        if (
          !Number.isInteger(range.startLine) ||
          !Number.isInteger(range.endLine) ||
          range.startLine < 1 ||
          range.endLine < range.startLine ||
          range.endLine > lineCount
        ) {
          throw new Error(
            `事件 ${evt.id} 的原文行号范围 ${range.startLine}:${range.endLine} 超出有效范围 (1..${lineCount})`,
          );
        }
      }
      if (options?.enforceConciseLength && options.sourceText !== undefined) {
        assertConciseEventLogText(evt.id, evt.text, options.sourceText, evt.sourceRanges);
      }
    }
  }

  publishChapterArchive(gameId: string, chapterId: string, expectedRevision?: number): ChapterRecord {
    const chapter = this.readChapter(gameId, chapterId);
    if (chapter.status === 'archived') return chapter;
    if (expectedRevision !== undefined && chapter.revision !== expectedRevision) {
      throw new Error('章节状态已变化，请刷新后确认');
    }
    const draft = this.parseArchiveDraft(gameId, chapterId);

    // 1. Upsert simple/updated subjects
    for (const subj of draft.subjects) {
      this.upsertSubject(gameId, subj);
    }

    // 2. Apply event transfers across existing chapters & entities
    for (const transfer of draft.eventTransfers) {
      this.transferSubjectReferences(gameId, transfer.fromSubjectId, transfer.toCharacterId);
    }

    // 3. Apply setting changes directly to Markdown files
    for (const change of draft.changes) {
      if (change.type === 'world') {
        this.writeWorldMd(gameId, change.content!);
      } else if (change.type === 'character') {
        const filePath = path.join(this.charactersDir(gameId), `${change.id}.md`);
        const existingDoc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
        const nextDoc = parseMarkdownDocument(change.content!);
        writeFileAtomic(
          filePath,
          serializeMarkdownDocument({
            frontmatter: existingDoc.frontmatter,
            title: nextDoc.title || existingDoc.title,
            preamble: nextDoc.preamble,
            sections: [...nextDoc.sections.entries()],
          }),
        );
      } else if (change.type === 'location') {
        const filePath = path.join(this.scenesDir(gameId), `${change.id}.md`);
        const existingDoc = parseMarkdownDocument(fs.readFileSync(filePath, 'utf-8'));
        writeFileAtomic(
          filePath,
          serializeMarkdownDocument({
            frontmatter: existingDoc.frontmatter,
            title: existingDoc.title,
            sections: [
              ['空间结构', change.structure!],
              ['氛围与细节', change.atmosphere!],
            ],
          }),
        );
      } else if (change.type === 'world_setting') {
        const existingFile = path.join(this.settingsDir(gameId), `${change.id}.md`);
        const existingOwners = fs.existsSync(existingFile)
          ? asStringArray(parseMarkdownDocument(fs.readFileSync(existingFile, 'utf-8')).frontmatter.ownerIds)
          : [];
        this.upsertWorldSetting(gameId, {
          id: change.id,
          title: change.title || change.id,
          ownerIds: change.ownerIds && change.ownerIds.length > 0 ? change.ownerIds : existingOwners,
          content: change.content!,
        });
      }
    }

    // 4. Commit archived CHAPTER.md (reload latest revision in case transfers bumped it)
    const latest = this.readChapter(gameId, chapterId);
    const archived = this.saveChapterRecord(gameId, {
      ...latest,
      ...(draft.title?.trim() ? { title: draft.title.trim() } : {}),
      status: 'archived',
      revision: latest.revision + 1,
      summarySessionId: undefined,
      continuation: draft.continuation,
      events: draft.events,
    });
    fs.rmSync(this.chapterDraftDir(gameId, chapterId), { recursive: true, force: true });
    return archived;
  }

  editArchivedChapter(
    gameId: string,
    chapterId: string,
    input: { revision: number; events: EventLogRecord[]; continuation: string },
  ): ChapterRecord {
    const chapter = this.readChapter(gameId, chapterId);
    if (chapter.status !== 'archived') throw new Error('只能编辑已归档章节的事件');
    if (chapter.revision !== input.revision) {
      throw new Error('章节记录已更新，请刷新后重试');
    }
    const source = this.readChapterSource(gameId, chapterId);
    const validSubjectIds = new Set(this.listSubjects(gameId).map((s) => s.id));
    const normalizedEvents = input.events.map((evt, idx) => ({
      id: evt.id?.trim() || `evt-${idx + 1}`,
      chapterId,
      text: evt.text.trim(),
      ownerIds: [...new Set(evt.ownerIds.map((id) => id.trim()).filter(Boolean))],
      ...(evt.participantIds && evt.participantIds.length > 0
        ? { participantIds: [...new Set(evt.participantIds.map((id) => id.trim()).filter(Boolean))] }
        : {}),
      sourceRanges: evt.sourceRanges,
    }));
    this.validateEventsAgainstSource(normalizedEvents, validSubjectIds, source.lineCount);
    return this.saveChapterRecord(gameId, {
      ...chapter,
      revision: chapter.revision + 1,
      continuation: input.continuation.trim(),
      events: normalizedEvents,
    });
  }

  listArchivedEvents(
    gameId: string,
    filter: { subjectId?: string; chapterId?: string } = {},
  ): EventLogRecord[] {
    const chapters = this.listChapters(gameId).filter(
      (c) => c.status === 'archived' && (!filter.chapterId || c.id === filter.chapterId),
    );
    const all = chapters.flatMap((c) => c.events);
    if (!filter.subjectId) return all;
    return all.filter(
      (e) => e.ownerIds.includes(filter.subjectId!) || (e.participantIds ?? []).includes(filter.subjectId!),
    );
  }

  // ── Turn Checkpoints (`chapters/<chapterId>/turns.jsonl`) ───────────────────

  appendTurnCheckpoint(gameId: string, checkpoint: TurnCheckpoint): void {
    const dir = this.chapterDir(gameId, checkpoint.chapterId);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'turns.jsonl'), `${JSON.stringify(checkpoint)}\n`, 'utf-8');
  }

  listTurnCheckpoints(gameId: string, chapterId?: string): TurnCheckpoint[] {
    const chapters = chapterId
      ? [chapterId]
      : this.listChapters(gameId).map((c) => c.id);
    const result: TurnCheckpoint[] = [];
    for (const cid of chapters) {
      const file = path.join(this.chapterDir(gameId, cid), 'turns.jsonl');
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        result.push(JSON.parse(line) as TurnCheckpoint);
      }
    }
    return result;
  }

  // ── Observer Persistence, POP v1 Event Log & 16-File Inheritance ────────────

  ensureObserverDirectories(gameId: string): void {
    const playerRoot = this.playerDir(gameId);
    fs.mkdirSync(playerRoot, { recursive: true });
    fs.mkdirSync(this.observerEventsDir(gameId), { recursive: true });
    const profilePath = path.join(playerRoot, 'PROFILE.md');
    if (!fs.existsSync(profilePath)) {
      writeFileAtomic(profilePath, '# 阅读偏好画像\n');
    }
    for (const domain of OBSERVER_DOMAINS) {
      const dir = this.observerDir(gameId, domain);
      fs.mkdirSync(dir, { recursive: true });
      for (const [fileName, heading] of [
        ['MEMORY.md', '# 长期偏好记忆'],
        ['HYPOTHESES.md', '# 待验证偏好假设'],
        ['SUMMARY.md', '# 当前偏好摘要'],
      ] as const) {
        const p = path.join(dir, fileName);
        if (!fs.existsSync(p)) {
          writeFileAtomic(p, `${heading}\n`);
        }
      }
    }
  }

  readObserverDocs(
    gameId: string,
    domain: ObserverDomain,
  ): { memoryMd: string; hypothesesMd: string; summaryMd: string } {
    this.ensureObserverDirectories(gameId);
    const dir = this.observerDir(gameId, domain);
    return {
      memoryMd: fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8'),
      hypothesesMd: fs.readFileSync(path.join(dir, 'HYPOTHESES.md'), 'utf-8'),
      summaryMd: fs.readFileSync(path.join(dir, 'SUMMARY.md'), 'utf-8'),
    };
  }

  readAllObserverSummaries(gameId: string): Record<ObserverDomain, string> {
    this.ensureObserverDirectories(gameId);
    return Object.fromEntries(
      OBSERVER_DOMAINS.map((domain) => [
        domain,
        fs.readFileSync(path.join(this.observerDir(gameId, domain), 'SUMMARY.md'), 'utf-8'),
      ]),
    ) as Record<ObserverDomain, string>;
  }

  readProfileMd(gameId: string): string {
    this.ensureObserverDirectories(gameId);
    return fs.readFileSync(path.join(this.playerDir(gameId), 'PROFILE.md'), 'utf-8');
  }

  rebuildProfileMd(gameId: string): string {
    const summaries = this.readAllObserverSummaries(gameId);
    const domainLabels: Record<ObserverDomain, string> = {
      character: '人物偏好',
      plot: '情节偏好',
      world: '世界观偏好',
      scene: '场景偏好',
      writing: '文笔偏好',
    };
    const sections: [string, string][] = [];
    for (const domain of OBSERVER_DOMAINS) {
      const doc = parseMarkdownDocument(summaries[domain]);
      const body = [doc.preamble, ...[...doc.sections.entries()].map(([h, c]) => `### ${h}\n${c}`)]
        .filter(Boolean)
        .join('\n\n')
        .trim();
      if (body) {
        sections.push([domainLabels[domain], body]);
      }
    }
    const nextMd = serializeMarkdownDocument({
      title: '阅读偏好画像',
      sections,
    });
    writeFileAtomic(path.join(this.playerDir(gameId), 'PROFILE.md'), nextMd);
    return nextMd;
  }

  /**
   * Copy strictly the 16 preference Markdown files (`PROFILE.md` + 5 domains x `{MEMORY,HYPOTHESES,SUMMARY}.md`).
   */
  inheritPlayerPreferences(sourceGameId: string, targetGameId: string): void {
    if (!this.hasGame(sourceGameId)) {
      throw new Error(`继承来源篇章不存在：${sourceGameId}`);
    }
    this.ensureObserverDirectories(sourceGameId);
    this.ensureObserverDirectories(targetGameId);

    const srcPlayer = this.playerDir(sourceGameId);
    const dstPlayer = this.playerDir(targetGameId);
    writeFileAtomic(path.join(dstPlayer, 'PROFILE.md'), fs.readFileSync(path.join(srcPlayer, 'PROFILE.md'), 'utf-8'));

    for (const domain of OBSERVER_DOMAINS) {
      const srcDir = this.observerDir(sourceGameId, domain);
      const dstDir = this.observerDir(targetGameId, domain);
      for (const name of ['MEMORY.md', 'HYPOTHESES.md', 'SUMMARY.md'] as const) {
        writeFileAtomic(path.join(dstDir, name), fs.readFileSync(path.join(srcDir, name), 'utf-8'));
      }
    }
  }

  appendObservationEvent(
    gameId: string,
    input: Omit<ObservationEnvelope, 'schemaVersion' | 'eventId' | 'gameId' | 'createdAt'> & { eventId?: string },
  ): ObservationEnvelope {
    this.ensureObserverDirectories(gameId);
    const envelope: ObservationEnvelope = {
      schemaVersion: 1,
      eventId: input.eventId ?? `evt-${crypto.randomUUID().slice(0, 12)}`,
      kind: input.kind,
      domain: input.domain,
      gameId,
      ...(input.chapterId ? { chapterId: input.chapterId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      createdAt: new Date().toISOString(),
      sourceRefs: input.sourceRefs,
      ...(input.target ? { target: input.target } : {}),
      payload: input.payload,
    };
    fs.appendFileSync(
      path.join(this.observerEventsDir(gameId), 'events.jsonl'),
      `${JSON.stringify(envelope)}\n`,
      'utf-8',
    );
    return envelope;
  }

  listObservationEvents(gameId: string): ObservationEnvelope[] {
    const file = path.join(this.observerEventsDir(gameId), 'events.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ObservationEnvelope);
  }

  recordFeedback(input: {
    gameId: string;
    chapterId?: string;
    turnId?: string;
    uiEntry: FeedbackUiEntry;
    target: FeedbackTarget;
    domain: ObserverDomain | 'shared';
    polarity: FeedbackPolarity;
    continueSeeingRating?: 'more' | 'normal' | 'less';
    exploreMore?: boolean;
    freeText?: string;
    scope?: 'current_game' | 'long_term';
  }): ObservationEnvelope {
    return this.appendObservationEvent(input.gameId, {
      kind: 'Feedback',
      domain: input.domain,
      chapterId: input.chapterId,
      turnId: input.turnId,
      sourceRefs: [input.target.id],
      target: input.target,
      payload: {
        uiEntry: input.uiEntry,
        polarity: input.polarity,
        ...(input.continueSeeingRating ? { continueSeeingRating: input.continueSeeingRating } : {}),
        ...(input.exploreMore !== undefined ? { exploreMore: input.exploreMore } : {}),
        freeText: input.freeText ?? '',
        scope: input.scope ?? 'long_term',
      },
    });
  }

  saveTextSnapshot(
    gameId: string,
    snapshot: { messageId: string; chapterId?: string; turnId?: string; text: string },
  ): void {
    this.ensureObserverDirectories(gameId);
    fs.appendFileSync(
      path.join(this.observerEventsDir(gameId), 'text-snapshots.jsonl'),
      `${JSON.stringify({ ...snapshot, createdAt: new Date().toISOString() })}\n`,
      'utf-8',
    );
  }

  readTextSnapshot(gameId: string, messageId: string): string | undefined {
    const file = path.join(this.observerEventsDir(gameId), 'text-snapshots.jsonl');
    if (!fs.existsSync(file)) return undefined;
    let found: string | undefined;
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as { messageId: string; text: string };
      if (parsed.messageId === messageId) found = parsed.text;
    }
    return found;
  }

  // ── Dashboard State Aggregation ─────────────────────────────────────────────

  buildDashboardState(options: {
    gameId?: string;
    chapterId?: string;
    feedbackFailures?: FeedbackFailureNotice[];
    effectiveMessageIds?: ReadonlySet<string>;
  } = {}): DashboardState {
    const games = this.listGames();
    const selectedId = options.gameId ?? games[0]?.gameId;
    if (!selectedId || !this.hasGame(selectedId)) {
      return {
        game: null,
        games,
        cards: [],
        worldFiles: { worldMd: '', directionMd: '' },
        playerCharacter: null,
        summaries: { character: '', plot: '', world: '', scene: '', writing: '' },
        profileMd: '',
        checkpoints: [],
        feedbackFailures: [],
        subjects: [],
        eventLogs: [],
        sceneState: null,
        chapters: [],
      };
    }

    const game = this.getGame(selectedId);
    const chapters = this.listChapters(selectedId);
    const chapter = options.chapterId ? chapters.find((c) => c.id === options.chapterId) : undefined;
    let checkpoints = this.listTurnCheckpoints(selectedId, chapter?.id);
    if (options.effectiveMessageIds) {
      checkpoints = checkpoints.filter((c) => options.effectiveMessageIds!.has(c.assistantMessageId));
    }

    return {
      game,
      games,
      cards: this.listEntityCards(selectedId),
      worldFiles: {
        worldMd: this.readWorldMd(selectedId),
        directionMd: this.readDirectionMd(selectedId),
      },
      playerCharacter: this.readPlayerCharacter(selectedId),
      summaries: this.readAllObserverSummaries(selectedId),
      profileMd: this.readProfileMd(selectedId),
      checkpoints,
      feedbackFailures: options.feedbackFailures ?? [],
      subjects: this.listSubjects(selectedId),
      eventLogs: this.listArchivedEvents(selectedId),
      sceneState: chapter ? this.getScenePosition(selectedId, chapter.id) : null,
      chapters,
      ...(chapter ? { chapter } : {}),
      ...(chapter?.activeWish ? { activeWish: chapter.activeWish } : {}),
    };
  }

  // ── Chapter Flow State (`chapters/<chapterId>/flow/`) & Staging Proposals ────

  writeFlowProposal(gameId: string, reviewId: string, proposal: FlowProposalRecord): string {
    const dir = this.stagingDir(gameId, reviewId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'PROPOSAL.md');
    writeFileAtomic(
      file,
      serializeMarkdownDocument({
        title: '剧情流向节点方案',
        sections: [
          ['剧情情绪比较', proposal.emotionalComparison.trim()],
          ['剧情逻辑比较', proposal.logicalComparison.trim()],
          ['节点序列', formatFlowNodesSection(proposal.nodes)],
        ],
      }),
    );
    return file;
  }

  parseFlowProposal(gameId: string, reviewId: string): FlowProposalRecord {
    const file = path.join(this.stagingDir(gameId, reviewId), 'PROPOSAL.md');
    if (!fs.existsSync(file)) {
      throw new Error('未找到剧情流向提案文件 PROPOSAL.md，请先在当前目录写入 PROPOSAL.md');
    }
    const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
    const emotionalComparison = sectionOf(doc, ['剧情情绪比较', '剧情情绪']).trim();
    const logicalComparison = sectionOf(doc, ['剧情逻辑比较', '剧情逻辑']).trim();
    const nodes = parseFlowNodesSection(sectionOf(doc, ['节点序列', '过渡节点']));

    if (!emotionalComparison) {
      throw new Error('PROPOSAL.md 必须包含非空的「## 剧情情绪比较」章节');
    }
    if (!logicalComparison) {
      throw new Error('PROPOSAL.md 必须包含非空的「## 剧情逻辑比较」章节');
    }
    if (nodes.length === 0) {
      throw new Error(
        'PROPOSAL.md 的「## 节点序列」必须包含至少一个节点（格式如：### [node-1] maxTurns: 3 | owners: 主体名称）',
      );
    }

    const seenIds = new Set<string>();
    const normalizedNodes: FlowNodeRecord[] = nodes.map((node, idx) => {
      const id = node.id.trim() || `node-${idx + 1}`;
      if (seenIds.has(id)) {
        throw new Error(`PROPOSAL.md 包含重复的节点编号：${id}`);
      }
      seenIds.add(id);
      if (node.ownerNames.length === 0) {
        throw new Error(
          `节点 ${id} 必须显式指定至少一个关联主体（owners: 具体人物/组织/造物/自然主体名称）`,
        );
      }
      if (!node.summary.trim()) {
        throw new Error(`节点 ${id} 的描述内容不能为空`);
      }
      return {
        id,
        maxTurns: node.maxTurns,
        ownerNames: node.ownerNames,
        summary: node.summary.trim(),
      };
    });

    return {
      emotionalComparison,
      logicalComparison,
      nodes: normalizedNodes,
    };
  }

  ensureChapterFlowSummary(gameId: string, chapterId: string): string {
    const dir = this.chapterFlowDir(gameId, chapterId);
    fs.mkdirSync(dir, { recursive: true });
    const summaryPath = path.join(dir, 'FLOW_SUMMARY.md');
    if (!fs.existsSync(summaryPath)) {
      writeFileAtomic(summaryPath, '# 本章心愿流向观察总结\n');
    }
    return summaryPath;
  }

  readChapterFlowSummary(gameId: string, chapterId: string): string {
    const summaryPath = path.join(this.chapterFlowDir(gameId, chapterId), 'FLOW_SUMMARY.md');
    if (!fs.existsSync(summaryPath)) return '';
    return fs.readFileSync(summaryPath, 'utf-8');
  }

  writeChapterFlowSummary(gameId: string, chapterId: string, content: string): void {
    const dir = this.chapterFlowDir(gameId, chapterId);
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, 'FLOW_SUMMARY.md'), content);
  }

  readChapterFlow(gameId: string, chapterId: string): ChapterFlowState | null {
    const flowPath = path.join(this.chapterFlowDir(gameId, chapterId), 'FLOW.md');
    if (!fs.existsSync(flowPath)) return null;
    try {
      const doc = parseMarkdownDocument(fs.readFileSync(flowPath, 'utf-8'));
      const fm = doc.frontmatter;
      const wishId = typeof fm.wishId === 'string' && fm.wishId.trim() ? fm.wishId.trim() : 'wish-1';
      const status: 'active' | 'completed' = fm.status === 'completed' ? 'completed' : 'active';
      const createdAt =
        typeof fm.createdAt === 'string' && fm.createdAt.trim()
          ? fm.createdAt.trim()
          : new Date(0).toISOString();
      const wishStartSeq = typeof fm.wishStartSeq === 'number' ? fm.wishStartSeq : 0;
      const lastDesignSeq = typeof fm.lastDesignSeq === 'number' ? fm.lastDesignSeq : wishStartSeq;
      const lastAdvanceSeq = typeof fm.lastAdvanceSeq === 'number' ? fm.lastAdvanceSeq : undefined;
      const currentNodeIndex =
        typeof fm.currentNodeIndex === 'number' && fm.currentNodeIndex >= 0 ? fm.currentNodeIndex : 0;
      const turnCounter =
        typeof fm.turnCounter === 'number' && fm.turnCounter >= 0 ? fm.turnCounter : 0;
      const designVersion =
        typeof fm.designVersion === 'number' && fm.designVersion >= 1 ? fm.designVersion : 1;

      const wish = sectionOf(doc, ['玩家心愿']).trim();
      const emotionalComparison = sectionOf(doc, ['剧情情绪比较', '剧情情绪']).trim();
      const logicalComparison = sectionOf(doc, ['剧情逻辑比较', '剧情逻辑']).trim();
      const nodes = parseFlowNodesSection(sectionOf(doc, ['节点序列', '过渡节点']));
      if (!wish || nodes.length === 0) return null;

      return {
        wishId,
        wish,
        status,
        createdAt,
        wishStartSeq,
        lastDesignSeq,
        ...(lastAdvanceSeq !== undefined ? { lastAdvanceSeq } : {}),
        currentNodeIndex: Math.min(currentNodeIndex, Math.max(0, nodes.length - 1)),
        turnCounter,
        designVersion,
        emotionalComparison,
        logicalComparison,
        nodes,
      };
    } catch {
      return null;
    }
  }

  writeChapterFlow(gameId: string, chapterId: string, state: ChapterFlowState): ChapterFlowState {
    const dir = this.chapterFlowDir(gameId, chapterId);
    fs.mkdirSync(dir, { recursive: true });
    this.ensureChapterFlowSummary(gameId, chapterId);
    const flowPath = path.join(dir, 'FLOW.md');
    writeFileAtomic(
      flowPath,
      serializeMarkdownDocument({
        frontmatter: {
          wishId: state.wishId,
          status: state.status,
          createdAt: state.createdAt,
          wishStartSeq: state.wishStartSeq,
          lastDesignSeq: state.lastDesignSeq,
          lastAdvanceSeq: state.lastAdvanceSeq ?? null,
          currentNodeIndex: state.currentNodeIndex,
          turnCounter: state.turnCounter,
          designVersion: state.designVersion,
        },
        title: '本章剧情流向节点',
        sections: [
          ['玩家心愿', state.wish.trim()],
          ['剧情情绪比较', state.emotionalComparison.trim()],
          ['剧情逻辑比较', state.logicalComparison.trim()],
          ['节点序列', formatFlowNodesSection(state.nodes)],
        ],
      }),
    );
    return this.readChapterFlow(gameId, chapterId)!;
  }

  promoteFlowProposal(
    gameId: string,
    chapterId: string,
    reviewId: string,
    options: {
      wish: string;
      wishId?: string;
      wishStartSeq?: number;
      lastDesignSeq?: number;
    },
  ): ChapterFlowState {
    const proposal = this.parseFlowProposal(gameId, reviewId);
    const existing = this.readChapterFlow(gameId, chapterId);
    const isRedesign = Boolean(options.wishId && existing && existing.wishId === options.wishId);

    const wishId = isRedesign
      ? existing!.wishId
      : assertSafeId(options.wishId ?? `wish-${crypto.randomUUID().slice(0, 8)}`, '心愿 ID');
    const createdAt = isRedesign ? existing!.createdAt : new Date().toISOString();
    const wishStartSeq = isRedesign ? existing!.wishStartSeq : (options.wishStartSeq ?? 0);
    const lastDesignSeq = options.lastDesignSeq ?? options.wishStartSeq ?? wishStartSeq;
    const designVersion = isRedesign ? existing!.designVersion + 1 : 1;

    const saved = this.writeChapterFlow(gameId, chapterId, {
      wishId,
      wish: options.wish.trim(),
      status: 'active',
      createdAt,
      wishStartSeq,
      lastDesignSeq,
      currentNodeIndex: 0,
      turnCounter: 0,
      designVersion,
      emotionalComparison: proposal.emotionalComparison,
      logicalComparison: proposal.logicalComparison,
      nodes: proposal.nodes,
    });

    fs.rmSync(this.stagingDir(gameId, reviewId), { recursive: true, force: true });
    return saved;
  }

  advanceChapterFlowNode(
    gameId: string,
    chapterId: string,
    operationSeq?: number,
  ): {
    status: 'advanced' | 'completed';
    completedNode: FlowNodeRecord;
    currentNode: FlowNodeRecord | null;
    flow: ChapterFlowState;
  } {
    const current = this.readChapterFlow(gameId, chapterId);
    if (!current || current.status !== 'active') {
      throw new Error('当前章节没有进行中的剧情流向节点');
    }
    const completedNode = current.nodes[current.currentNodeIndex]!;
    const nextIdx = current.currentNodeIndex + 1;

    if (nextIdx >= current.nodes.length) {
      const updated = this.writeChapterFlow(gameId, chapterId, {
        ...current,
        status: 'completed',
        turnCounter: 0,
        ...(operationSeq !== undefined ? { lastAdvanceSeq: operationSeq } : {}),
      });
      return {
        status: 'completed',
        completedNode,
        currentNode: null,
        flow: updated,
      };
    }

    const updated = this.writeChapterFlow(gameId, chapterId, {
      ...current,
      currentNodeIndex: nextIdx,
      turnCounter: 0,
      ...(operationSeq !== undefined ? { lastAdvanceSeq: operationSeq } : {}),
    });
    return {
      status: 'advanced',
      completedNode,
      currentNode: updated.nodes[nextIdx]!,
      flow: updated,
    };
  }

  incrementChapterFlowTurn(
    gameId: string,
    chapterId: string,
    userSeq?: number,
  ): { timedOut: boolean; flow: ChapterFlowState | null } {
    const current = this.readChapterFlow(gameId, chapterId);
    if (!current || current.status !== 'active') {
      return { timedOut: false, flow: current };
    }
    if (userSeq !== undefined && current.lastAdvanceSeq === userSeq) {
      return { timedOut: false, flow: current };
    }
    const activeNode = current.nodes[current.currentNodeIndex];
    if (!activeNode) {
      return { timedOut: false, flow: current };
    }
    const nextCounter = current.turnCounter + 1;
    const updated = this.writeChapterFlow(gameId, chapterId, {
      ...current,
      turnCounter: nextCounter,
    });
    return {
      timedOut: nextCounter >= activeNode.maxTurns,
      flow: updated,
    };
  }

  decrementChapterFlowTurn(gameId: string, chapterId: string): ChapterFlowState | null {
    const current = this.readChapterFlow(gameId, chapterId);
    if (!current || current.status !== 'active' || current.turnCounter <= 0) {
      return current;
    }
    return this.writeChapterFlow(gameId, chapterId, {
      ...current,
      turnCounter: Math.max(0, current.turnCounter - 1),
    });
  }

  resetChapterFlowTimer(gameId: string, chapterId: string): ChapterFlowState | null {
    const current = this.readChapterFlow(gameId, chapterId);
    if (!current || current.status !== 'active') {
      return current;
    }
    return this.writeChapterFlow(gameId, chapterId, {
      ...current,
      turnCounter: 0,
    });
  }
}
