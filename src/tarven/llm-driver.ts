/**
 * Tarven — Prompt-Driven LLM Execution Driver
 *
 * Direct DeepSeek execution for feedback and standalone runtime paths, plus shared
 * result validation. The native plugin injects DSH runners for active consultations.
 * No regex or hardcoded keyword tables.
 */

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
  characterHypotheses?: Array<{
    category: 'appearance' | 'personality';
    feature: string;
    keywords: string[];
    explanation: string;
    applicableConditions: string[];
    counterExamples: string[];
  }>;
  alternativeExplanations: string[];
  questionsToTest: string[];
  crossDomainHints: CrossDomainHint[];
}

export interface CoCreationTurnResult {
  playerName: string;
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
      playerName?: string;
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

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DeepSeek 返回了无效的 JSON 对象');
  }
  return value as Record<string, unknown>;
}

function readString(data: Record<string, unknown>, field: string, allowEmpty = false): string {
  const value = data[field];
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error(`DeepSeek 返回了无效的字段：${field}`);
  }
  return value.trim();
}

function readStrings(data: Record<string, unknown>, field: string): string[] {
  const value = data[field];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`DeepSeek 返回了无效的字符串数组：${field}`);
  }
  return value.map((item: string) => item.trim());
}

function readEnum<T extends string>(data: Record<string, unknown>, field: string, values: readonly T[]): T {
  const value = readString(data, field);
  if (!values.includes(value as T)) {
    throw new Error(`DeepSeek 返回了无效的字段：${field}`);
  }
  return value as T;
}

async function callDeepSeekCompletion(params: {
  prompt: string;
  jsonMode?: boolean;
  timeoutMs?: number;
}): Promise<string> {
  const apiKey = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) throw new Error('请先配置 DEEPSEEK_API_KEY');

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
        messages: [{ role: 'user', content: params.prompt }],
        ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        temperature: 0.7,
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`DeepSeek 请求失败（HTTP ${res.status}）`);
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('DeepSeek 返回了空内容');
    }
    return content.trim();
  } finally {
    clearTimeout(timer);
  }
}

export type CompletionRunner = (params: { prompt: string; jsonMode?: boolean; timeoutMs?: number }, role: string) => Promise<string>;

export class PromptDrivenLlmDriver implements LlmDriver {
  constructor(private readonly complete: CompletionRunner = callDeepSeekCompletion) {}
  private async json(prompt: string, timeoutMs: number, role: string) {
    return readObject(JSON.parse(await this.complete({ prompt, jsonMode: true, timeoutMs }, role)));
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
    const data = await this.json(prompt, 12000, `${params.domain}Observer`);
    return {
      actualKeywords: readStrings(data, 'actualKeywords'),
      judgment: readEnum(data, 'judgment', [
        'like', 'dislike', 'uninterested', 'want_more', 'continuity_sensitive', 'undetermined',
      ]),
      conclusionSummary: readString(data, 'conclusionSummary'),
      applicableConditions: readStrings(data, 'applicableConditions'),
      counterExamples: readStrings(data, 'counterExamples'),
      uncertainty: readEnum(data, 'uncertainty', ['low', 'medium', 'high', 'insufficient_evidence']),
      hypothesisFeature: readString(data, 'hypothesisFeature'),
      ...(params.domain === 'character' ? { characterHypotheses: readCharacterHypotheses(data.characterHypotheses) } : {}),
      alternativeExplanations: readStrings(data, 'alternativeExplanations'),
      questionsToTest: readStrings(data, 'questionsToTest'),
      crossDomainHints: [],
    };
  }

  async designCharacter(params: {
    agentPrompt: string;
    summaryMd: string;
    hypothesesMd: string;
    input: DesignCharacterInput;
  }): Promise<Omit<DesignCharacterOutput, 'toolCallId' | 'exposureId'>> {
    throw new Error('角色设计需要注入 DSH CharacterDesignRunner');
  }

  async consultWorld(params: {
    agentPrompt: string;
    worldSummary: string;
    characterSummary: string;
    plotSummary: string;
    input: ConsultWorldInput;
  }): Promise<Omit<ConsultWorldOutput, 'toolCallId'>> {
    const prompt = buildConsultWorldPrompt(params);
    const data = await this.json(prompt, 12000, 'world');
    return parseWorldConsultation(data);
  }

  async consultScene(params: Parameters<LlmDriver['consultScene']>[0]): Promise<Omit<ConsultSceneOutput, 'toolCallId'>> {
    return parseSceneConsultation(await this.json(buildConsultScenePrompt(params), 12000, 'scene'));
  }

