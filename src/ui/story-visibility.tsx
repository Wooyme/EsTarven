import { useMemo } from 'react';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {
  ConversationNodeDefinition,
  ConversationViewDefinition,
  ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';

export const TAVERN_SHELL_TARGET = 'tavern-shell-active';

/** Half-open event range hidden only in the native Chat transcript. */
export interface StoryHiddenRange {
  readonly from: number;
  readonly to: number;
}

interface VisibilityNode extends ConversationViewNode {
  readonly data: StoryHiddenRange;
}

const EMPTY_RANGES: readonly StoryHiddenRange[] = [];

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    'tavern-shell-active': readonly StoryHiddenRange[];
  }
}

function hiddenRange(event: Parameters<ConversationNodeDefinition['match']>[0]): StoryHiddenRange | undefined {
  if (event.type !== 'user/message') return;
  const source = event.data.source as { kind: string; fromSeq?: unknown };
  if (source.kind === 'tavern-rewind' && event.surfaceOp !== 'append'
    && typeof source.fromSeq === 'number' && Number.isSafeInteger(source.fromSeq)
    && source.fromSeq >= 0 && source.fromSeq < event.seq) {
    return { from: source.fromSeq, to: event.seq + 1 };
  }
  if (source.kind === 'tavern-regenerate' || source.kind.startsWith('tavern-feedback-')) {
    return { from: event.seq, to: event.seq + 1 };
  }
}

/** Replay existing Tavern receipts; ordinary compaction must never hide story history. */
export const storyVisibilityDefinition: ConversationNodeDefinition<StoryHiddenRange> = {
  kind: 'tavern-story-visibility',
  target: TAVERN_SHELL_TARGET,
  match: event => hiddenRange(event) ? { id: String(event.seq), role: 'start' } : null,
  start: (_context, match) => hiddenRange(match.event)!,
  update: context => context.state,
  buildViewNode: context => context.state === undefined ? null : {
    key: context.key,
    id: context.id,
    kind: 'tavern-story-visibility',
    target: TAVERN_SHELL_TARGET,
    data: context.state,
  } satisfies VisibilityNode,
};

/** Keeps peer tabs active and publishes rewind ranges through the native Conversation hook. */
export const storyVisibilityView: ConversationViewDefinition<VisibilityNode, readonly StoryHiddenRange[]> = {
  target: TAVERN_SHELL_TARGET,
  isActive: () => true,
  create: () => {
    const ranges = new Map<string, StoryHiddenRange>();
    let snapshot = EMPTY_RANGES;
    const upsert = (nodes: readonly VisibilityNode[]) => {
      if (nodes.length === 0) return snapshot;
      for (const node of nodes) ranges.set(node.key, node.data);
      snapshot = [...ranges.values()];
      return snapshot;
    };
    return {
      empty: EMPTY_RANGES,
      replace: ({ nodes }) => {
        ranges.clear();
        snapshot = EMPTY_RANGES;
        return upsert(nodes);
      },
      apply: ({ upserts }) => upsert(upserts),
    };
  },
};

/** Quote an attribute value without allowing a session or node key to become CSS syntax. */
function cssString(value: string): string {
  return `"${Array.from(value, char => `\\${char.codePointAt(0)!.toString(16)} `).join('')}"`;
}

/**
 * Hide native rows and wholly withdrawn process groups within this Session only.
 * Runs on structural Chat/range changes, never on each streamed text delta.
 * Native navigation and audit records are deliberately left to their DSH owners.
 */
export function storyVisibilityCss(
  sessionId: string,
  nodes: readonly ChatConversationViewNode[],
  ranges: readonly StoryHiddenRange[],
): string {
  const hidden = nodes.filter(node => ranges.some(range => node.anchorSeq >= range.from && node.anchorSeq < range.to));
  if (hidden.length === 0) return '';
  const keys = hidden.map(node => `[data-chat-node-key=${cssString(node.key)}]`).join(',');
  const scope = `[data-conversation-session=${cssString(sessionId)}]`;
  const otherSession = `[data-conversation-session]:not(${scope})`;
  const outsideNestedSession = `:not(${scope} ${otherSession} *)`;
  // A process header must disappear with its last member, but mixed groups stay usable.
  const emptyGroup = `[data-chat-group-key]:has([data-chat-node-key]):not(:has([data-chat-node-key]:not(:is(${keys}))))`;
  return `${scope} :is(${keys})${outsideNestedSession},${scope} ${emptyGroup}${outsideNestedSession}{display:none!important;}`;
}

type VisibilityProps = Pick<PropsRuntime<'conversation.input.dock'>, 'sessionId' | 'useConversation' | 'useChat'>;

/** Slot-owned presentation layer; no DOM mutation, log fetch, or replacement Chat renderer. */
export function TavernStoryVisibility({ sessionId, useConversation, useChat }: VisibilityProps) {
  const ranges = useConversation(snapshot => snapshot.views.get(TAVERN_SHELL_TARGET)) ?? EMPTY_RANGES;
  const order = useChat(snapshot => snapshot.order);
  const nodes = useChat(snapshot => snapshot.nodes);
  const css = useMemo(
    () => storyVisibilityCss(String(sessionId), nodes.values(), ranges),
    [sessionId, order, nodes, ranges],
  );
  return css ? <style data-tavern-story-visibility="">{css}</style> : null;
}
