import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import type { CharacterProposal } from '../../ui/remote.ts';
import {
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertNoMetadataLeak,
} from '../../validators/index.ts';
import { resolveStagingTarget } from '../../tools/designer-tools.ts';
import { TavernAgent, type AgentRunTarget } from '../base.ts';
import { buildMinimalWorldContext } from './character.ts';
import type { DesignTarget } from './review.ts';

/**
 * Daily baseline + Plutchik's 8 primary emotions for character voice anchoring.
 */
export const CHARACTER_DIALOGUE_EMOTIONS = [
  '日常',
  '喜悦',
  '悲伤',
  '愤怒',
  '恐惧',
  '惊讶',
  '厌恶',
  '信任',
  '期待',
] as const;

export type CharacterDialogueEmotion = (typeof CHARACTER_DIALOGUE_EMOTIONS)[number];

export const MAX_DIALOGUE_REVIEW_ROUNDS = 2;
export const DIALOGUES_FILENAME = 'DIALOGUES.md';

const ALLOWED_EMOTION_SET = new Set<string>(CHARACTER_DIALOGUE_EMOTIONS);

export interface CharacterDialogueEntry {
  emotion: CharacterDialogueEmotion;
  scene: string;
  lines: [string, string];
}

export interface DialogueReviewIssue {
  emotion: CharacterDialogueEmotion;
  dimension: string;
  problem: string;
  suggestion: string;
}

export interface DialogueReviewVerdict {
  passed: boolean;
  summary: string;
  issues: DialogueReviewIssue[];
}

export const DIALOGUE_REVIEW_OUTPUT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  required: ['passed', 'summary', 'issues'],
  properties: {
    passed: {
      type: 'boolean',
      description: '整组 9 项对白示例是否均无明显 AI 味、自然贴合人设且场景合理',
    },
    summary: {
      type: 'string',
      description: '1-2 句总体审校结论',
    },
    issues: {
      type: 'array',
      description: '存在 AI 味或不自然的具体条目列表；passed 为 false 时必须至少提供 1 条',
      items: {
        type: 'object',
        required: ['emotion', 'dimension', 'problem', 'suggestion'],
        properties: {
          emotion: {
            type: 'string',
            enum: [...CHARACTER_DIALOGUE_EMOTIONS],
            description: '对应情绪或情境名称',
          },
          dimension: {
            type: 'string',
            description: '命中的审核维度（如：书面翻译腔、AI模板句与说教、情绪直白播报、场景因果突兀、千人一面、口语节奏生硬）',
          },
          problem: {
            type: 'string',
            description: '指出具体哪句或哪个场景 AI 味重/不自然',
          },
          suggestion: {
            type: 'string',
            description: '给出贴合该人物底色的具体修改方向',
          },
        },
      },
    },
  },
};

function stripBulletPrefix(line: string): string {
  return line.replace(/^(?:[-+*•]\s*|\d+[.)、]\s*)/, '').trim();
}

/**
 * Parse and strictly validate `DIALOGUES.md` (daily + 8 Plutchik emotions, each with a concrete
 * triggering scene and exactly 2 spoken dialogue examples).
 */
