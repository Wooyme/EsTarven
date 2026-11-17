import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { createSceneContextTool } from '../../tools/designer-tools.ts';
import type { ConsultationHistoryItem, SceneProposalPublic } from '../../ui/remote.ts';
import { DesignerAgent } from './base.ts';

export interface SceneGenerationInput {
  reviewId: string;
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  name: string;
  spaceType: string;
  parentSceneId: string | null;
  spatialConstraints?: string;
  history?: ConsultationHistoryItem[];
  latestPreference?: string;
  signal?: AbortSignal;
}

export const MAX_SCENE_CLAUSE_CHARS = 20;
export const MAX_SCENE_SENTENCE_CHARS = 30;
export const MAX_SCENE_COMMA_CLAUSES = 3;

const INTERNAL_TECH_DETAIL_RE =
  /\b(?:PROFILE|MEMORY|HYPOTHESES|SUMMARY|PROPOSAL|REVIEW|WORLD|DIRECTION|OPENING|CHAPTER|ARCHIVE_DRAFT)\.md\b|\bevents\.jsonl\b|\btext-snapshots\.jsonl\b/i;

function measureEffectiveChars(raw: string): number {
  const normalized = raw
    .replace(/[*_`~]/g, '')
    .replace(/[A-Za-z0-9_./:@#-]+/g, 'xx')
    .replace(/[\s()（）[\]【】「」『』<>《》"'“”‘’—…·]/g, '');
  return [...normalized].length;
}

function previewSnippet(raw: string, maxLen = 28): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

function assertConciseField(fieldLabel: string, text: string): void {
  if (INTERNAL_TECH_DETAIL_RE.test(text)) {
    throw new Error(
      `场景提案「${fieldLabel}」不得暴露内部文件名或底层技术标识，请改用面向玩家的直白客观表述。`,
    );
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith('```') ||
      /^-{3,}$/.test(trimmed) ||
      /^\|?(?:\s*:?-{2,}:?\s*[|｜])+\s*:?-{2,}:?\s*[|｜]?$/.test(trimmed)
    ) {
      continue;
    }

    const cells = /[|｜]/.test(trimmed)
      ? trimmed
          .split(/[|｜]/)
          .map((c) => c.trim())
          .filter(Boolean)
      : [trimmed];

    for (const rawCell of cells) {
      const strippedCell = rawCell
        .replace(/^#{1,6}\s+/, '')
        .replace(/^(?:[-*+]|\d+[.)、])\s*/, '')
        .trim();
      if (!strippedCell) continue;

      const statements = strippedCell
        .split(/[。！？!?；;]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      for (const rawStatement of statements) {
        let statement = rawStatement;
        const labelMatch = /^([^：:，,、/→←↔]{1,16})[：:](?!\/)\s*(.+)$/.exec(statement);
        if (labelMatch && measureEffectiveChars(labelMatch[1]) <= 12) {
          statement = labelMatch[2].trim();
        }
        if (!statement) continue;

        const commaClauses = statement
          .split(/[，,]+/)
          .map((c) => c.trim())
          .filter(Boolean);

        if (commaClauses.length > MAX_SCENE_COMMA_CLAUSES) {
          throw new Error(
            `场景提案「${fieldLabel}」存在连续逗号长句（「${previewSnippet(rawStatement)}」，含 ${commaClauses.length} 个逗号分句，上限 ${MAX_SCENE_COMMA_CLAUSES} 个）。请遵循「能用词汇就用词汇，其次是短句，严禁长句描述」，改为顿号「、」词组罗列或分条短项。`,
          );
        }

        let sentenceEffectiveChars = 0;
        for (const clause of commaClauses) {
          const enumItems = clause
            .split(/(?:[、/→←↔]+|<->|->|<-|=>)/)
            .map((item) => item.trim())
            .filter(Boolean);
          let maxItemChars = 0;
          let totalEnumChars = 0;
          let longEnumCount = 0;

          for (const item of enumItems) {
            const chars = measureEffectiveChars(item);
            if (chars > MAX_SCENE_CLAUSE_CHARS) {
              throw new Error(
                `场景提案「${fieldLabel}」单分句或词条过长（「${previewSnippet(item)}」，有效字数 ${chars}，上限 ${MAX_SCENE_CLAUSE_CHARS}）。请遵循「能用词汇就用词汇，其次是短句，严禁长句描述」，删去文学修饰与环境渲染，拆分为简短词汇或短词条。`,
              );
            }
            if (chars > maxItemChars) maxItemChars = chars;
            totalEnumChars += chars;
            if (chars > 10) longEnumCount += 1;
          }

          if (longEnumCount >= 2 && totalEnumChars > MAX_SCENE_SENTENCE_CHARS) {
            throw new Error(
              `场景提案「${fieldLabel}」使用顿号串联了多个较长分句（「${previewSnippet(clause)}」）。请改为简短名词词组或拆分为独立列表项，严禁变相撰写长句描述。`,
            );
          }

          sentenceEffectiveChars += longEnumCount >= 2 ? totalEnumChars : maxItemChars;
        }

        if (commaClauses.length > 1 && sentenceEffectiveChars > MAX_SCENE_SENTENCE_CHARS) {
          throw new Error(
            `场景提案「${fieldLabel}」单句过长（「${previewSnippet(rawStatement)}」，有效字数 ${sentenceEffectiveChars}，上限 ${MAX_SCENE_SENTENCE_CHARS}）。请遵循「能用词汇就用词汇，其次是短句，严禁长句描述」，去除文学化环境描写，改用词汇或极简短分句。`,
          );
        }
      }
    }
  }
}

export function assertConciseSceneProposal(proposal: SceneProposalPublic): void {
  assertConciseField('空间名称 (name)', proposal.name);
  assertConciseField('空间类型 (spaceType)', proposal.spaceType);
  assertConciseField('空间结构 (## 空间结构)', proposal.structure);
  assertConciseField('氛围与细节 (## 氛围与细节)', proposal.atmosphere);
  if (proposal.newSubject) {
    assertConciseField('新建主体名称 (newSubject.name)', proposal.newSubject.name);
    assertConciseField('新建主体已知信息 (newSubject.knownFacts)', proposal.newSubject.knownFacts);
  }
}

/**
 * Scene Designer SubAgent (`tarven-scene`).
 * Produces concise, style-free, structured spatial specifications (`PROPOSAL.md`: vocabulary first,
 * short phrases second, strictly no long prose sentences or literary rendering) and explicit Subject
 * ownership (`ownerId` XOR `newSubject`) in its staging `cwd`, without accessing `writing` preferences.
 */
export class SceneDesignerAgent extends DesignerAgent<SceneProposalPublic> {
  readonly role = 'scene' as const;
  readonly presetId = 'tarven-scene';

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createSceneContextTool(this.runtime)];
  }

  buildSystemPrompt(): string {
    return [
      '你是场景结构设计顾问。你的职责是依据当前世界背景、空间层级与玩家的场景偏好，输出直白、简短、结构化、去文风的空间设定底稿，并明确该空间归属的主体。',
      '你看不到玩家的文风偏好。该底稿仅向玩家与后续叙事提供客观空间事实，严禁带有文学化环境渲染、感官抒情辞藻、比喻拟人修辞或散文化描写，严禁以自身行文风格引导后续正文。',
      '',
      '表达粒度硬性规则（最高优先级）：',
      '1. 能用词汇就用词汇：优先使用名词词组、属性短标签、键值词条（多要素用顿号「、」或无序列表罗列）。',
      '2. 其次是短句：仅在拓扑连接、方位动线或客观状态无法单靠词汇表达时，使用直白无修辞的极简短分句（单分句不超过 20 字，单句不超过 30 字，单句逗号分句不超过 3 个）。',
      '3. 严禁使用长句描述：禁止连续修饰长定语、多逗号复句、散文句式、意境烘托或主观情绪描写。',
      '',
      '工作原则：',
      '1. 可按需调用 `read_scene_context` 查询世界设定、已有空间和已登记主体目录。',
      '2. 每个空间都必须显式归属给一个拥有主观能动性的具体主体（个人、群体组织、神秘意志、智慧造物等契合题材的对象），空间本身不能充当归属主体：',
      '   - 若归属给当前故事已登记的主体，在 frontmatter 填写 `ownerId: <已有主体ID>`（不要同时填写 `newSubject`）。',
      '   - 若尚无合适主体，在 frontmatter 填写 `newSubject: {"name":"称呼","kind":"individual","knownFacts":"简短客观身份词条"}`（`kind` 可选 `individual`、`collective`、`mystic`、`construct`；`knownFacts` 同样须用词汇或短句，严禁长句，严禁夹带外貌、性格等完整人物档案字段，也不要填写 `ownerId`）。',
      '3. 只客观罗列常规空间拓扑、物理特征、功能分区、常驻陈设与当下日常状态，严禁预设悬念机关、幕后阴谋或后续剧情伏笔。',
      '4. 面向玩家展示的正文与新建主体字段请使用自然名称，严禁暴露内部文件名、机器 ID、置信度数值、哈希签名或后台调度术语；严禁使用 Markdown 表格，统一使用无序列表或简短词条。',
      '5. 在当前工作目录直接写入 `PROPOSAL.md`（二级标题须严格保持 `## 空间结构` 与 `## 氛围与细节`，节内一律用结构化短词条罗列），格式如下：',
      '```markdown',
      '---',
      'name: 空间名称',
      'spaceType: 空间类型',
      'parentSceneId: null',
      'ownerId: 已有主体ID（与 newSubject 二选一）',
      '---',
      '',
      '# 空间名称',
      '',
      '## 空间结构',
      '',
      '- 拓扑连接：北接老街主路，后门通内院，木梯通二楼',
      '- 尺度格局：单开间双层砖木结构，前店后坊',
      '- 功能分区：前堂茶座区（四张方桌）、东侧柜台、后侧茶灶间',
      '',
      '## 氛围与细节',
      '',
      '- 采光通风：临街敞门自然光，半垂竹帘，穿堂风',
      '- 物理要素：水沸声、木柴烘烤味、干茶气味',
      '- 陈设状态：粗陶茶具、铜水壶、挂墙价目木牌、桌面整洁',
      '```',
      '6. 不要修改当前目录以外的任何文件。',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): SceneProposalPublic {
    const proposal = this.runtime().workspace.parseSceneProposal(gameId, reviewId);
    assertConciseSceneProposal(proposal);
    return proposal;
  }

  toPublicProposal(record: SceneProposalPublic): SceneProposalPublic {
    return record;
  }

  async generateProposal(input: SceneGenerationInput): Promise<SceneProposalPublic> {
    const host = this.runtime();
    const ws = host.workspace;
    const cwd = this.resolveCwd({ gameId: input.gameId, reviewId: input.reviewId });

    const observerDocs = ws.readObserverDocs(input.gameId, 'scene');
    const scenePos = ws.getScenePosition(input.gameId, input.chapterId);
    const parentScene = input.parentSceneId ? ws.getScene(input.gameId, input.parentSceneId) : null;
    const subjects = ws.listSubjects(input.gameId).slice(0, 30);

    const revisionNotes =
      input.history && input.history.length > 0
        ? [
            '此前候选版本与玩家调整意见：',
            ...input.history.map(
              (h) =>
                `- 第 ${h.version} 版（${(h.output as SceneProposalPublic).name}）${h.preference ? `｜玩家意见：${h.preference}` : ''}`,
            ),
            ...(input.latestPreference ? [`本次最新修改要求：${input.latestPreference}`] : []),
          ].join('\n')
        : input.latestPreference
          ? `玩家修改要求：${input.latestPreference}`
          : '';

    const prompt = [
      `目标空间名称：${input.name}`,
      `空间类型：${input.spaceType}`,
      `父空间：${parentScene ? `${parentScene.name} (${parentScene.id})` : '无（顶层空间，parentSceneId 填 null）'}`,
      ...(input.spatialConstraints?.trim() ? [`物理与情境约束：${input.spatialConstraints.trim()}`] : []),
      `当前章节所在位置：${scenePos.currentScene ? `${scenePos.currentScene.name} (${scenePos.currentScene.id})` : '尚未进入具体场景'}`,
      `已确认世界背景节选：\n${ws.readWorldMd(input.gameId).trim()}`,
      `当前已登记主体前 30 项（更多可调用 read_scene_context 分页查看）：\n${JSON.stringify(subjects)}`,
      `玩家场景偏好摘要：\n${observerDocs.summaryMd.trim()}`,
      `待验证场景偏好假设：\n${observerDocs.hypothesesMd.trim()}`,
      ...(revisionNotes ? [revisionNotes] : []),
      `请在当前工作目录写入完整的 \`PROPOSAL.md\`（parentSceneId 请保持为 ${input.parentSceneId ? JSON.stringify(input.parentSceneId) : 'null'}；严格执行「能用词汇就用词汇，其次是短句，严禁长句描述」，去除一切环境渲染与文学修辞，仅客观罗列结构化空间词条）。`,
    ].join('\n\n');

    await this.runOneShotSubagent({
      parentSessionId: input.parentSessionId,
      namePrefix: 'scene',
      label: `场景构思：${input.name.slice(0, 18)}`,
      cwd,
      prompt,
      signal: input.signal,
    });

    return this.parseProposal(input.gameId, input.reviewId);
  }
}
