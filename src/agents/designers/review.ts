import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-user-questions';
import type { DesignRevision, DesignToolMeta, FeedbackPolarity } from '../../ui/remote.ts';
import type { TavernHostRuntime } from '../base.ts';

const ACCEPT = '接受';
const RETRY = '重试';
const REJECT = '拒绝';

/** Where one `design_character` / `consult_scene` call runs its Designer. */
export interface DesignTarget {
  gameId: string;
  chapterId: string;
  /** Staging directory id shared by every revision of this call. */
  reviewId: string;
  /** The live StoryAgent that made the call; the Designer runs as its subagent. */
  agent: Agent;
  signal: AbortSignal;
}

/** A player-reviewed Designer proposal for one tool call. */
export interface ProposalReview<P, R extends { id: string }> extends DesignTarget {
  host: TavernHostRuntime;
  /** Card heading, e.g. `新登场人物`. */
  title: string;
  feedback: { domain: 'character' | 'scene'; targetType: 'character' | 'location' };
  /** Run the Designer subagent for the next revision; earlier revisions carry the player's feedback. */
  design(revisions: readonly DesignRevision<P>[]): Promise<P>;
  /** Player-facing Markdown of one proposal. */
  toMarkdown(proposal: P): string;
  /** Promote the accepted proposal into the live world and return the saved record. */
  accept(proposal: P): R;
}

export type ReviewOutcome<P, R> = DesignToolMeta<P> & { saved?: R };

/**
 * Design → ask the player → (retry with feedback)* → accept | reject.
 *
 * The pending decision lives in DSH's `userQuestions` card and the settled history in this
 * call's result; the plugin keeps no review state of its own.
 */
export async function reviewProposal<P, R extends { id: string }>(
  review: ProposalReview<P, R>,
): Promise<ReviewOutcome<P, R>> {
  const { host, agent, signal } = review;
  const sessionId = agent.session.id;
  const stagingDir = host.workspace.stagingDir(review.gameId, review.reviewId);
  const revisions: DesignRevision<P>[] = [];
  try {
    for (;;) {
      fs.rmSync(path.join(stagingDir, 'PROPOSAL.md'), { force: true });
      let proposal: P | undefined;
      let failure: string | undefined;
      try {
        proposal = await review.design(revisions);
      } catch (error) {
        signal.throwIfAborted();
        failure = (error as Error).message;
      }

      const answer = await host.ctx.userQuestions.ask({
        agent,
        signal,
        questions: [
          proposal !== undefined
            ? {
                id: 'decision',
                header: review.title,
                question: '是否采用这份设定？',
                detail: review.toMarkdown(proposal),
                options: [{ label: ACCEPT }, { label: RETRY }, { label: REJECT }],
              }
            : {
                id: 'decision',
                header: review.title,
                question: '本次构思未能完成，是否重新构思？',
                detail: failure,
                options: [{ label: RETRY }, { label: REJECT }],
              },
          {
            id: 'feedback',
            question: '补充偏好或修改意见（可选；重试时据此重新构思，接受或拒绝时记入阅读偏好）',
          },
        ],
      });
      const choice = answer.answers.find((a) => a.id === 'decision')?.selected[0] ?? REJECT;
      const feedback = answer.answers.find((a) => a.id === 'feedback')?.custom?.trim() || undefined;
      if (proposal !== undefined) {
        revisions.push({ version: revisions.length + 1, proposal, ...(feedback ? { feedback } : {}) });
      }

      if (choice === ACCEPT && proposal !== undefined) {
        const saved = review.accept(proposal);
        if (feedback) {
          host.observers.enqueueFeedback(recordFeedback(review, 'like', saved.id, feedback), sessionId);
        }
        return { status: 'accepted', revisions, saved };
      }
      if (choice === RETRY) {
        if (feedback) {
          await host.observers.processFeedback(
            recordFeedback(review, 'undetermined', review.reviewId, feedback),
            { parentSessionId: sessionId, signal },
          );
        }
        continue;
      }
      if (feedback) {
        host.observers.enqueueFeedback(recordFeedback(review, 'dislike', review.reviewId, feedback), sessionId);
      }
      return { status: 'rejected', revisions };
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** Revision notes for a Designer prompt: earlier versions and the player's feedback on them. */
export function formatRevisionNotes<P>(
  revisions: readonly DesignRevision<P>[],
  nameOf: (proposal: P) => string,
): string {
  if (revisions.length === 0) return '';
  return [
    '此前候选版本与玩家调整意见（本次需据此调整）：',
    ...revisions.map(
      (r) => `- 第 ${r.version} 版（${nameOf(r.proposal)}）${r.feedback ? `｜玩家意见：${r.feedback}` : ''}`,
    ),
  ].join('\n');
}

function recordFeedback<P, R extends { id: string }>(
  review: ProposalReview<P, R>,
  polarity: FeedbackPolarity,
  targetId: string,
  freeText: string,
) {
  return review.host.workspace.recordFeedback({
    gameId: review.gameId,
    chapterId: review.chapterId,
    uiEntry: 'consultation_review',
    target: { type: review.feedback.targetType, id: targetId },
    domain: review.feedback.domain,
    polarity,
    freeText,
  });
}
