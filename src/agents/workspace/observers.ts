import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  OBSERVER_DOMAINS,
  type FeedbackPolarity,
  type FeedbackTarget,
  type FeedbackUiEntry,
  type ObserverDomain,
} from '../../ui/remote.ts';
import { parseMarkdownDocument, serializeMarkdownDocument, writeFileAtomic } from './markdown.ts';
import type { WorkspacePaths } from './paths.ts';
import type { ObservationEnvelope } from './types.ts';

export const DEFAULT_WRITING_SUMMARY_MD = `# 当前偏好摘要

- 句式自然平实、长短错落，语境明确时省略多余主语，忌频繁使用“不是……而是……”“像……一样”、三段排比与密集破折号。
- 动作、神态与对白白描优先，忌“眼里闪过一丝复杂”“空气仿佛凝固”“喉结滚动”等模板化情绪贴标签。
- 对话口语贴合说话人身份与当下处境，忌翻译腔、书面宣讲腔与把潜台词直接说破。
- 叙述点到为止，留出余韵与判断空间，忌段尾总结升华、强行点题与反复咀嚼同一心理活动。
- 细节克制取舍，只留有信息量或情绪重量的动作与感官，忌空洞堆砌形容词与氛围废话。
`;

function composeProfileMd(summaries: Record<ObserverDomain, string>): string {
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
  return serializeMarkdownDocument({
    title: '阅读偏好画像',
    sections,
  });
}

export const DEFAULT_PROFILE_MD = composeProfileMd({
  character: '# 当前偏好摘要\n',
  plot: '# 当前偏好摘要\n',
  world: '# 当前偏好摘要\n',
  scene: '# 当前偏好摘要\n',
  writing: DEFAULT_WRITING_SUMMARY_MD,
});

export function isDefaultOnlyProfileMd(profileMd: string): boolean {
  const trimmed = profileMd.trim();
  return !trimmed || trimmed === '# 阅读偏好画像' || trimmed === DEFAULT_PROFILE_MD.trim();
}

export function ensureObserverDirectories(paths: WorkspacePaths, gameId: string): void {
  const playerRoot = paths.playerDir(gameId);
  fs.mkdirSync(playerRoot, { recursive: true });
  fs.mkdirSync(paths.observerEventsDir(gameId), { recursive: true });
  for (const domain of OBSERVER_DOMAINS) {
    const dir = paths.observerDir(gameId, domain);
    fs.mkdirSync(dir, { recursive: true });
    for (const [fileName, initialContent] of [
      ['MEMORY.md', '# 长期偏好记忆\n'],
      ['HYPOTHESES.md', '# 待验证偏好假设\n'],
      ['SUMMARY.md', domain === 'writing' ? DEFAULT_WRITING_SUMMARY_MD : '# 当前偏好摘要\n'],
    ] as const) {
      const p = path.join(dir, fileName);
      if (!fs.existsSync(p)) {
        writeFileAtomic(p, initialContent);
      }
    }
  }
  const profilePath = path.join(playerRoot, 'PROFILE.md');
  if (!fs.existsSync(profilePath)) {
    const summaries = Object.fromEntries(
      OBSERVER_DOMAINS.map((domain) => [
        domain,
        fs.readFileSync(path.join(paths.observerDir(gameId, domain), 'SUMMARY.md'), 'utf-8'),
      ]),
    ) as Record<ObserverDomain, string>;
    writeFileAtomic(profilePath, composeProfileMd(summaries));
  }
}

export function readObserverDocs(
  paths: WorkspacePaths,
  gameId: string,
  domain: ObserverDomain,
): { memoryMd: string; hypothesesMd: string; summaryMd: string } {
  ensureObserverDirectories(paths, gameId);
  const dir = paths.observerDir(gameId, domain);
  return {
    memoryMd: fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8'),
    hypothesesMd: fs.readFileSync(path.join(dir, 'HYPOTHESES.md'), 'utf-8'),
    summaryMd: fs.readFileSync(path.join(dir, 'SUMMARY.md'), 'utf-8'),
  };
}

