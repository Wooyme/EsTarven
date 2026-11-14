/**
 * Tarven — Prompt-Driven LLM Execution Driver
 *
 * Executes all Observer reasoning, active tool consultations, independent Co-Creation Agent turns,
 * and Story Agent narrative generation through DeepSeek API (deepseek-chat)
 * with zero regex or hardcoded keyword tables.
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

async function callDeepSeekJson(prompt: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const raw = await callDeepSeekCompletion({ prompt, jsonMode: true, timeoutMs });
  return readObject(JSON.parse(raw));
}

export class PromptDrivenLlmDriver implements LlmDriver {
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
    const data = await callDeepSeekJson(prompt, 12000);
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
    const prompt = buildDesignCharacterPrompt(params);
    const data = await callDeepSeekJson(prompt, 12000);
    return {
      template: {
        suggestedName: readString(data, 'suggestedName'),
        identity: readString(data, 'identity'),
        appearance: readString(data, 'appearance'),
        personality: readString(data, 'personality'),
        relationshipDynamic: readString(data, 'relationshipDynamic'),
        narrativeHook: readString(data, 'narrativeHook'),
      },
      candidateKeywords: readStrings(data, 'candidateKeywords'),
      explorationKeywords: readStrings(data, 'explorationKeywords'),
      rationale: readString(data, 'rationale'),
      hypothesisRefs: [],
      freeformNotes: readString(data, 'freeformNotes', true),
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
    const data = await callDeepSeekJson(prompt, 12000);
    if (!Array.isArray(data.proposals) || data.proposals.length === 0) {
      throw new Error('DeepSeek 未返回世界构思提案');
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

  async consultScene(params: {
    agentPrompt: string;
    sceneSummary: string;
    input: ConsultSceneInput;
  }): Promise<Omit<ConsultSceneOutput, 'toolCallId'>> {
    const prompt = buildConsultScenePrompt(params);
    const data = await callDeepSeekJson(prompt, 12000);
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
    const data = await callDeepSeekJson(prompt, 18000);
    if (typeof data.readyToStart !== 'boolean') {
      throw new Error('DeepSeek 返回了无效的共创完成状态');
    }
    return {
      reply: readString(data, 'reply'),
      suggestedReplies: [],
      title: readString(data, 'title', true),
      worldSummary: readString(data, 'worldSummary', true),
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
    return callDeepSeekCompletion({ prompt, timeoutMs: 22000 });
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
    return callDeepSeekCompletion({ prompt, timeoutMs: 22000 });
  }
}
