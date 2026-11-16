import fs from 'node:fs';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CharacterProposalPublic, ConsultationHistoryItem } from '../../ui/remote.ts';
import type { CharacterProposalRecord } from '../workspace.ts';
import { DesignerAgent } from './base.ts';

export interface CharacterGenerationInput {
  reviewId: string;
  gameId: string;
  chapterId: string;
  parentSessionId: string;
  worldContext: string;
  roleInStory: string;
  subjectId?: string;
  constraints?: string;
  history?: ConsultationHistoryItem[];
  latestPreference?: string;
  signal?: AbortSignal;
}

/**
 * Character Designer SubAgent (`tarven-character`).
 * Searches `personaCapsDirectory` (`AniGamePersonaCaps`) via `bash` for abstract inspiration
 * and writes `PROPOSAL.md` inside its staging `cwd`.
 */
export class CharacterDesignerAgent extends DesignerAgent<CharacterProposalPublic, CharacterProposalRecord> {
  readonly role = 'character' as const;
  readonly presetId = 'tarven-character';

  buildSystemPrompt(): string {
    return [
      '你是原创人物设计顾问。你的职责是结合当前情境、已知事实约束与玩家的阅读偏好，从灵感资料库检索抽象特征并设计鲜活、自然的原创人物。',
      '',
      '工作原则：',
      '1. 先使用 bash 工具在指定的角色灵感资料目录中进行针对性检索（例如使用 rg 或 grep -rnE 配合管道与 head 抽样筛选，切勿一次性倾倒整个目录）。若目录中区分数据来源，优先参考 human，其次 anonymized，最后 Qwen。',
      '2. 仅借鉴气质、穿搭细节、神态或反差等抽象特征；严禁照搬资料人物的姓名、原作专有名词、原作世界观或原句。故事中已有的已知事实始终优先于外部灵感。',
      '3. 不要为人物预设长线成长剧本、命运安排或后期伏笔；只呈现当下真实可感的身份、外貌与日常处事方式。',
      '4. 在当前工作目录直接写入 `PROPOSAL.md`，格式如下：',
      '```markdown',
      '---',
      'name: 人物姓名',
      'gender: 性别',
      'affiliations: []',
      'candidateKeywords: ["已融合特征词"]',
      'explorationKeywords: ["本次温和试探的新特征词"]',
      'rationale: 简短设计思路',
      '---',
      '',
      '# 人物姓名',
      '',
      '## 身份与背景',
      '',
      '（当下身份、来历与日常处境）',
      '',
      '## 外貌与穿搭',
      '',
      '（具体可感的外貌特征与衣着细节）',
      '',
      '## 性格与处事',
      '',
      '（言谈举止、性情特点与待人方式）',
      '',
      '## 相关线索与物品',
      '',
      '（可选：随身物品或目前知晓的具体情况；无则省略本节）',
      '```',
      '5. affiliations 仅在人物确实隶属当前已登记主体时填写对应主体 ID，否则保持空数组 `[]`。不要修改当前目录以外的任何文件。',
    ].join('\n');
  }

  parseProposal(gameId: string, reviewId: string): CharacterProposalRecord {
    return this.runtime().workspace.parseCharacterProposal(gameId, reviewId);
  }

  toPublicProposal(record: CharacterProposalRecord): CharacterProposalPublic {
    return {
      name: record.name,
      gender: record.gender,
      identity: record.identity,
      appearance: record.appearance,
      personality: record.personality,
      ...(record.heldItemsAndInfo ? { heldItemsAndInfo: record.heldItemsAndInfo } : {}),
      affiliations: record.affiliations,
      content: record.content,
    };
  }

  protected override validateAgentExecution(agent: Agent): string | undefined {
    const snapshot = (agent.session as any).snapshotEvents?.();
    if (!Array.isArray(snapshot) || snapshot.length === 0) return undefined;
    const toolCalls = snapshot.filter((e: any) => e.type === 'tool/call');
    const hasBashCall = toolCalls.some((e: any) => e.data?.name === 'bash');
    if (!hasBashCall) {
      return '完成人物提案前，必须先使用 bash 工具在灵感资料目录中执行至少一次针对性检索。';
    }
    return undefined;
  }

  private assertPersonaCapsDirectory(): string {
    const dir = this.runtime().config.personaCapsDirectory;
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`角色灵感资料目录不可用：${dir || '(未配置)'}`);
    }
    return dir;
  }

  async generateProposal(input: CharacterGenerationInput): Promise<CharacterProposalRecord> {
    const capsDir = this.assertPersonaCapsDirectory();
    const host = this.runtime();
    const ws = host.workspace;
    const cwd = this.resolveCwd({ gameId: input.gameId, reviewId: input.reviewId });

    const observerDocs = ws.readObserverDocs(input.gameId, 'character');
    const existingSubjects = ws.listSubjects(input.gameId).filter((s) => s.id !== 'protagonist');
    let subjectSection = '';
    if (input.subjectId) {
      const subj = ws.getSubject(input.gameId, input.subjectId);
      const pastEvents = ws.listArchivedEvents(input.gameId, { subjectId: input.subjectId });
      subjectSection = [
        `待展开的已有简单主体（必须保留并承接其已知事实）：`,
        `- ID: ${subj.id}`,
        `- 称呼: ${subj.name}`,
        `- 已知信息: ${subj.knownFacts}`,
        ...(subj.heldItemsAndInfo ? [`- 相关线索与物品: ${subj.heldItemsAndInfo}`] : []),
        ...(pastEvents.length > 0
          ? [`- 既往事迹:\n${pastEvents.map((e) => `  * ${e.text}`).join('\n')}`]
          : []),
      ].join('\n');
    }

    const revisionNotes =
      input.history && input.history.length > 0
        ? [
            '此前候选版本与玩家调整意见：',
            ...input.history.map(
              (h) =>
                `- 第 ${h.version} 版（${(h.output as CharacterProposalPublic).name}）${h.preference ? `｜玩家意见：${h.preference}` : ''}`,
            ),
            ...(input.latestPreference ? [`本次最新修改要求：${input.latestPreference}`] : []),
          ].join('\n')
        : input.latestPreference
          ? `玩家修改要求：${input.latestPreference}`
          : '';

    const prompt = [
      `角色灵感资料库只读路径：${capsDir}`,
      `当前故事情境：${input.worldContext}`,
      `人物定位与出场缘由：${input.roleInStory}`,
      ...(input.constraints?.trim() ? [`事实约束：${input.constraints.trim()}`] : []),
      ...(subjectSection ? [subjectSection] : []),
      `当前故事已登记其他主体目录（供 affiliations 按需引用已有 ID）：${JSON.stringify(
        existingSubjects.map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
      )}`,
      `玩家人物偏好摘要：\n${observerDocs.summaryMd.trim()}`,
      `待验证人物偏好假设：\n${observerDocs.hypothesesMd.trim()}`,
      ...(revisionNotes ? [revisionNotes] : []),
      '请先在灵感资料库检索参考素材，再在当前工作目录写入完整的 `PROPOSAL.md`。',
    ].join('\n\n');

    await this.runOneShotSubagent({
      parentSessionId: input.parentSessionId,
      namePrefix: 'character',
      label: `角色设计：${input.roleInStory.slice(0, 18)}`,
      cwd,
      prompt,
      signal: input.signal,
    });

    return this.parseProposal(input.gameId, input.reviewId);
  }
}
