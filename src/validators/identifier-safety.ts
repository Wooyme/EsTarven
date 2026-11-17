/**
 * 目的 6：约束标识符安全与 Agent 执行过程工具合规校验器。
 *
 * 纯 TypeScript 实现，零宿主内置模块依赖，可同时在服务端宿主与浏览器前端中安全导入。
 */

import type { ValidationIssue } from './types.ts';

export type IdentifierSafetyMode = 'path_segment' | 'markdown_safe_id' | 'ascii_slug';

export type IdentifierSafetyIssueCode =
  | 'empty_identifier'
  | 'invalid_ascii_slug'
  | 'unsafe_path_segment'
  | 'unsafe_markdown_identifier';

export interface SafeIdentifierOptions {
  label: string;
  mode?: IdentifierSafetyMode;
  message?: string;
}

export interface IdentifierSafetyIssue extends ValidationIssue {
  purpose: 'identifier_safety';
  code: IdentifierSafetyIssueCode;
  label: string;
  message: string;
}

export interface AgentEventLike {
  type?: string;
  data?: {
    name?: string;
    toolCall?: { name?: string };
    [key: string]: unknown;
  };
  toolCall?: { name?: string };
  name?: string;
  [key: string]: unknown;
}

export interface RequiredToolCallsOptions {
  requiredAnyOf: readonly string[];
  message: string;
  /**
   * 当 `events` 为 `undefined` 或空数组 `[]` 时是否跳过校验（默认 `true`，兼容尚未启动轮次或无事件记录的轻量 Mock 会话）。
   * 若设为 `false`，空事件列表也会触发未调用必需工具提示。
   */
  skipWhenEmpty?: boolean;
}

const PATH_SEGMENT_UNSAFE_RE = /[/\\\0]/;
const MARKDOWN_SAFE_ID_UNSAFE_RE = /[[\]|:\r\n]/;
const ASCII_SLUG_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 按安全模式校验标识符是否合法：
 * - `'path_segment'`（默认）：非空，禁止 `.`、`..` 及路径分隔符/空字节 `[/\\\0]`（防目录穿越）；
 * - `'markdown_safe_id'`：在 `'path_segment'` 基础上额外禁止破坏双链/表格/换行的保留字符 `[[\]|:\r\n]`；
 * - `'ascii_slug'`：仅允许 `/^[A-Za-z0-9_-]+$/`（严格机器标识符）。
 */
export function validateSafeIdentifier(
  raw: string,
  options: SafeIdentifierOptions,
): IdentifierSafetyIssue | undefined {
  const mode: IdentifierSafetyMode = options.mode ?? 'path_segment';
  const { label } = options;
  const trimmed = raw.trim();

  if (!trimmed) {
    return {
      purpose: 'identifier_safety',
      code: 'empty_identifier',
      label,
      message: options.message ?? `非法${label}：${raw}`,
    };
  }

  if (mode === 'ascii_slug') {
    if (!ASCII_SLUG_RE.test(trimmed)) {
      return {
        purpose: 'identifier_safety',
        code: 'invalid_ascii_slug',
        label,
        message: options.message ?? `非法${label}：${raw}（仅允许字母、数字、下划线或连字符）`,
      };
    }
    return undefined;
  }

  if (trimmed === '.' || trimmed === '..' || PATH_SEGMENT_UNSAFE_RE.test(trimmed)) {
    return {
      purpose: 'identifier_safety',
      code: 'unsafe_path_segment',
      label,
      message: options.message ?? `非法${label}：${raw}`,
    };
  }

  if (mode === 'markdown_safe_id' && MARKDOWN_SAFE_ID_UNSAFE_RE.test(trimmed)) {
    return {
      purpose: 'identifier_safety',
      code: 'unsafe_markdown_identifier',
      label,
      message: options.message ?? `非法${label}：${raw}`,
    };
  }

  return undefined;
}

/**
 * 断言标识符符合指定安全模式，校验通过后返回 `raw.trim()`，否则抛出 `Error`。
 */
export function assertSafeIdentifier(raw: string, options: SafeIdentifierOptions): string {
  const issue = validateSafeIdentifier(raw, options);
  if (issue) {
    throw new Error(issue.message);
  }
  return raw.trim();
}

function extractToolCallName(event: unknown): string | undefined {
  if (!event || typeof event !== 'object') {
    return undefined;
  }
  const e = event as AgentEventLike;
  if (e.type !== 'tool/call') {
    return undefined;
  }
  if (typeof e.data?.name === 'string' && e.data.name) {
    return e.data.name;
  }
  if (typeof e.data?.toolCall?.name === 'string' && e.data.toolCall.name) {
    return e.data.toolCall.name;
  }
  if (typeof e.toolCall?.name === 'string' && e.toolCall.name) {
    return e.toolCall.name;
  }
  if (typeof e.name === 'string' && e.name) {
    return e.name;
  }
  return undefined;
}

/**
 * 检查会话事件快照（兼容 DSH `session.snapshotEvents()` 的 `{ type: 'tool/call', data: { name } }` 等结构）
 * 中是否调用过 `toolNames` 中的任意一个工具。
 */
export function hasCalledAnyTool(
  events: readonly unknown[] | undefined,
  toolNames: readonly string[],
): boolean {
  if (!Array.isArray(events) || events.length === 0 || toolNames.length === 0) {
    return false;
  }
  const allowed = new Set(toolNames);
  for (const event of events) {
    const calledName = extractToolCallName(event);
    if (calledName !== undefined && allowed.has(calledName)) {
      return true;
    }
  }
  return false;
}

/**
 * 校验 Agent 执行过程中是否至少调用过指定集合中的任意一个工具；
 * 合规返回 `undefined`，未满足返回 `options.message`。
 */
export function validateRequiredToolCalls(
  events: readonly unknown[] | undefined,
  options: RequiredToolCallsOptions,
): string | undefined {
  if (options.requiredAnyOf.length === 0) {
    return undefined;
  }
  const skipWhenEmpty = options.skipWhenEmpty ?? true;
  if (!Array.isArray(events) || events.length === 0) {
    return skipWhenEmpty ? undefined : options.message;
  }
  if (!hasCalledAnyTool(events, options.requiredAnyOf)) {
    return options.message;
  }
  return undefined;
}
