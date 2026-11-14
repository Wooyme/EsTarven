/**
 * Tarven — Prompt-Driven LLM Execution Driver
 *
 * Executes all Observer reasoning, active tool consultations, independent Co-Creation Agent turns,
 * and Story Agent narrative generation through DeepSeek API (deepseek-chat) and Gemini (@google/genai)
 * with zero regex or hardcoded keyword tables.
 */

import { GoogleGenAI, Type } from '@google/genai';
import type {
  ConsultSceneInput,
  ConsultSceneOutput,
  ConsultWorldInput,
  ConsultWorldOutput,
  CrossDomainHint,
  DesignCharacterInput,
  DesignCharacterOutput,
  FeedbackPayload,
  InferencePayload,
  ObservationTarget,
  ObserverDomain,
} from './types.ts';
import {
  buildActOneOpeningPrompt,
  buildCoCreationTurnPrompt,
  buildConsultScenePrompt,
  buildConsultWorldPrompt,
  buildDesignCharacterPrompt,
  buildFeedbackAnalysisPrompt,
  buildStoryTurnPrompt,
} from './prompts.ts';

export interface FeedbackAnalysisResult {
  actualKeywords: string[];
  judgment: InferencePayload['judgment'];
  conclusionSummary: string;
  applicableConditions: string[];
  counterExamples: string[];
  uncertainty: InferencePayload['uncertainty'];
  hypothesisFeature: string;
  alternativeExplanations: string[];
  questionsToTest: string[];
  crossDomainHints: CrossDomainHint[];
}

export interface CoCreationTurnResult {
  reply: string;
  suggestedReplies: string[];
  title: string;
  worldSummary: string;
  protagonistSummary: string;
  openingSummary: string;
  toneNotes: string;
  readyToStart: boolean;
}

export interface LlmDriver {
  analyzeFeedback(params: {
    domain: ObserverDomain;
    agentPrompt: string;
    currentMemory: string;
    currentHypotheses: string;
    currentSummary: string;
    target: ObservationTarget;
    feedback: FeedbackPayload;
    feedbackEventId: string;
    exposureExcerpt?: string;
    plannedKeywords?: string[];
  }): Promise<FeedbackAnalysisResult>;

  designCharacter(params: {
    agentPrompt: string;
    summaryMd: string;
    hypothesesMd: string;
    input: DesignCharacterInput;
  }): Promise<Omit<DesignCharacterOutput, 'toolCallId' | 'exposureId'>>;

  consultWorld(params: {
    agentPrompt: string;
    worldSummary: string;
    characterSummary: string;
    plotSummary: string;
    input: ConsultWorldInput;
  }): Promise<Omit<ConsultWorldOutput, 'toolCallId'>>;

  consultScene(params: {
    agentPrompt: string;
    sceneSummary: string;
    input: ConsultSceneInput;
  }): Promise<Omit<ConsultSceneOutput, 'toolCallId'>>;

  runCoCreationTurn(params: {
    worldSummaryPref: string;
    characterSummaryPref: string;
    plotSummaryPref: string;
    writingSummaryPref: string;
    currentDraft: {
      title?: string;
      worldSummary?: string;
      protagonistSummary?: string;
      openingSummary?: string;
      toneNotes?: string;
    };
    conversationHistory: Array<{ role: string; text: string }>;
    playerMessage?: string;
  }): Promise<CoCreationTurnResult>;

  generateActOneOpening(params: {
    systemPromptPrefix: string;
    title: string;
    worldMd: string;
    directionMd: string;
    protagonistSummary: string;
    openingSummary: string;
    trailingPreferenceContext: string;
  }): Promise<string>;

  generateNarrativeTurn(params: {
    systemPromptPrefix: string;
    worldMd: string;
    directionMd: string;
    storyMd: string;
    attentionMd: string;
    trailingPreferenceContext: string;
    playerInput: string;
    toolOutputs: string[];
  }): Promise<string>;
}

