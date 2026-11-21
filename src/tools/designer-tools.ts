import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TavernHostRuntime } from '../agents/base.ts';

export const PROTOTYPE_SAMPLE_BATCH_SIZE = 5;
export const PROTOTYPE_SAMPLE_MAX_ATTEMPTS = 3;
const INDEX_IN_MEMORY_THRESHOLD_BYTES = 2 * 1024 * 1024;
const SAMPLE_READ_WINDOW_BYTES = 4096;
const MAX_TRACKED_SESSIONS = 128;

function isWithinDir(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function parseIndexTsvLinePath(capsDir: string, line: string): string | null {
  const trimmed = line.replace(/\r$/, '').trim();
  if (!trimmed) return null;
  const firstTab = trimmed.indexOf('\t');
  if (firstTab < 0) return null;
  const secondTab = trimmed.indexOf('\t', firstTab + 1);
  const relPath = (secondTab < 0 ? trimmed.slice(firstTab + 1) : trimmed.slice(firstTab + 1, secondTab)).trim();
  if (!relPath || relPath === 'path') return null;
  const resolved = path.resolve(capsDir, relPath);
  if (!isWithinDir(capsDir, resolved)) return null;
  return resolved;
}

function collectCharacterMarkdownFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCharacterMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
}

function pickRandomFromArray(
  candidates: readonly string[],
  count: number,
  excludePaths: ReadonlySet<string>,
  rng: () => number,
): string[] {
  const fresh = candidates.filter((p) => !excludePaths.has(p));
  const pool = fresh.length >= count ? [...fresh] : [...candidates];
  const limit = Math.min(count, pool.length);
  for (let i = 0; i < limit; i++) {
    const j = i + Math.floor(rng() * (pool.length - i));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool.slice(0, limit);
}

function sampleFromLargeIndexTsv(
  capsDir: string,
  indexFile: string,
  fileSize: number,
  count: number,
  excludePaths: ReadonlySet<string>,
  rng: () => number,
): string[] {
  const fd = fs.openSync(indexFile, 'r');
  try {
    const headerBuf = Buffer.allocUnsafe(Math.min(SAMPLE_READ_WINDOW_BYTES, fileSize));
    const headerBytesRead = fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    const headerNl = headerBuf.subarray(0, headerBytesRead).indexOf(0x0a);
    if (headerNl < 0 || headerNl + 1 >= fileSize) return [];
    const dataStart = headerNl + 1;
    const dataSpan = fileSize - dataStart;
    const buf = Buffer.allocUnsafe(SAMPLE_READ_WINDOW_BYTES);

    const readLineAt = (startPos: number, skipPartialFirstLine: boolean): string | null => {
      const toRead = Math.min(SAMPLE_READ_WINDOW_BYTES, fileSize - startPos);
      if (toRead <= 0) return null;
      const bytesRead = fs.readSync(fd, buf, 0, toRead, startPos);
      if (bytesRead <= 0) return null;
      const slice = buf.subarray(0, bytesRead);
      let lineStart = 0;
      if (skipPartialFirstLine) {
        const nl = slice.indexOf(0x0a);
        if (nl < 0 || nl + 1 >= bytesRead) return null;
        lineStart = nl + 1;
      }
      const nextNl = slice.indexOf(0x0a, lineStart);
      const lineEnd = nextNl >= 0 ? nextNl : bytesRead;
      return slice.subarray(lineStart, lineEnd).toString('utf-8');
    };

    const picked: string[] = [];
    const seen = new Set<string>();
    const maxProbes = Math.max(count * 40, 80);

    for (let probe = 0; probe < maxProbes && picked.length < count; probe++) {
      const randPos = dataStart + Math.floor(rng() * dataSpan);
      let rawLine = readLineAt(randPos, randPos > dataStart);
      if (!rawLine) {
        rawLine = readLineAt(dataStart, false);
      }
      if (!rawLine) continue;
      const absPath = parseIndexTsvLinePath(capsDir, rawLine);
      if (!absPath || seen.has(absPath) || excludePaths.has(absPath)) continue;
      if (!fs.existsSync(absPath)) continue;
      seen.add(absPath);
      picked.push(absPath);
    }

    return picked;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Randomly sample up to `count` (default 5) character document paths from `personaCapsDirectory`.
 * Uses O(1)-memory random seek on large `index.tsv` files, exact in-memory shuffle on small
 * `index.tsv` files, and falls back to scanning `characters/` when `index.tsv` is absent.
 */
export function sampleCharacterPrototypes(
  capsDir: string,
  options?: {
    count?: number;
    excludePaths?: ReadonlySet<string>;
    rng?: () => number;
  },
): string[] {
  const resolvedCaps = path.resolve(capsDir);
  if (!fs.existsSync(resolvedCaps) || !fs.statSync(resolvedCaps).isDirectory()) {
    throw new Error(`角色灵感资料目录不可用：${capsDir || '(未配置)'}`);
  }
  const count = Math.max(1, options?.count ?? PROTOTYPE_SAMPLE_BATCH_SIZE);
  const excludePaths = options?.excludePaths ?? new Set<string>();
  const rng = options?.rng ?? Math.random;

  const indexFile = path.join(resolvedCaps, 'index.tsv');
  if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
    const stat = fs.statSync(indexFile);
    if (stat.size > INDEX_IN_MEMORY_THRESHOLD_BYTES) {
      const sampled = sampleFromLargeIndexTsv(resolvedCaps, indexFile, stat.size, count, excludePaths, rng);
      if (sampled.length > 0) return sampled;
    } else {
      const lines = fs.readFileSync(indexFile, 'utf-8').split('\n').slice(1);
      const allPaths: string[] = [];
      const unique = new Set<string>();
      for (const line of lines) {
        const absPath = parseIndexTsvLinePath(resolvedCaps, line);
        if (!absPath || unique.has(absPath) || !fs.existsSync(absPath)) continue;
        unique.add(absPath);
        allPaths.push(absPath);
      }
      if (allPaths.length > 0) {
        return pickRandomFromArray(allPaths, count, excludePaths, rng);
      }
    }
  }

  const fallbackFiles: string[] = [];
  collectCharacterMarkdownFiles(path.join(resolvedCaps, 'characters'), fallbackFiles);
  if (fallbackFiles.length === 0) {
    throw new Error(`角色灵感资料目录中未找到可用角色文档：${resolvedCaps}`);
  }
  return pickRandomFromArray(fallbackFiles, count, excludePaths, rng);
}

interface PrototypeSampleSessionState {
  attempts: number;
  allowedPaths: Set<string>;
}

/**
 * Per-session sample quota and allowed-path registry for `CharacterDesignerAgent`.
 */
export class PrototypeSampleTracker {
  private readonly sessions = new Map<string, PrototypeSampleSessionState>();

  private getOrCreate(sessionId: string): PrototypeSampleSessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) this.sessions.delete(oldestKey);
      }
      state = { attempts: 0, allowedPaths: new Set<string>() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  recordAttempt(
    sessionId: string,
    capsDir: string,
    options?: {
      maxAttempts?: number;
      batchSize?: number;
      rng?: () => number;
    },
  ): { attempt: number; maxAttempts: number; remainingAttempts: number; paths: string[] } {
    const maxAttempts = options?.maxAttempts ?? PROTOTYPE_SAMPLE_MAX_ATTEMPTS;
    const batchSize = options?.batchSize ?? PROTOTYPE_SAMPLE_BATCH_SIZE;
    const state = this.getOrCreate(sessionId);
    if (state.attempts >= maxAttempts) {
      throw new Error(
        `已用完全部 ${maxAttempts} 次随机抽样机会（剩余 0 次），请直接从之前抽取的候选路径中选定 1 个原型完成人物卡，不可继续抽样。`,
      );
    }
    const paths = sampleCharacterPrototypes(capsDir, {
      count: batchSize,
      excludePaths: state.allowedPaths,
      rng: options?.rng,
    });
    state.attempts += 1;
    for (const p of paths) {
      state.allowedPaths.add(path.resolve(p));
    }
    return {
      attempt: state.attempts,
      maxAttempts,
      remainingAttempts: Math.max(0, maxAttempts - state.attempts),
      paths,
    };
  }

  isAllowedPath(sessionId: string, targetPath: string): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    return state.allowedPaths.has(path.resolve(targetPath));
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

/**
 * Random prototype sampler tool for `CharacterDesignerAgent` (`tavern-character`).
 * Returns 5 random character document paths per call with a hard cap of 3 calls per session.
 */
export function createCharacterPrototypeSamplerTool(
  runtime: () => TavernHostRuntime,
  tracker: PrototypeSampleTracker,
): ToolDefinition {
  return defineTool({
    name: 'sample_character_prototypes',
    description:
      `从角色原型资料库中随机抽取 ${PROTOTYPE_SAMPLE_BATCH_SIZE} 个角色文档路径，供阅读并挑选 1 个作为人物原型。每次设计最多可调用 ${PROTOTYPE_SAMPLE_MAX_ATTEMPTS} 次，每次调用都会返回剩余调用次数。`,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute(_args: Record<string, never>, exec: ToolRunContext) {
      const host = runtime();
      const agent = exec.agent;
      if (!agent) {
        throw new Error('抽样工具仅可在人物设计子会话中调用');
      }
      resolveStagingTarget(host, agent);
      const capsDir = host.config.personaCapsDirectory;
      const result = tracker.recordAttempt(agent.session.id, capsDir);
      const remainingHint =
        result.remainingAttempts > 0
          ? `还剩 ${result.remainingAttempts} 次抽样机会。请先用 read 工具阅读上述候选文档；若均不合适再考虑再次抽样。`
          : '已无剩余抽样机会（剩余 0 次），必须从已抽取的候选文档中选定 1 个作为原型完成人物卡。';
      return JSON.stringify({
        attempt: result.attempt,
        maxAttempts: result.maxAttempts,
        remainingAttempts: result.remainingAttempts,
        paths: result.paths,
        instruction: `只能从抽样返回的角色文档中挑选 1 个作为原型（严禁原创或拼凑多个原型）。${remainingHint}`,
      });
    },
  });
}

/**
 * `{ gameId, reviewId }` of a Designer subagent, read from its staging working directory
 * (`games/<gameId>/.staging/<reviewId>`).
 */
export function resolveStagingTarget(
  host: TavernHostRuntime,
  agent: Agent,
): { gameId: string; reviewId: string } {
  const cwd: string = (host.ctx as any).workingDirectory.get(agent.session);
  const [gameId, staging, reviewId] = path
    .relative(host.workspace.gamesRoot(), path.resolve(cwd))
    .split(path.sep);
  if (!gameId || gameId === '..' || staging !== '.staging' || !reviewId) {
    throw new Error('设计工具只能在设计暂存目录中调用');
  }
  return { gameId, reviewId };
}

/**
 * Read-only cross-agent query tool for `SceneDesignerAgent` (`tavern-scene`).
 * Reads world setting, paginated subjects, paginated existing scenes, or a single subject/character card.
 */
export function createSceneContextTool(runtime: () => TavernHostRuntime): ToolDefinition {
  return defineTool({
    name: 'read_scene_context',
    description:
      '只读查询当前故事已确认的世界背景、已有地点目录、主体目录或单个主体详情，辅助构思空间结构与归属。',
    parameters: {
      section: {
        type: 'string',
        required: true,
        enum: ['world', 'subjects', 'subject', 'scenes'],
        description: '查询分区：world（世界背景与设定）、subjects（主体分页目录）、subject（单个主体详情）、scenes（已有场景分页目录）',
      },
      subjectId: {
        type: 'string',
        description: '当 section 为 subject 时必填，填写目标主体 ID',
      },
      offset: {
        type: 'number',
        description: '分页起始偏移（每页 20 条，默认 0）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute(
      args: { section: 'world' | 'subjects' | 'subject' | 'scenes'; subjectId?: string; offset?: number },
      exec: ToolRunContext,
    ) {
      const host = runtime();
      const { gameId } = resolveStagingTarget(host, exec.agent!);
      const start = Math.max(0, Math.floor(args.offset ?? 0));

      switch (args.section) {
        case 'world': {
          return JSON.stringify({
            worldMd: host.workspace.readWorldMd(gameId),
            settings: host.workspace.listWorldSettings(gameId),
          });
        }
        case 'subjects': {
          const all = host.workspace.listSubjects(gameId);
          return JSON.stringify({
            items: all.slice(start, start + 20),
            total: all.length,
            next: start + 20 < all.length ? start + 20 : null,
          });
        }
        case 'subject': {
          const subjectId = args.subjectId?.trim();
          if (!subjectId) throw new Error('section 为 subject 时必须提供 subjectId');
          const subject = host.workspace.getSubject(gameId, subjectId);
          const character = host.workspace.hasCharacter(gameId, subjectId)
            ? host.workspace.getCharacter(gameId, subjectId)
            : null;
          return JSON.stringify({ subject, character });
        }
        case 'scenes': {
          const all = host.workspace.listScenes(gameId).map((s) => ({
            id: s.id,
            name: s.name,
            spaceType: s.spaceType,
            parentSceneId: s.parentSceneId,
            ownerId: s.ownerId,
            ownerName: s.ownerName,
          }));
          return JSON.stringify({
            items: all.slice(start, start + 20),
            total: all.length,
            next: start + 20 < all.length ? start + 20 : null,
          });
        }
        default:
          throw new Error(`未知查询分区：${String(args.section)}`);
      }
    },
  });
}
