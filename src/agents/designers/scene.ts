import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { createSceneContextTool } from '../../tools/designer-tools.ts';
import type { DesignRevision, SceneProposal } from '../../ui/remote.ts';
import {
  MAX_SCENE_CLAUSE_UNITS,
  MAX_SCENE_COMMA_CLAUSES,
  MAX_SCENE_SENTENCE_UNITS,
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertConciseProse,
  assertNoMetadataLeak,
  sceneFieldConcisenessPolicy,
} from '../../validators/index.ts';
import { DesignerAgent } from './base.ts';
import { formatRevisionNotes, type DesignTarget } from './review.ts';

/** `consult_scene` tool arguments: the objective spatial requirements of a new place. */
export interface SceneDesignArgs {
  name: string;
  spaceType: string;
  parentSceneId?: string;
  spatialConstraints?: string;
}

export const MAX_SCENE_CLAUSE_CHARS = MAX_SCENE_CLAUSE_UNITS;
export const MAX_SCENE_SENTENCE_CHARS = MAX_SCENE_SENTENCE_UNITS;
export { MAX_SCENE_COMMA_CLAUSES };

function assertConciseField(fieldLabel: string, text: string): void {
  assertNoMetadataLeak(text, {
    categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
    label: `场景提案「${fieldLabel}」`,
  });
  assertConciseProse(text, sceneFieldConcisenessPolicy(fieldLabel));
}

export function assertConciseSceneProposal(proposal: SceneProposal): void {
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
 * Scene Designer SubAgent (`tavern-scene`).
 * Produces concise, style-free, structured spatial specifications (`PROPOSAL.md`: vocabulary first,
 * short phrases second, strictly no long prose sentences or literary rendering) and explicit Subject
 * ownership (`ownerId` XOR `newSubject`) in its staging `cwd`, without accessing `writing` preferences.
 */
export class SceneDesignerAgent extends DesignerAgent<SceneProposal> {
  readonly role = 'scene' as const;
  readonly presetId = 'tavern-scene';

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createSceneContextTool(this.runtime)];
  }

  buildSystemPrompt(): string {
    return [
      '你是场景结构设计顾问。你的职责是依据当前世界背景、空间层级与玩家的场景偏好，输出直白、简短、结构化、去文风的空间设定底稿，并明确该空间归属的主体。',
      '你看不到玩家的文风偏好。该底稿仅向玩家与后续叙事提供客观空间事实，严禁带有文学化环境渲染、感官抒情辞藻、比喻拟人修辞或散文化描写。',
      '',
      '表达粒度硬性规则：',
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
      '- xxx',
      '',
      '## 氛围与细节',
      '',
      '- xxx',
      '```',
      '6. 不要修改当前目录以外的任何文件。',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): SceneProposal {
    const proposal = this.runtime().workspace.parseSceneProposal(gameId, reviewId);
    assertConciseSceneProposal(proposal);
    return proposal;
  }

  toMarkdown(proposal: SceneProposal): string {
    const owner = proposal.newSubject?.name || proposal.ownerName || '';
    return [
      `**${proposal.name}**（${proposal.spaceType}${owner ? ` · 归属：${owner}` : ''}）`,
      `#### 空间结构\n${proposal.structure}`,
      `#### 氛围与细节\n${proposal.atmosphere}`,
    ].join('\n\n');
  }

  async design(
    args: SceneDesignArgs,
    target: DesignTarget,
    revisions: readonly DesignRevision<SceneProposal>[],
  ): Promise<SceneProposal> {
    const ws = this.runtime().workspace;
    const cwd = this.resolveCwd(target);
    const parentSceneId = args.parentSceneId ?? null;

    const observerDocs = ws.readObserverDocs(target.gameId, 'scene');
    const scenePos = ws.getScenePosition(target.gameId, target.chapterId);
    const parentScene = parentSceneId ? ws.getScene(target.gameId, parentSceneId) : null;
    const subjects = ws.listSubjects(target.gameId).slice(0, 30);
    const revisionNotes = formatRevisionNotes(revisions, (p) => p.name);

    const prompt = [
      `目标空间名称：${args.name}`,
      `空间类型：${args.spaceType}`,
      `父空间：${parentScene ? `${parentScene.name} (${parentScene.id})` : '无（顶层空间，parentSceneId 填 null）'}`,
      ...(args.spatialConstraints ? [`物理与情境约束：${args.spatialConstraints}`] : []),
      `当前章节所在位置：${scenePos.currentScene ? `${scenePos.currentScene.name} (${scenePos.currentScene.id})` : '尚未进入具体场景'}`,
      `已确认世界背景节选：\n${ws.readWorldMd(target.gameId).trim()}`,
      `当前已登记主体前 30 项（更多可调用 read_scene_context 分页查看）：\n${JSON.stringify(subjects)}`,
      `玩家场景偏好摘要：\n${observerDocs.summaryMd.trim()}`,
      `待验证场景偏好假设：\n${observerDocs.hypothesesMd.trim()}`,
      ...(revisionNotes ? [revisionNotes] : []),
      `请在当前工作目录写入完整的 \`PROPOSAL.md\`（parentSceneId 请保持为 ${parentSceneId ? JSON.stringify(parentSceneId) : 'null'}；严格执行「能用词汇就用词汇，其次是短句，严禁长句描述」，去除一切环境渲染与文学修辞，仅客观罗列结构化空间词条）。`,
    ].join('\n\n');

    await this.runPreset({
      parent: target.agent,
      label: `场景构思：${args.name.slice(0, 18)}`,
      cwd,
      prompt,
      signal: target.signal,
    });

    return this.parseProposal(target.gameId, target.reviewId);
  }
}
