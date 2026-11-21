import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SUBJECT_KINDS,
  type CharacterCard,
  type CharacterProposal,
  type SceneCard,
  type SceneProposal,
  type SubjectKind,
  type SubjectRecord,
} from '../../ui/remote.ts';
import { enterScene } from './chapters.ts';
import {
  asStringArray,
  parseMarkdownDocument,
  sectionOf,
  serializeMarkdownDocument,
  writeFileAtomic,
} from './markdown.ts';
import { assertSafeId, type WorkspacePaths } from './paths.ts';
import {
  getCharacter,
  getScene,
  getSubject,
  hasCharacter,
  hasSubject,
  sceneRevision,
  transferSubjectReferences,
  upsertSubject,
} from './world.ts';

export const CHARACTER_PROPOSAL_SECTIONS = [
  '性格',
  '外貌',
  '常穿的打扮',
  '日常的身份',
] as const;

export type CharacterProposalSection = (typeof CHARACTER_PROPOSAL_SECTIONS)[number];

const ALLOWED_CHARACTER_PROPOSAL_SECTIONS = new Set<string>(CHARACTER_PROPOSAL_SECTIONS);

export function writeCharacterProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
  proposal: CharacterProposal,
): string {
  const dir = paths.stagingDir(gameId, reviewId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'PROPOSAL.md');
  const sections: [string, string][] = [
    ['性格', proposal.personality.trim()],
    ['外貌', proposal.appearance.trim()],
    ['常穿的打扮', proposal.usualAttire.trim()],
    ['日常的身份', proposal.dailyIdentity.trim()],
  ];
  writeFileAtomic(
    file,
    serializeMarkdownDocument({
      frontmatter: {
        name: proposal.name.trim(),
        gender: proposal.gender.trim() || '未知',
        ageRange: proposal.ageRange.trim(),
        explorationKeywords: proposal.explorationKeywords,
        rationale: proposal.rationale.trim(),
      },
      title: proposal.name.trim(),
      sections,
    }),
  );
  return file;
}

export function parseCharacterProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
): CharacterProposal {
  const file = path.join(paths.stagingDir(gameId, reviewId), 'PROPOSAL.md');
  if (!fs.existsSync(file)) {
    throw new Error('未找到人物提案文件 PROPOSAL.md，请先在当前目录写入 PROPOSAL.md');
  }
  const doc = parseMarkdownDocument(fs.readFileSync(file, 'utf-8'));
  const name = ((typeof doc.frontmatter.name === 'string' ? doc.frontmatter.name : '') || doc.title).trim();
  const gender = (typeof doc.frontmatter.gender === 'string' ? doc.frontmatter.gender : '').trim();
  const ageRange = (typeof doc.frontmatter.ageRange === 'string' ? doc.frontmatter.ageRange : '').trim();

  if (!name) throw new Error('PROPOSAL.md 缺少人物姓名（name 或一级标题）');
  if (!gender) throw new Error('PROPOSAL.md 缺少 frontmatter 字段 gender');
  if (!ageRange) throw new Error('PROPOSAL.md 缺少 frontmatter 字段 ageRange');

  for (const heading of doc.sections.keys()) {
    if (!ALLOWED_CHARACTER_PROPOSAL_SECTIONS.has(heading)) {
      throw new Error(
        `PROPOSAL.md 包含未允许的章节「## ${heading}」，仅允许严格使用「## 性格」「## 外貌」「## 常穿的打扮」「## 日常的身份」四个章节。`,
      );
    }
  }

  const personality = sectionOf(doc, ['性格']).trim();
  const appearance = sectionOf(doc, ['外貌']).trim();
  const usualAttire = sectionOf(doc, ['常穿的打扮']).trim();
  const dailyIdentity = sectionOf(doc, ['日常的身份']).trim();

  const missing: string[] = [];
  if (!personality) missing.push('## 性格');
  if (!appearance) missing.push('## 外貌');
  if (!usualAttire) missing.push('## 常穿的打扮');
  if (!dailyIdentity) missing.push('## 日常的身份');
  if (missing.length > 0) {
    throw new Error(
      `PROPOSAL.md 缺少必填章节：${missing.join('、')}（必须完整包含「## 性格」「## 外貌」「## 常穿的打扮」「## 日常的身份」）。`,
    );
  }

  const explorationKeywords = asStringArray(doc.frontmatter.explorationKeywords);
  const rationale = typeof doc.frontmatter.rationale === 'string' ? doc.frontmatter.rationale.trim() : '';

  return {
    name,
    gender,
    ageRange,
    personality,
    appearance,
    usualAttire,
    dailyIdentity,
    explorationKeywords,
    rationale,
    content: doc.body,
  };
}