export function parseCharacterDialogues(rawMd: string): CharacterDialogueEntry[] {
  const normalized = (rawMd ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new Error('DIALOGUES.md 不能为空，请为「日常」与 Plutchik 八种基础情绪各写 1 个场景和 2 句对白示例。');
  }
  assertNoMetadataLeak(normalized, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: 'DIALOGUES.md',
  });

  const sections = new Map<CharacterDialogueEmotion, string[]>();
  let currentEmotion: CharacterDialogueEmotion | null = null;

  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const h3 = /^###\s+(.+?)\s*$/.exec(trimmed);
    if (h3) {
      const heading = h3[1]!.trim();
      if (!ALLOWED_EMOTION_SET.has(heading)) {
        throw new Error(
          `DIALOGUES.md 包含未定义的小节「### ${heading}」，仅允许使用：${CHARACTER_DIALOGUE_EMOTIONS.join('、')}。`,
        );
      }
      const emotion = heading as CharacterDialogueEmotion;
      if (sections.has(emotion)) {
        throw new Error(`DIALOGUES.md 重复出现小节「### ${emotion}」。`);
      }
      currentEmotion = emotion;
      sections.set(emotion, []);
      continue;
    }
    if (/^#{1,2}\s+/.test(trimmed)) {
      // Allow optional top heading like `# 对白示例` or `## 对白示例` before the first `###`
      if (currentEmotion !== null) {
        throw new Error(`DIALOGUES.md 在「### ${currentEmotion}」之后不得出现一级或二级标题。`);
      }
      continue;
    }
    if (!currentEmotion) {
      throw new Error('DIALOGUES.md 开头不得在首个「### 情绪」小节之前写导语段落。');
    }
    sections.get(currentEmotion)!.push(trimmed);
  }

  const missing = CHARACTER_DIALOGUE_EMOTIONS.filter((e) => !sections.has(e));
  if (missing.length > 0) {
    throw new Error(`DIALOGUES.md 缺少以下情绪小节：${missing.join('、')}。`);
  }

  const entries: CharacterDialogueEntry[] = [];
  for (const emotion of CHARACTER_DIALOGUE_EMOTIONS) {
    const lines = sections.get(emotion)!;
    let scene = '';
    const spoken: string[] = [];

    for (const rawLine of lines) {
      const item = stripBulletPrefix(rawLine);
      const sceneMatch = /^(?:场景|情境|触发场景)[：:]\s*(.+)$/.exec(item);
      if (sceneMatch) {
        if (scene) {
          throw new Error(`DIALOGUES.md 的「### ${emotion}」包含多个场景字段，请仅保留 1 条场景说明。`);
        }
        scene = sceneMatch[1]!.trim();
        continue;
      }
      const lineMatch = /^(?:对白\s*[12一二]?|台词\s*[12一二]?|例句\s*[12一二]?)[：:]\s*(.+)$/.exec(item);
      if (lineMatch) {
        const text = lineMatch[1]!.trim();
        if (text) spoken.push(text);
        continue;
      }
      throw new Error(
        `DIALOGUES.md 的「### ${emotion}」存在无法识别的行「${item.slice(0, 24)}」，请严格使用「- 场景：…」「- 对白1：…」「- 对白2：…」。`,
      );
    }

    if (!scene) {
      throw new Error(`DIALOGUES.md 的「### ${emotion}」缺少「- 场景：…」触发场景说明。`);
    }
    if (spoken.length !== 2) {
      throw new Error(
        `DIALOGUES.md 的「### ${emotion}」需要恰好 2 句对白示例（当前 ${spoken.length} 句），请使用「- 对白1：…」「- 对白2：…」。`,
      );
    }

    entries.push({
      emotion,
      scene,
      lines: [spoken[0]!, spoken[1]!],
    });
  }

  return entries;
}

/**
 * Render validated dialogue entries into canonical Markdown ready to embed under `## 对白示例`.
 */
export function formatCharacterDialoguesMarkdown(entries: readonly CharacterDialogueEntry[]): string {
  return entries
    .map((entry) =>
      [
        `### ${entry.emotion}`,
        `- 场景：${entry.scene}`,
        `- 对白1：${entry.lines[0]}`,
        `- 对白2：${entry.lines[1]}`,
      ].join('\n'),
    )
    .join('\n\n');
}

export const CHARACTER_DIALOGUE_PRESET_ID = 'tavern-character-dialogue';
export const CHARACTER_DIALOGUE_REVIEWER_PRESET_ID = 'tavern-character-dialogue-reviewer';

/**
 * Character Dialogue Author SubAgent (`tavern-character-dialogue`).
 * Shares the `character` model route, authors and revises `DIALOGUES.md` inside the staging
 * directory after the player accepts a character prototype.
 */
export class CharacterDialogueAgent extends TavernAgent {
  readonly role = 'character' as const;
  readonly presetId = CHARACTER_DIALOGUE_PRESET_ID;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;
  override readonly allowBashTool = false;

