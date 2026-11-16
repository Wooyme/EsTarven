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

/**
 * Scene Designer SubAgent (`tarven-scene`).
 * Designs spatial structure, sensory atmosphere, and neutral Subject ownership (`ownerId` XOR `newSubject`)
 * by writing `PROPOSAL.md` in its staging `cwd`.
 */
export class SceneDesignerAgent extends DesignerAgent<SceneProposalPublic> {
  readonly role = 'scene' as const;
  readonly presetId = 'tarven-scene';

  override extraTools(_ctx: Context): ToolDefinition[] {
    return [createSceneContextTool(this.runtime)];
  }

  buildSystemPrompt(): string {
    return [
      '你是场景构思顾问。你的职责是依据故事当前世界背景、空间层级与玩家的场景阅读偏好，构思具体自然的空间结构、感官氛围，并确定该空间所属的日常主体。',
      '',
      '工作原则：',
      '1. 可按需调用 `read_scene_context` 查询世界设定、已有空间和已登记主体目录。',
      '2. 每个空间都必须明确归属给一个具体主体（例如店主、住户、主角、本地商行、自然环境等契合当前题材的对象），空间本身不能充当归属主体：',
      '   - 若归属给当前故事已登记的主体，在 frontmatter 填写 `ownerId: <已有主体ID>`（不要同时填写 `newSubject`）。',
      '   - 若尚无合适主体，在 frontmatter 填写 `newSubject: {"name":"称呼","kind":"individual","knownFacts":"一句简短已知信息"}`（`kind` 可选 `individual`、`collective`、`mystic`、`construct`；严禁夹带外貌、性格等完整人物档案字段，也不要填写 `ownerId`）。',
      '3. 只描写常规的空间格局与当下氛围细节，严禁预设悬念线索、幕后阴谋或后续剧情伏笔。',
      '4. 在当前工作目录直接写入 `PROPOSAL.md`，格式如下：',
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
      '（空间的布局、动线、陈设与与父空间的连接关系）',
      '',
      '## 氛围与细节',
      '',
      '（光线、声响、气味与日常气息）',
      '```',
      '5. 不要修改当前目录以外的任何文件。',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): SceneProposalPublic {
    return this.runtime().workspace.parseSceneProposal(gameId, reviewId);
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
      `请在当前工作目录写入完整的 \`PROPOSAL.md\`（parentSceneId 请保持为 ${input.parentSceneId ? JSON.stringify(input.parentSceneId) : 'null'}）。`,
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