  async runCoCreationTurn(params: {
    worldSummaryPref: string;
    characterSummaryPref: string;
    plotSummaryPref: string;
    writingSummaryPref: string;
    currentDraft: {
      title?: string;
      worldSummary?: string;
      playerName?: string;
      protagonistSummary?: string;
      openingSummary?: string;
      toneNotes?: string;
    };
    conversationHistory: Array<{ role: string; text: string }>;
    playerMessage?: string;
  }): Promise<CoCreationTurnResult> {
    const prompt = buildCoCreationTurnPrompt(params);
    const data = await this.json(prompt, 18000, 'coCreation');
    if (typeof data.readyToStart !== 'boolean') {
      throw new Error('DeepSeek 返回了无效的共创完成状态');
    }
    return {
      reply: readString(data, 'reply'),
      suggestedReplies: [],
      title: readString(data, 'title', true),
      worldSummary: readString(data, 'worldSummary', true),
      playerName: readString(data, 'playerName', true),
      protagonistSummary: readString(data, 'protagonistSummary', true),
      openingSummary: readString(data, 'openingSummary', true),
      toneNotes: readString(data, 'toneNotes', true),
      readyToStart: data.readyToStart,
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
    return this.complete({ prompt, timeoutMs: 22000 }, 'story');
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
    return this.complete({ prompt, timeoutMs: 22000 }, 'story');
  }
}

export function readCharacterHypotheses(value: unknown) {
  if (!Array.isArray(value)) throw new Error('缺少分类人物假设');
  return value.map(item => {
    const data = readObject(item);
    return {
      category: readEnum(data, 'category', ['appearance', 'personality']),
      feature: readString(data, 'feature'),
      keywords: readStrings(data, 'keywords'),
      explanation: readString(data, 'explanation'),
      applicableConditions: readStrings(data, 'applicableConditions'),
      counterExamples: readStrings(data, 'counterExamples'),
    };
  });
}

export function parseCharacterDesign(value: unknown): Omit<DesignCharacterOutput, 'toolCallId' | 'exposureId'> {
  const data = readObject(value);
  const template = readObject(data.template);
  return {
    template: {
      suggestedName: readString(template, 'suggestedName'),
      gender: readString(template, 'gender'),
      identity: readString(template, 'identity'),
      appearance: readString(template, 'appearance'),
      personality: readString(template, 'personality'),
      relationshipDynamic: readString(template, 'relationshipDynamic'),
      narrativeHook: readString(template, 'narrativeHook'),
    },
    candidateKeywords: readStrings(data, 'candidateKeywords'),
    explorationKeywords: readStrings(data, 'explorationKeywords'),
    hypothesisRefs: readStrings(data, 'hypothesisRefs'),
    rationale: readString(data, 'rationale'),
    freeformNotes: readString(data, 'freeformNotes', true),
  };
}

export type CharacterDesignRunner = (params: Parameters<LlmDriver['designCharacter']>[0]) => ReturnType<LlmDriver['designCharacter']>;

export type ConsultationRunners = Pick<LlmDriver, 'consultWorld' | 'consultScene'>;

export function parseWorldConsultation(value: unknown): Omit<ConsultWorldOutput, 'toolCallId'> {
  const data = readObject(value);
  if (!Array.isArray(data.proposals) || data.proposals.length !== 1) {
    throw new Error('DeepSeek 必须返回且仅返回一个世界构思提案');
  }
  return {
    proposals: data.proposals.map((value) => {
      const proposal = readObject(value);
      return {
        id: readString(proposal, 'id'),
        title: readString(proposal, 'title'),
        genre: readString(proposal, 'genre'),
        coreConflict: readString(proposal, 'coreConflict'),
        openingHook: readString(proposal, 'openingHook'),
        matchedKeywords: readStrings(proposal, 'matchedKeywords'),
        explorationElement: readString(proposal, 'explorationElement'),
      };
    }),
    rationale: readString(data, 'rationale'),
    hypothesisRefs: [],
    freeformNotes: readString(data, 'freeformNotes', true),
  };
}

export function parseSceneConsultation(value: unknown): Omit<ConsultSceneOutput, 'toolCallId'> {
  const data = readObject(value);
  return {
    sceneTemplate: {
      suggestedLocation: readString(data, 'suggestedLocation'),
      atmosphere: readString(data, 'atmosphere'),
      sensoryDetails: readStrings(data, 'sensoryDetails'),
      stagingDynamic: readString(data, 'stagingDynamic'),
    },
    candidateKeywords: readStrings(data, 'candidateKeywords'),
    rationale: readString(data, 'rationale'),
    hypothesisRefs: [],
    freeformNotes: readString(data, 'freeformNotes', true),
  };
}