export function readAllObserverSummaries(
  paths: WorkspacePaths,
  gameId: string,
): Record<ObserverDomain, string> {
  ensureObserverDirectories(paths, gameId);
  return Object.fromEntries(
    OBSERVER_DOMAINS.map((domain) => [
      domain,
      fs.readFileSync(path.join(paths.observerDir(gameId, domain), 'SUMMARY.md'), 'utf-8'),
    ]),
  ) as Record<ObserverDomain, string>;
}

export function readProfileMd(paths: WorkspacePaths, gameId: string): string {
  ensureObserverDirectories(paths, gameId);
  return fs.readFileSync(path.join(paths.playerDir(gameId), 'PROFILE.md'), 'utf-8');
}

export function rebuildProfileMd(paths: WorkspacePaths, gameId: string): string {
  const summaries = readAllObserverSummaries(paths, gameId);
  const nextMd = composeProfileMd(summaries);
  writeFileAtomic(path.join(paths.playerDir(gameId), 'PROFILE.md'), nextMd);
  return nextMd;
}

/**
 * Copy strictly the 16 preference Markdown files (`PROFILE.md` + 5 domains x `{MEMORY,HYPOTHESES,SUMMARY}.md`).
 */
export function inheritPlayerPreferences(
  paths: WorkspacePaths,
  hasGameFn: (gameId: string) => boolean,
  sourceGameId: string,
  targetGameId: string,
): void {
  if (!hasGameFn(sourceGameId)) {
    throw new Error(`继承来源篇章不存在：${sourceGameId}`);
  }
  ensureObserverDirectories(paths, sourceGameId);
  ensureObserverDirectories(paths, targetGameId);

  const srcPlayer = paths.playerDir(sourceGameId);
  const dstPlayer = paths.playerDir(targetGameId);
  writeFileAtomic(path.join(dstPlayer, 'PROFILE.md'), fs.readFileSync(path.join(srcPlayer, 'PROFILE.md'), 'utf-8'));

  for (const domain of OBSERVER_DOMAINS) {
    const srcDir = paths.observerDir(sourceGameId, domain);
    const dstDir = paths.observerDir(targetGameId, domain);
    for (const name of ['MEMORY.md', 'HYPOTHESES.md', 'SUMMARY.md'] as const) {
      writeFileAtomic(path.join(dstDir, name), fs.readFileSync(path.join(srcDir, name), 'utf-8'));
    }
  }
}

export function appendObservationEvent(
  paths: WorkspacePaths,
  gameId: string,
  input: Omit<ObservationEnvelope, 'schemaVersion' | 'eventId' | 'gameId' | 'createdAt'> & { eventId?: string },
): ObservationEnvelope {
  ensureObserverDirectories(paths, gameId);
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
    path.join(paths.observerEventsDir(gameId), 'events.jsonl'),
    `${JSON.stringify(envelope)}\n`,
    'utf-8',
  );
  return envelope;
}

export function listObservationEvents(paths: WorkspacePaths, gameId: string): ObservationEnvelope[] {
  const file = path.join(paths.observerEventsDir(gameId), 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ObservationEnvelope);
}

export function recordFeedback(
  paths: WorkspacePaths,
  input: {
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
  },
): ObservationEnvelope {
  return appendObservationEvent(paths, input.gameId, {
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

export function saveTextSnapshot(
  paths: WorkspacePaths,
  gameId: string,
  snapshot: { messageId: string; chapterId?: string; turnId?: string; text: string },
): void {
  ensureObserverDirectories(paths, gameId);
  fs.appendFileSync(
    path.join(paths.observerEventsDir(gameId), 'text-snapshots.jsonl'),
    `${JSON.stringify({ ...snapshot, createdAt: new Date().toISOString() })}\n`,
    'utf-8',
  );
}

export function readTextSnapshot(
  paths: WorkspacePaths,
  gameId: string,
  messageId: string,
): string | undefined {
  const file = path.join(paths.observerEventsDir(gameId), 'text-snapshots.jsonl');
  if (!fs.existsSync(file)) return undefined;
  let found: string | undefined;
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as { messageId: string; text: string };
    if (parsed.messageId === messageId) found = parsed.text;
  }
  return found;
}
