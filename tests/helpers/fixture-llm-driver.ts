/** Deterministic fixtures explicitly injected by tests and the offline evaluation only. */
import type { LlmDriver } from '../../src/tarven/llm-driver.ts';

export class FixtureLlmDriver implements LlmDriver {
  async analyzeFeedback(params: Parameters<LlmDriver['analyzeFeedback']>[0]): ReturnType<LlmDriver['analyzeFeedback']> {
    const note = params.feedback.freeText || params.target.id;
    return {
      actualKeywords: [note],
      judgment: params.domain === 'character' && params.feedback.polarity === 'dislike' &&
        params.feedback.continueSeeingRating === 'high' ? 'want_more' as const : params.feedback.polarity,
      conclusionSummary: note,
      applicableConditions: ['测试情境'],
      counterExamples: [],
      uncertainty: 'low' as const,
      hypothesisFeature: note,
      characterHypotheses: [{ category: 'personality' as const, feature: note, keywords: [note], explanation: note, applicableConditions: [], counterExamples: [] }],
      alternativeExplanations: [],
      questionsToTest: [],
      crossDomainHints: [],
    };
  }

  async designCharacter(params: Parameters<LlmDriver['designCharacter']>[0]) {
    return {
      template: {
        suggestedName: params.input.roleInStory,
        gender: '未设定',
        identity: params.input.roleInStory,
        appearance: '测试人物外貌',
        personality: '测试人物性格',
        relationshipDynamic: '测试人物关系',
        narrativeHook: '测试人物线索',
      },
      candidateKeywords: [params.input.roleInStory],
      explorationKeywords: ['测试探索特征'],
      rationale: '人物设计测试结果',
      hypothesisRefs: [],
      freeformNotes: '',
    };
  }

  async consultWorld(params: Parameters<LlmDriver['consultWorld']>[0]) {
    const topic = params.input.themeOverride || params.input.context;
    return {
      proposals: [1].map((i) => ({
        id: `proposal-${i}`, title: `${topic} ${i}`, genre: topic,
        coreConflict: `测试冲突 ${i}`, openingHook: `测试开场 ${i}`,
        matchedKeywords: [topic], explorationElement: `测试探索 ${i}`,
      })),
      rationale: '世界构思测试结果', hypothesisRefs: [], freeformNotes: '',
    };
  }

  async consultScene(params: Parameters<LlmDriver['consultScene']>[0]) {
    return {
      sceneTemplate: {
        suggestedLocation: params.input.scenePurpose, atmosphere: '测试氛围',
        sensoryDetails: ['测试感官细节'], stagingDynamic: '测试人物动线',
      },
      candidateKeywords: [params.input.scenePurpose],
      rationale: '场景构思测试结果', hypothesisRefs: [], freeformNotes: '',
    };
  }

  async runCoCreationTurn(params: Parameters<LlmDriver['runCoCreationTurn']>[0]) {
    const draft = {
      title: '', worldSummary: '', playerName: '', protagonistSummary: '', openingSummary: '', toneNotes: '',
      ...params.currentDraft,
    };
    if (params.playerMessage) {
      const field = !draft.worldSummary ? 'worldSummary' :
        !draft.protagonistSummary ? 'protagonistSummary' : !draft.openingSummary ? 'openingSummary' : 'playerName';
      draft[field] = params.playerMessage;
    }
    return {
      ...draft, reply: '已记录测试设定，请继续。', suggestedReplies: [],
      readyToStart: Boolean(draft.playerName && draft.worldSummary && draft.protagonistSummary && draft.openingSummary),
    };
  }

  async generateActOneOpening(params: Parameters<LlmDriver['generateActOneOpening']>[0]) {
    return `### 第一幕：${params.title}\n\n${params.worldMd}\n\n${params.protagonistSummary}\n\n${params.openingSummary}`;
  }

  async generateNarrativeTurn(params: Parameters<LlmDriver['generateNarrativeTurn']>[0]) {
    return `测试故事回合：${params.playerInput}\n\n${params.toolOutputs.join('\n')}`;
  }
}