  resolveCwd(target: AgentRunTarget): string {
    if (!target.reviewId) {
      throw new Error('人物对白示例生成需要提供 reviewId');
    }
    const dir = this.runtime().workspace.stagingDir(target.gameId, target.reviewId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  buildSystemPrompt(): string {
    return [
      '<role>',
      '你是角色对白示例作者。基于已确认的人物卡与世界观背景，为该角色编写「日常 + Plutchik 八种基础情绪（喜悦、悲伤、愤怒、恐惧、惊讶、厌恶、信任、期待）」的对白示例，写入当前目录的 `DIALOGUES.md`。',
      '</role>',
      '',
      '<rules>',
      '1. 必须完整覆盖 9 个小节：`日常`、`喜悦`、`悲伤`、`愤怒`、`恐惧`、`惊讶`、`厌恶`、`信任`、`期待`（严格使用 `### <名称>`）。',
      '2. 每个小节先由你自己设计 1 个具体、贴合该角色日常身份与世界观的触发场景（`- 场景：…`），确保情绪来得自然合理、对白不莫名其妙；再写恰好 2 句角色在该场景下脱口而出的对白（`- 对白1：…`、`- 对白2：…`）。',
      '3. 追求真实活人感，严禁 AI 味：',
      '   - 贴合角色的年龄、身份、性格底色与说话习惯，9 种情绪里能听出是同一个具体的人；',
      '   - 严禁在台词里直白播报情绪词（如“我好生气/我感到悲伤/我很信任你”），改用口吻、停顿、反问、具体物件、回避或潜台词折射情绪；',
      '   - 省去冗余“你/我”主语，拒绝翻译腔、客服腔、工整复句（“不仅……而且……”）、网文排比、说教升华与舞台独白腔；',
      '   - 对白里只写角色说出口的话（可用中文引号包裹，可含自然口语停顿），不夹带长段旁白或括号动作描写。',
      '4. 收到审校修改意见时，逐条落实修改，不要敷衍微调几个字。',
      '5. 零内部信息：正文严禁出现文件名、路径、系统术语或内部编号；只修改当前目录内的 `DIALOGUES.md`。',
      '</rules>',
      '',
      '<output>',
      '在当前目录写入 `DIALOGUES.md`（无 frontmatter、无导语），严格遵循以下格式：',
      '```markdown',
      '### 日常',
      '- 场景：一句具体、贴合身份的触发情境',
      '- 对白1：「角色说出口的第一句话」',
      '- 对白2：「角色说出口的第二句话」',
      '',
      '### 喜悦',
      '- 场景：...',
      '- 对白1：「...」',
      '- 对白2：「...」',
      '```',
      '依次完整写出全部 9 个小节。',
      '</output>',
    ].join('\n');
  }

  readValidatedDialogues(gameId: string, reviewId: string): string {
    const file = path.join(this.runtime().workspace.stagingDir(gameId, reviewId), DIALOGUES_FILENAME);
    if (!fs.existsSync(file)) {
      throw new Error(`未找到对白示例文件 ${DIALOGUES_FILENAME}，请先在当前目录写入 ${DIALOGUES_FILENAME}`);
    }
    const entries = parseCharacterDialogues(fs.readFileSync(file, 'utf-8'));
    return formatCharacterDialoguesMarkdown(entries);
  }

  override validateTurnStop(agent: Agent): string | undefined {
    const { gameId, reviewId } = resolveStagingTarget(this.runtime(), agent);
    try {
      this.readValidatedDialogues(gameId, reviewId);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  async writeInitial(
    proposal: CharacterProposal,
    target: DesignTarget,
    worldSummary: string,
  ): Promise<string> {
    const cwd = this.resolveCwd(target);
    const prompt = [
      `请先用 read 读取当前目录的 \`PROPOSAL.md\`（人物：${proposal.name}，${proposal.gender}·${proposal.ageRange}），了解该人物的性格、外貌、常穿的打扮与日常身份。`,
      ...(worldSummary ? [`世界观摘要（用于确保场景与用词符合时代/世界设定）：\n${worldSummary}`] : []),
      '请围绕该角色生成「日常 + 喜悦、悲伤、愤怒、恐惧、惊讶、厌恶、信任、期待」共 9 组对白示例，写入当前目录的 `DIALOGUES.md`。',
    ].join('\n\n');

    await this.runPreset({
      parent: target.agent,
      label: `对白示例生成：${proposal.name}`,
      cwd,
      prompt,
    });
    return this.readValidatedDialogues(target.gameId, target.reviewId);
  }

  async revise(
    proposal: CharacterProposal,
    target: DesignTarget,
    round: number,
    verdict: DialogueReviewVerdict,
    worldSummary: string,
  ): Promise<string> {
    const cwd = this.resolveCwd(target);
    const issueLines = verdict.issues.map(
      (item, idx) =>
        `${idx + 1}. 【${item.emotion}｜${item.dimension}】问题：${item.problem}｜修改建议：${item.suggestion}`,
    );
    const prompt = [
      `请先用 read 读取当前目录的 \`PROPOSAL.md\` 与 \`DIALOGUES.md\`（人物：${proposal.name}）。`,
      ...(worldSummary ? [`世界观摘要：\n${worldSummary}`] : []),
      `第 ${round} 轮去 AI 味审校未通过，总体意见：${verdict.summary}`,
      ['需要逐条修改的问题：', ...issueLines].join('\n'),
      '请针对上述每一条意见重写对应小节的场景或对白，确保其余小节依然自然且格式完整，更新当前目录的 `DIALOGUES.md`。',
    ].join('\n\n');

    await this.runPreset({
      parent: target.agent,
      label: `对白示例修订(第${round}轮)：${proposal.name}`,
      cwd,
      prompt,
    });
    return this.readValidatedDialogues(target.gameId, target.reviewId);
  }
}

/**
 * Character Dialogue Anti-AI-ism Reviewer SubAgent (`tavern-character-dialogue-reviewer`).
 * Read-only reviewer with its own configurable model role (`characterDialogueReviewer`) that
 * evaluates `DIALOGUES.md` across 6 anti-AI-ism dimensions and emits `DialogueReviewVerdict`.
 */
export class CharacterDialogueReviewerAgent extends TavernAgent {
  readonly role = 'characterDialogueReviewer' as const;
  readonly presetId = CHARACTER_DIALOGUE_REVIEWER_PRESET_ID;
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'read-only' as const;
  override readonly allowBashTool = false;

  resolveCwd(target: AgentRunTarget): string {
    if (!target.reviewId) {
      throw new Error('人物对白审核需要提供 reviewId');
    }
    return this.runtime().workspace.stagingDir(target.gameId, target.reviewId);
  }

  buildSystemPrompt(): string {
    return [
      '<role>',
      '你是严苛的中文人物对白「去 AI 味」审校。你需要阅读当前目录中的 `PROPOSAL.md`（人物设定）与 `DIALOGUES.md`（日常 + Plutchik 8 情绪对白示例），从多个维度挑出 AI 味重或不自然的地方，并通过 `structured_output` 提交审校结果。',
      '</role>',
      '',
      '<dimensions>',
      '请逐一从以下六个维度审视全部 9 组场景与 18 句对白：',
      '1. 书面/翻译/客服腔：是否每句堆砌多余的“你/我”主语、使用工整书面复句（“不仅……而且……”“虽然……但是……”）、客服式客套或心理咨询师式复述。',
      '2. AI 模板句与说教升华：是否出现“空气仿佛凝固”“这不仅仅关乎……”等高频 AI 陈词滥调、排比抒情、强行拔高价值或爹味说教。',
      '3. 情绪直白播报（Tell 而不 Show）：是否在台词里直接报出情绪名称（如“我好愤怒/我太悲伤了/我很信任你”），而非通过语气、停顿、具体事物、回避或反讽自然折射情绪。',
      '4. 场景与对白因果自然度：触发场景是否具体、符合该角色的日常身份与世界观，对白是否自然承接该场景，而非莫名其妙的戏剧化独白或舞台腔宣誓。',
      '5. 人设贴合与辨识度（防千人一面）：把角色名字遮住，这 18 句话是否仍能听出是这个具体年龄、身份、性格的人在说话；不同情绪下是否仍保有统一的说话底色与真实落差。',
      '6. 口语呼吸感与字数节奏：是否像真人张口即出的自然口语（允许省略、打断、半截话、短促反问），避免每句长度雷同、句句工整完整。',
      '</dimensions>',
      '',
      '<rules>',
      '- 必须先用 `read` 读取 `PROPOSAL.md` 与 `DIALOGUES.md`，不可凭空评审。',
      '- 宁缺毋滥，只要存在明显 AI 味、舞台腔、情绪直报或千人一面问题，必须判 `passed: false` 并逐条指出具体情绪、命中维度、问题所在与可执行修改方向。',
      '- 若整组对白已足够自然、活人感强且贴合人设，判 `passed: true`（`issues` 为空数组），不要为了挑刺而吹毛求疵。',
      '- 必须通过 `structured_output` 提交结果。',
      '</rules>',
    ].join('\n');
  }

  override validateStructuredOutput(args: unknown): void {
    const verdict = args as Partial<DialogueReviewVerdict>;
    if (typeof verdict?.passed !== 'boolean') {
      throw new Error('审校结果缺少布尔字段 passed');
    }
    if (!verdict.summary || !verdict.summary.trim()) {
      throw new Error('审校结果缺少总体评价 summary');
    }
    if (!Array.isArray(verdict.issues)) {
      throw new Error('审校结果缺少 issues 数组');
    }
    if (!verdict.passed && verdict.issues.length === 0) {
      throw new Error('当 passed 为 false 时，issues 至少必须包含 1 条具体修改意见');
    }
    for (const issue of verdict.issues) {
      if (!ALLOWED_EMOTION_SET.has(issue?.emotion)) {
        throw new Error(`issues 包含无效情绪名称：${String(issue?.emotion)}`);
      }
      if (!issue?.dimension?.trim() || !issue?.problem?.trim() || !issue?.suggestion?.trim()) {
        throw new Error(`情绪「${issue.emotion}」的审核意见必须完整填写 dimension、problem 与 suggestion`);
      }
    }
  }

  async review(
    proposal: CharacterProposal,
    target: DesignTarget,
    round: number,
    worldSummary: string,
  ): Promise<DialogueReviewVerdict> {
    const cwd = this.resolveCwd(target);
    const prompt = [
      `当前为第 ${round}/${MAX_DIALOGUE_REVIEW_ROUNDS} 轮审校。`,
      `请用 read 工具读取当前目录的 \`PROPOSAL.md\`（人物：${proposal.name}，${proposal.gender}·${proposal.ageRange}）与 \`DIALOGUES.md\`。`,
      ...(worldSummary ? [`世界观摘要：\n${worldSummary}`] : []),
      '请按六个维度严格审校全部 9 组场景与 18 句对白是否 AI 味太重，并通过 `structured_output` 提交审核结论与修改意见。',
    ].join('\n\n');

    const result = await this.runPreset<DialogueReviewVerdict>({
      parent: target.agent,
      label: `对白去AI味审核(第${round}轮)：${proposal.name}`,
      cwd,
      prompt,
      outputSchema: DIALOGUE_REVIEW_OUTPUT_SCHEMA,
    });
    if (!result.structured) {
      throw new Error('人物对白审核 SubAgent 未返回结构化审核结论');
    }
    return result.structured;
  }
}

export interface DialogueGenerationResult {
  dialoguesMarkdown: string;
  reviewRounds: number;
  passed: boolean;
}

/**
 * Orchestrate post-acceptance Plutchik dialogue example generation + up to 2 rounds of
 * anti-AI-ism review & revision inside the staging directory.
 */
export async function generateAndReviewCharacterDialogues(params: {
  dialogueAgent: CharacterDialogueAgent;
  reviewerAgent: CharacterDialogueReviewerAgent;
  proposal: CharacterProposal;
  target: DesignTarget;
  worldMd: string;
  maxRounds?: number;
}): Promise<DialogueGenerationResult> {
  const maxRounds = Math.max(0, params.maxRounds ?? MAX_DIALOGUE_REVIEW_ROUNDS);
  const worldSummary = buildMinimalWorldContext(params.worldMd);

  let dialoguesMarkdown = await params.dialogueAgent.writeInitial(
    params.proposal,
    params.target,
    worldSummary,
  );

  let reviewRounds = 0;
  let passed = false;

  for (let round = 1; round <= maxRounds; round++) {
    reviewRounds = round;
    const verdict = await params.reviewerAgent.review(
      params.proposal,
      params.target,
      round,
      worldSummary,
    );
    if (verdict.passed) {
      passed = true;
      break;
    }
    dialoguesMarkdown = await params.dialogueAgent.revise(
      params.proposal,
      params.target,
      round,
      verdict,
      worldSummary,
    );
  }

  return {
    dialoguesMarkdown,
    reviewRounds,
    passed,
  };
}