export function promoteCharacterProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
  options: {
    charId?: string;
    fromSubjectId?: string;
    expectedSubjectSnapshot?: SubjectRecord;
    dialoguesMarkdown?: string;
  } = {},
): CharacterCard {
  const proposal = parseCharacterProposal(paths, gameId, reviewId);
  if (options.fromSubjectId) {
    if (options.fromSubjectId === 'protagonist') {
      throw new Error('玩家角色资料由玩家自行维护，不能作为人物设计转移来源');
    }
    if (hasCharacter(paths, gameId, options.fromSubjectId)) {
      throw new Error('已有完整人物档案，不能重复设计转移');
    }
    const currentSubj = getSubject(paths, gameId, options.fromSubjectId);
    if (
      options.expectedSubjectSnapshot &&
      (currentSubj.name !== options.expectedSubjectSnapshot.name ||
        currentSubj.knownFacts !== options.expectedSubjectSnapshot.knownFacts)
    ) {
      throw new Error('原简单主体资料已发生变化，请重新发起人物设计');
    }
  }

  const charId = assertSafeId(options.charId ?? `char-${crypto.randomUUID().slice(0, 8)}`, '人物 ID');
  const dialoguesFile = path.join(paths.stagingDir(gameId, reviewId), 'DIALOGUES.md');
  const rawDialogues =
    options.dialoguesMarkdown !== undefined
      ? options.dialoguesMarkdown.trim()
      : fs.existsSync(dialoguesFile)
        ? fs.readFileSync(dialoguesFile, 'utf-8').trim()
        : '';

  const sections: [string, string][] = [
    ['性格', proposal.personality],
    ['外貌', proposal.appearance],
    ['常穿的打扮', proposal.usualAttire],
    ['日常的身份', proposal.dailyIdentity],
    ...(rawDialogues ? ([['对白示例', rawDialogues]] as [string, string][]) : []),
  ];

  writeFileAtomic(
    path.join(paths.charactersDir(gameId), `${charId}.md`),
    serializeMarkdownDocument({
      frontmatter: {
        id: charId,
        name: proposal.name,
        gender: proposal.gender,
        ageRange: proposal.ageRange,
      },
      title: proposal.name,
      sections,
    }),
  );

  upsertSubject(paths, gameId, {
    id: charId,
    name: proposal.name,
    kind: 'individual',
    knownFacts: `${proposal.dailyIdentity}\n${proposal.personality}`.trim(),
  });

  if (options.fromSubjectId) {
    transferSubjectReferences(paths, gameId, options.fromSubjectId, charId);
  }

  fs.rmSync(paths.stagingDir(gameId, reviewId), { recursive: true, force: true });
  return getCharacter(paths, gameId, charId);
}

export function writeSceneProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
  proposal: SceneProposal,
): string {
  const dir = paths.stagingDir(gameId, reviewId);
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

export function parseSceneProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
): SceneProposal {
  const file = path.join(paths.stagingDir(gameId, reviewId), 'PROPOSAL.md');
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
  if (parentSceneId && !fs.existsSync(path.join(paths.scenesDir(gameId), `${parentSceneId}.md`))) {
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
  let newSubject: SceneProposal['newSubject'];

  if (ownerId) {
    if (fs.existsSync(path.join(paths.scenesDir(gameId), `${ownerId}.md`)) && !hasSubject(paths, gameId, ownerId)) {
      throw new Error('空间本身不能作为归属主体');
    }
    if (!hasSubject(paths, gameId, ownerId)) {
      throw new Error(`归属主体不存在于当前篇章主体目录：${ownerId}`);
    }
    ownerName = getSubject(paths, gameId, ownerId).name;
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

export function promoteSceneProposal(
  paths: WorkspacePaths,
  gameId: string,
  reviewId: string,
  options: {
    chapterId: string;
    sceneId?: string;
    expectedSceneRevision?: number;
    operationSeq?: number;
  },
): SceneCard {
  if (
    options.expectedSceneRevision !== undefined &&
    sceneRevision(paths, gameId) !== options.expectedSceneRevision
  ) {
    throw new Error('空间状态已变化，请重试场景构思');
  }
  const proposal = parseSceneProposal(paths, gameId, reviewId);
  let resolvedOwnerId = proposal.ownerId;
  if (!resolvedOwnerId && proposal.newSubject) {
    resolvedOwnerId = `subj-${crypto.randomUUID().slice(0, 8)}`;
    upsertSubject(paths, gameId, {
      id: resolvedOwnerId,
      name: proposal.newSubject.name,
      kind: proposal.newSubject.kind,
      knownFacts: proposal.newSubject.knownFacts,
    });
  }
  const sceneId = assertSafeId(options.sceneId ?? `scene-${crypto.randomUUID().slice(0, 8)}`, '场景 ID');
  writeFileAtomic(
    path.join(paths.scenesDir(gameId), `${sceneId}.md`),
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

  enterScene(paths, gameId, options.chapterId, sceneId, options.operationSeq ?? 0);
  fs.rmSync(paths.stagingDir(gameId, reviewId), { recursive: true, force: true });
  return getScene(paths, gameId, sceneId);
}