function getDeepSeekApiKey(): string | null {
  if (process.env.TARVEN_FORCE_LOCAL_LLM === '1') return null;
  const key = (process.env.DEEPSEEK_API_KEY || '').trim();
  return key.length > 10 ? key : null;
}

function hasLiveGeminiKey(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(
    key &&
      key.trim().length > 10 &&
      key !== 'MY_GEMINI_API_KEY' &&
      process.env.TARVEN_FORCE_LOCAL_LLM !== '1',
  );
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function callDeepSeekCompletion(params: {
  prompt: string;
  jsonMode?: boolean;
  timeoutMs?: number;
}): Promise<string | null> {
  const apiKey = getDeepSeekApiKey();
  if (!apiKey) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 20000);
  try {
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'user',
            content: params.prompt,
          },
        ],
        ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        temperature: 0.7,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim().length > 0 ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class PromptDrivenLlmDriver implements LlmDriver {
  private aiClient: GoogleGenAI | null = null;

  private getAi(): GoogleGenAI | null {
    if (!hasLiveGeminiKey()) return null;
    if (!this.aiClient) {
      this.aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    }
    return this.aiClient;
  }

  async analyzeFeedback(params: {
    domain: ObserverDomain;
    agentPrompt: string;
    currentMemory: string;
    currentHypotheses: string;
    currentSummary: string;
    target: ObservationTarget;
    feedback: FeedbackPayload;
    feedbackEventId: string;
    exposureExcerpt?: string;
    plannedKeywords?: string[];
  }): Promise<FeedbackAnalysisResult> {
    const prompt = buildFeedbackAnalysisPrompt(params);

    const dsRaw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs: 12000 });
    const dsParsed = dsRaw ? extractJsonObject(dsRaw) : null;
    if (dsParsed) {
      const judgment: InferencePayload['judgment'] =
        params.domain === 'character' &&
        params.feedback.polarity === 'dislike' &&
        params.feedback.continueSeeingRating === 'high'
          ? 'want_more'
          : (dsParsed.judgment as InferencePayload['judgment']) || params.feedback.polarity;
      return {
        actualKeywords:
          Array.isArray(dsParsed.actualKeywords) && dsParsed.actualKeywords.length > 0
            ? dsParsed.actualKeywords.map(String)
            : [params.target.id],
        judgment,
        conclusionSummary: String(dsParsed.conclusionSummary || params.feedback.freeText || params.target.id),
        applicableConditions: Array.isArray(dsParsed.applicableConditions)
          ? dsParsed.applicableConditions.map(String)
          : ['当前叙事阶段'],
        counterExamples: Array.isArray(dsParsed.counterExamples)
          ? dsParsed.counterExamples.map(String)
          : ['缺乏上下文铺垫的生硬呈现'],
        uncertainty:
          dsParsed.uncertainty === 'low' || dsParsed.uncertainty === 'high'
            ? dsParsed.uncertainty
            : 'medium',
        hypothesisFeature: String(dsParsed.hypothesisFeature || params.target.id),
        alternativeExplanations: Array.isArray(dsParsed.alternativeExplanations)
          ? dsParsed.alternativeExplanations.map(String)
          : ['受当前单局特定情境影响'],
        questionsToTest: Array.isArray(dsParsed.questionsToTest)
          ? dsParsed.questionsToTest.map(String)
          : ['在后续不同情境中是否保持一致偏好？'],
        crossDomainHints: [],
      };
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                actualKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                judgment: { type: Type.STRING },
                conclusionSummary: { type: Type.STRING },
                applicableConditions: { type: Type.ARRAY, items: { type: Type.STRING } },
                counterExamples: { type: Type.ARRAY, items: { type: Type.STRING } },
                uncertainty: { type: Type.STRING },
                hypothesisFeature: { type: Type.STRING },
                alternativeExplanations: { type: Type.ARRAY, items: { type: Type.STRING } },
                questionsToTest: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'actualKeywords',
                'judgment',
                'conclusionSummary',
                'applicableConditions',
                'counterExamples',
                'uncertainty',
                'hypothesisFeature',
              ],
            },
          },
        });
        if (response.text) {
          const parsed = JSON.parse(response.text);
          const judgment: InferencePayload['judgment'] =
            params.domain === 'character' &&
            params.feedback.polarity === 'dislike' &&
            params.feedback.continueSeeingRating === 'high'
              ? 'want_more'
              : (parsed.judgment as InferencePayload['judgment']) || params.feedback.polarity;
          return {
            actualKeywords:
              Array.isArray(parsed.actualKeywords) && parsed.actualKeywords.length > 0
                ? parsed.actualKeywords
                : [params.target.id],
            judgment,
            conclusionSummary: String(parsed.conclusionSummary || ''),
            applicableConditions: Array.isArray(parsed.applicableConditions)
              ? parsed.applicableConditions
              : ['当前叙事阶段'],
            counterExamples: Array.isArray(parsed.counterExamples)
              ? parsed.counterExamples
              : ['缺乏上下文铺垫的生硬呈现'],
            uncertainty:
              parsed.uncertainty === 'low' || parsed.uncertainty === 'high'
                ? parsed.uncertainty
                : 'medium',
            hypothesisFeature: String(parsed.hypothesisFeature || params.target.id),
            alternativeExplanations: Array.isArray(parsed.alternativeExplanations)
              ? parsed.alternativeExplanations
              : ['受当前单局特定情境影响'],
            questionsToTest: Array.isArray(parsed.questionsToTest)
              ? parsed.questionsToTest
              : ['在后续不同情境中是否保持一致偏好？'],
            crossDomainHints: [],
          };
        }
      } catch {
        // Fall through to structured prompt synthesis
      }
    }

    const fb = params.feedback;
    const excerpt = (params.exposureExcerpt || '').trim();
    const planned = params.plannedKeywords || [];
    const freeNote = fb.freeText.trim();

    const actualKeywords =
      freeNote.length > 0
        ? [freeNote]
        : excerpt.length > 0
          ? [excerpt.slice(0, 24)]
          : planned.length > 0
            ? planned
            : [params.target.id];

    let judgment: InferencePayload['judgment'] = fb.polarity;
    let conclusionSummary = '';
    const applicableConditions: string[] = [];
    const counterExamples: string[] = [];
    let uncertainty: InferencePayload['uncertainty'] = freeNote.length > 0 ? 'low' : 'medium';

    if (
      params.domain === 'character' &&
      fb.polarity === 'dislike' &&
      fb.continueSeeingRating === 'high'
    ) {
      judgment = 'want_more';
      conclusionSummary = `玩家对人物「${params.target.id}」的立场或作风持排斥态度，但明确选择希望该人物继续高频登场（呈现特征：${actualKeywords.join('、')}）${freeNote ? `，补充说明：「${freeNote}」` : ''}。应保留该人物的冲突张力与对手戏分量，避免删减戏份或生硬洗白。`;
      applicableConditions.push('作为对手戏或核心冲突张力来源登场时');
      counterExamples.push('生硬转变为顺从型角色', '直接从主线移除');
      uncertainty = 'low';
    } else if (fb.polarity === 'uninterested') {
      judgment = 'uninterested';
      conclusionSummary = `玩家对「${params.target.id}」所呈现的${params.domain}特征（${actualKeywords.join('、')}）感到平淡无感${freeNote ? `：「${freeNote}」` : ''}，建议减少同类平铺直叙的比重。`;
      applicableConditions.push('常规过渡情境');
      counterExamples.push('高冲突戏剧转折节点');
    } else if (fb.polarity === 'dislike') {
      judgment = 'dislike';
      conclusionSummary = `玩家不喜欢「${params.target.id}」中的${params.domain}呈现方式（${actualKeywords.join('、')}）${freeNote ? `：「${freeNote}」` : ''}。`;
      applicableConditions.push(freeNote ? `涉及「${freeNote}」的情境` : '同类叙事桥段');
      counterExamples.push('具备充分前置动机铺垫的特殊情境');
    } else {
      judgment = fb.polarity === 'continuity_sensitive' ? 'continuity_sensitive' : 'like';
      conclusionSummary = `玩家喜爱并认可「${params.target.id}」展现的${params.domain}特质（${actualKeywords.join('、')}）${freeNote ? `：「${freeNote}」` : ''}。`;
      applicableConditions.push(freeNote ? `涉及「${freeNote}」的情境` : '主线核心互动阶段');
      counterExamples.push('脱离上下文的机械重复');
      uncertainty = 'low';
    }

    return {
      actualKeywords,
      judgment,
      conclusionSummary,
      applicableConditions,
      counterExamples,
      uncertainty,
      hypothesisFeature: `${actualKeywords.join(' / ')} (${judgment})`,
      alternativeExplanations: ['可能与当前故事阶段的特定氛围有关'],
      questionsToTest: ['在后续不同情境下该倾向是否持续稳定？'],
      crossDomainHints: [],
    };
  }

  async designCharacter(params: {
    agentPrompt: string;
    summaryMd: string;
    hypothesesMd: string;
    input: DesignCharacterInput;
  }): Promise<Omit<DesignCharacterOutput, 'toolCallId' | 'exposureId'>> {
    const prompt = buildDesignCharacterPrompt(params);

    const dsRaw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs: 12000 });
    const dsParsed = dsRaw ? extractJsonObject(dsRaw) : null;
    if (dsParsed) {
      return {
        template: {
          suggestedName: String(dsParsed.suggestedName || params.input.roleInStory),
          identity: String(dsParsed.identity || params.input.roleInStory),
          appearance: String(dsParsed.appearance || ''),
          personality: String(dsParsed.personality || ''),
          relationshipDynamic: String(dsParsed.relationshipDynamic || ''),
          narrativeHook: String(dsParsed.narrativeHook || ''),
        },
        candidateKeywords:
          Array.isArray(dsParsed.candidateKeywords) && dsParsed.candidateKeywords.length > 0
            ? dsParsed.candidateKeywords.map(String)
            : [params.input.roleInStory],
        explorationKeywords:
          Array.isArray(dsParsed.explorationKeywords) && dsParsed.explorationKeywords.length > 0
            ? dsParsed.explorationKeywords.map(String)
            : ['未知侧面探索'],
        rationale: String(dsParsed.rationale || '基于人物偏好摘要与角色定位生成。'),
        hypothesisRefs: [],
        freeformNotes: String(
          dsParsed.freeformNotes || '可根据当前剧情上下文自然调整人物细节。',
        ),
      };
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                suggestedName: { type: Type.STRING },
                identity: { type: Type.STRING },
                appearance: { type: Type.STRING },
                personality: { type: Type.STRING },
                relationshipDynamic: { type: Type.STRING },
                narrativeHook: { type: Type.STRING },
                candidateKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                explorationKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                rationale: { type: Type.STRING },
                freeformNotes: { type: Type.STRING },
              },
              required: [
                'suggestedName',
                'identity',
                'appearance',
                'personality',
                'relationshipDynamic',
                'narrativeHook',
                'candidateKeywords',
                'explorationKeywords',
                'rationale',
              ],
            },
          },
        });
        if (response.text) {
          const parsed = JSON.parse(response.text);
          return {
            template: {
              suggestedName: String(parsed.suggestedName || params.input.roleInStory),
              identity: String(parsed.identity || params.input.roleInStory),
              appearance: String(parsed.appearance || ''),
              personality: String(parsed.personality || ''),
              relationshipDynamic: String(parsed.relationshipDynamic || ''),
              narrativeHook: String(parsed.narrativeHook || ''),
            },
            candidateKeywords: Array.isArray(parsed.candidateKeywords)
              ? parsed.candidateKeywords
              : [params.input.roleInStory],
            explorationKeywords: Array.isArray(parsed.explorationKeywords)
              ? parsed.explorationKeywords
              : ['未知侧面探索'],
            rationale: String(parsed.rationale || ''),
            hypothesisRefs: [],
            freeformNotes: String(
              parsed.freeformNotes || '可根据当前剧情上下文自然调整人物细节。',
            ),
          };
        }
      } catch {
        // Fall through
      }
    }

    const candidateKeywords = params.input.constraints
      ? [params.input.constraints.trim()]
      : [params.input.roleInStory];
    const explorationKeywords = [`${params.input.roleInStory}的延伸侧面`];

    return {
      template: {
        suggestedName: params.input.roleInStory,
        identity: `${params.input.roleInStory}（背景：${params.input.worldContext}）`,
        appearance: `与「${params.input.roleInStory}」身份相符的鲜明外貌细节与随身器物`,
        personality: `围绕「${candidateKeywords.join('、')}」展开的多层次性格，兼具「${explorationKeywords.join('、')}」`,
        relationshipDynamic: `在「${params.input.worldContext}」情境下与主角形成有张力的互动关系`,
        narrativeHook: params.input.constraints
          ? `围绕「${params.input.constraints}」埋设的叙事线索`
          : `推动当前剧情发展的关键人物动机`,
      },
      candidateKeywords,
      explorationKeywords,
      rationale: `基于玩家当前人物偏好摘要（${params.summaryMd || '初始探索阶段'}）与角色定位「${params.input.roleInStory}」生成。`,
      hypothesisRefs: [],
      freeformNotes: 'Story Agent 可根据正文实际情境自由取舍候选特征与探索特征。',
    };
  }

  async consultWorld(params: {
    agentPrompt: string;
    worldSummary: string;
    characterSummary: string;
    plotSummary: string;
    input: ConsultWorldInput;
  }): Promise<Omit<ConsultWorldOutput, 'toolCallId'>> {
    const prompt = buildConsultWorldPrompt(params);

    const dsRaw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs: 12000 });
    const dsParsed = dsRaw ? extractJsonObject(dsRaw) : null;
    if (dsParsed && Array.isArray(dsParsed.proposals) && dsParsed.proposals.length > 0) {
      return {
        proposals: dsParsed.proposals.map((p: Record<string, unknown>, idx: number) => ({
          id: String(p.id || `proposal-${idx + 1}`),
          title: String(p.title || `方向 ${idx + 1}`),
          genre: String(p.genre || params.input.context),
          coreConflict: String(p.coreConflict || ''),
          openingHook: String(p.openingHook || ''),
          matchedKeywords: Array.isArray(p.matchedKeywords)
            ? p.matchedKeywords.map(String)
            : [params.input.context],
          explorationElement: String(p.explorationElement || ''),
        })),
        rationale: String(dsParsed.rationale || ''),
        hypothesisRefs: [],
        freeformNotes: String(dsParsed.freeformNotes || ''),
      };
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                proposals: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      title: { type: Type.STRING },
                      genre: { type: Type.STRING },
                      coreConflict: { type: Type.STRING },
                      openingHook: { type: Type.STRING },
                      matchedKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                      explorationElement: { type: Type.STRING },
                    },
                    required: [
                      'id',
                      'title',
                      'genre',
                      'coreConflict',
                      'openingHook',
                      'matchedKeywords',
                      'explorationElement',
                    ],
                  },
                },
                rationale: { type: Type.STRING },
                freeformNotes: { type: Type.STRING },
              },
              required: ['proposals', 'rationale'],
            },
          },
        });
        if (response.text) {
          const parsed = JSON.parse(response.text);
          if (Array.isArray(parsed.proposals) && parsed.proposals.length > 0) {
            return {
              proposals: parsed.proposals,
              rationale: String(parsed.rationale || ''),
              hypothesisRefs: [],
              freeformNotes: String(parsed.freeformNotes || ''),
            };
          }
        }
      } catch {
        // Fall through
      }
    }

    const baseTopic = params.input.themeOverride?.trim() || params.input.context.trim() || '新篇章';
    const proposals: ConsultWorldOutput['proposals'] = [
      {
        id: 'proposal-1',
        title: `${baseTopic} · 方向一（深层矛盾与人物交锋）`,
        genre: baseTopic,
        coreConflict: `围绕「${params.input.context}」展开的深层利益与信念冲突，各方人物皆有独立诉求。`,
        openingHook: `在「${baseTopic}」的关键节点，一件打破平衡的突发事件将你卷入漩涡中心。`,
        matchedKeywords: [baseTopic],
        explorationElement: '引入多线并行的解谜与抉择空间',
      },
      {
        id: 'proposal-2',
        title: `${baseTopic} · 方向二（渐进探索与沉浸日常）`,
        genre: baseTopic,
        coreConflict: `从具体而微的生活切面逐步揭开「${params.input.context}」背后的宏大隐秘。`,
        openingHook: `从一处看似寻常却暗藏细节的场所启程，与第一位关键同行者相遇。`,
        matchedKeywords: [baseTopic],
        explorationElement: '强化环境氛围与细腻人际关系演化',
      },
      {
        id: 'proposal-3',
        title: `${baseTopic} · 方向三（高自由度分支与未知奇遇）`,
        genre: baseTopic,
        coreConflict: `围绕「${params.input.context}」提供多条开放探索路径，由玩家的抉择定义核心矛盾。`,
        openingHook: `一份突如其来的委托与两难抉择摆在面前，不同选择将开启截然不同的旅途。`,
        matchedKeywords: [baseTopic],
        explorationElement: '尝试更具反差感的人物关系与叙事切入角度',
      },
    ];

    return {
      proposals,
      rationale: `基于跨局偏好摘要与本局主题「${baseTopic}」动态生成的共创方向提案。`,
      hypothesisRefs: [],
      freeformNotes: '玩家可直接选用任一方案，或自由输入自定义开局方向。',
    };
  }

  async consultScene(params: {
    agentPrompt: string;
    sceneSummary: string;
    input: ConsultSceneInput;
  }): Promise<Omit<ConsultSceneOutput, 'toolCallId'>> {
    const prompt = buildConsultScenePrompt(params);

    const dsRaw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs: 12000 });
    const dsParsed = dsRaw ? extractJsonObject(dsRaw) : null;
    if (dsParsed) {
      return {
        sceneTemplate: {
          suggestedLocation: String(dsParsed.suggestedLocation || params.input.scenePurpose),
          atmosphere: String(dsParsed.atmosphere || ''),
          sensoryDetails: Array.isArray(dsParsed.sensoryDetails)
            ? dsParsed.sensoryDetails.map(String)
            : [],
          stagingDynamic: String(dsParsed.stagingDynamic || ''),
        },
        candidateKeywords: Array.isArray(dsParsed.candidateKeywords)
          ? dsParsed.candidateKeywords.map(String)
          : [params.input.scenePurpose],
        rationale: String(dsParsed.rationale || ''),
        hypothesisRefs: [],
        freeformNotes: 'Story Agent 可根据上下文自然融入场景细节。',
      };
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                suggestedLocation: { type: Type.STRING },
                atmosphere: { type: Type.STRING },
                sensoryDetails: { type: Type.ARRAY, items: { type: Type.STRING } },
                stagingDynamic: { type: Type.STRING },
                candidateKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                rationale: { type: Type.STRING },
              },
              required: [
                'suggestedLocation',
                'atmosphere',
                'sensoryDetails',
                'stagingDynamic',
                'candidateKeywords',
                'rationale',
              ],
            },
          },
        });
        if (response.text) {
          const parsed = JSON.parse(response.text);
          return {
            sceneTemplate: {
              suggestedLocation: String(parsed.suggestedLocation || params.input.scenePurpose),
              atmosphere: String(parsed.atmosphere || ''),
              sensoryDetails: Array.isArray(parsed.sensoryDetails) ? parsed.sensoryDetails : [],
              stagingDynamic: String(parsed.stagingDynamic || ''),
            },
            candidateKeywords: Array.isArray(parsed.candidateKeywords)
              ? parsed.candidateKeywords
              : [params.input.scenePurpose],
            rationale: String(parsed.rationale || ''),
            hypothesisRefs: [],
            freeformNotes: 'Story Agent 可根据上下文自然融入场景细节。',
          };
        }
      } catch {
        // Fall through
      }
    }

    return {
      sceneTemplate: {
        suggestedLocation: params.input.scenePurpose,
        atmosphere: `契合「${params.input.scenePurpose}」的空间光影与环境层次`,
        sensoryDetails: [`与「${params.input.scenePurpose}」呼应的听觉、视觉与触觉细节`],
        stagingDynamic: `围绕 ${params.input.participatingCharacters?.join('、') || '在场人物'} 的空间站位与动作交互展开`,
      },
      candidateKeywords: [params.input.scenePurpose],
      rationale: `基于当前场景目标「${params.input.scenePurpose}」与场景偏好摘要生成。`,
      hypothesisRefs: [],
      freeformNotes: '可根据当前叙事节奏灵活调整描写密度。',
    };
  }

  async runCoCreationTurn(params: {
    worldSummaryPref: string;
    characterSummaryPref: string;
    plotSummaryPref: string;
    writingSummaryPref: string;
    currentDraft: {
      title?: string;
      worldSummary?: string;
      protagonistSummary?: string;
      openingSummary?: string;
      toneNotes?: string;
    };
    conversationHistory: Array<{ role: string; text: string }>;
    playerMessage?: string;
  }): Promise<CoCreationTurnResult> {
    const prompt = buildCoCreationTurnPrompt(params);

    const dsRaw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs: 18000 });
    const dsParsed = dsRaw ? extractJsonObject(dsRaw) : null;
    if (dsParsed && typeof dsParsed.reply === 'string' && dsParsed.reply.trim().length > 0) {
      const worldSummary = String(
        dsParsed.worldSummary || params.currentDraft.worldSummary || '',
      ).trim();
      const protagonistSummary = String(
        dsParsed.protagonistSummary || params.currentDraft.protagonistSummary || '',
      ).trim();
      const openingSummary = String(
        dsParsed.openingSummary || params.currentDraft.openingSummary || '',
      ).trim();
      const toneNotes = String(dsParsed.toneNotes || params.currentDraft.toneNotes || '').trim();
      const title = String(dsParsed.title || params.currentDraft.title || '待定新篇').trim();
      const readyToStart =
        Boolean(dsParsed.readyToStart) ||
        Boolean(worldSummary && protagonistSummary && openingSummary);

      return {
        reply: dsParsed.reply.trim(),
        suggestedReplies: [],
        title,
        worldSummary,
        protagonistSummary,
        openingSummary,
        toneNotes,
        readyToStart,
      };
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
          },
        });
        if (response.text) {
          const parsed = extractJsonObject(response.text);
          if (parsed && typeof parsed.reply === 'string') {
            const worldSummary = String(
              parsed.worldSummary || params.currentDraft.worldSummary || '',
            ).trim();
            const protagonistSummary = String(
              parsed.protagonistSummary || params.currentDraft.protagonistSummary || '',
            ).trim();
            const openingSummary = String(
              parsed.openingSummary || params.currentDraft.openingSummary || '',
            ).trim();
            const toneNotes = String(
              parsed.toneNotes || params.currentDraft.toneNotes || '',
            ).trim();
            const title = String(parsed.title || params.currentDraft.title || '待定新篇').trim();
            return {
              reply: parsed.reply.trim(),
              suggestedReplies: [],
              title,
              worldSummary,
              protagonistSummary,
              openingSummary,
              toneNotes,
              readyToStart:
                Boolean(parsed.readyToStart) ||
                Boolean(worldSummary && protagonistSummary && openingSummary),
            };
          }
        }
      } catch {
        // Fall through
      }
    }

    // Structured progression through the 3 dimensions: World -> Protagonist Role -> Opening Form
    const msg = (params.playerMessage || '').trim();
    let worldSummary = (params.currentDraft.worldSummary || '').trim();
    let protagonistSummary = (params.currentDraft.protagonistSummary || '').trim();
    let openingSummary = (params.currentDraft.openingSummary || '').trim();
    const toneNotes = (params.currentDraft.toneNotes || '').trim();
    let title = (params.currentDraft.title || '').trim();

    if (!msg && params.conversationHistory.length === 0) {
      return {
        reply:
          '你好！在正式开启新篇之前，我想先听听你的想法：你这次想要什么样的世界、想扮演什么样的角色，以及想以什么形式开场？',
        suggestedReplies: [],
        title: title || '待定新篇',
        worldSummary,
        protagonistSummary,
        openingSummary,
        toneNotes,
        readyToStart: false,
      };
    }

    if (!worldSummary) {
      worldSummary = msg;
      if (!title || title === '待定新篇') {
        title = msg.slice(0, 14);
      }
      return {
        reply: `明白，世界设定已记下。在这个世界里，你想扮演什么样的角色？`,
        suggestedReplies: [],
        title,
        worldSummary,
        protagonistSummary,
        openingSummary,
        toneNotes,
        readyToStart: false,
      };
    }

    if (!protagonistSummary) {
      protagonistSummary = msg;
      return {
        reply: `好的，角色设定已记下。最后，你想以什么形式开场？`,
        suggestedReplies: [],
        title: title || worldSummary.slice(0, 14),
        worldSummary,
        protagonistSummary,
        openingSummary,
        toneNotes,
        readyToStart: false,
      };
    }

    if (!openingSummary) {
      openingSummary = msg;
    } else {
      openingSummary = `${openingSummary}；${msg}`;
    }

    return {
      reply: `世界、角色与开场形式都已记录妥当。你可以继续补充调整，或者随时开启第一幕，交由故事叙述者在独立会话中正式开篇。`,
      suggestedReplies: [],
      title: title || worldSummary.slice(0, 14),
      worldSummary,
      protagonistSummary,
      openingSummary,
      toneNotes,
      readyToStart: true,
    };
  }

  async generateActOneOpening(params: {
    systemPromptPrefix: string;
    title: string;
    worldMd: string;
    directionMd: string;
    protagonistSummary: string;
    openingSummary: string;
    trailingPreferenceContext: string;
  }): Promise<string> {
    const prompt = buildActOneOpeningPrompt(params);

    const dsText = await callDeepSeekCompletion({ prompt, jsonMode: false, timeoutMs: 22000 });
    if (dsText) {
      return dsText.startsWith('### 第一幕') ? dsText : `### 第一幕：${params.title}\n\n${dsText}`;
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
        });
        if (response.text && response.text.trim().length > 0) {
          const text = response.text.trim();
          return text.startsWith('### 第一幕') ? text : `### 第一幕：${params.title}\n\n${text}`;
        }
      } catch {
        // Fall through
      }
    }

    return [
      `### 第一幕：${params.title}`,
      '',
      params.worldMd.trim(),
      params.protagonistSummary ? `\n你的身份与处境：${params.protagonistSummary}` : '',
      params.openingSummary ? `\n开场情境：${params.openingSummary}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  async generateNarrativeTurn(params: {
    systemPromptPrefix: string;
    worldMd: string;
    directionMd: string;
    storyMd: string;
    attentionMd: string;
    trailingPreferenceContext: string;
    playerInput: string;
    toolOutputs: string[];
  }): Promise<string> {
    const prompt = buildStoryTurnPrompt(params);

    const dsText = await callDeepSeekCompletion({ prompt, jsonMode: false, timeoutMs: 22000 });
    if (dsText) {
      return dsText;
    }

    const ai = this.getAi();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: prompt,
        });
        if (response.text && response.text.trim().length > 0) {
          return response.text.trim();
        }
      } catch {
        // Fall through
      }
    }

    return [
      `围绕你的行动「${params.playerInput}」，故事继续向前铺展。`,
      ...(params.toolOutputs.length > 0 ? params.toolOutputs : []),
      '周围的局势随之发生微妙变化，新的线索与人物反应逐渐浮现，等待你的下一步抉择。',
    ].join('\n\n');
  }
}
