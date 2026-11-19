import fs from 'node:fs';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { TarvenAgent, type AgentRunTarget } from '../base.ts';
import { resolveStagingTarget } from '../../tools/designer-tools.ts';

/**
 * Polymorphic base class for Designer subagents (`CharacterDesignerAgent`, `SceneDesignerAgent`,
 * `FlowDesignerAgent`). Each run authors `PROPOSAL.md` with DSH built-in `bash` and file tools inside
 * an isolated staging directory (`games/<gameId>/.staging/<reviewId>/`).
 */
export abstract class DesignerAgent<P> extends TarvenAgent {
  readonly useBuiltinWorkspaceTools = true;
  readonly sandboxMode = 'workspace-write' as const;

  resolveCwd(target: AgentRunTarget): string {
    if (!target.reviewId) {
      throw new Error(`${this.role} 需要提供 reviewId 以分配独立的暂存目录`);
    }
    const dir = this.runtime().workspace.stagingDir(target.gameId, target.reviewId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  abstract parseProposal(gameId: string, reviewId: string): P;

  /** Extra turn-stop check on how the subagent worked (e.g. required tool usage). */
  protected validateAgentExecution?(agent: Agent): string | undefined;

  override validateTurnStop(agent: Agent): string | undefined {
    const { gameId, reviewId } = resolveStagingTarget(this.runtime(), agent);
    const problem = this.validateAgentExecution?.(agent);
    if (problem) return problem;
    try {
      this.parseProposal(gameId, reviewId);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }
}
