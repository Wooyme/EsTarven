import path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TarvenHostRuntime } from '../agents/base.ts';

/**
 * `{ gameId, reviewId }` of a Designer subagent, read from its staging working directory
 * (`games/<gameId>/.staging/<reviewId>`).
 */
export function resolveStagingTarget(
  host: TarvenHostRuntime,
  agent: Agent,
): { gameId: string; reviewId: string } {
  const cwd: string = (host.ctx as any).workingDirectory.get(agent.session);
  const [gameId, staging, reviewId] = path
    .relative(host.workspace.gamesRoot(), path.resolve(cwd))
    .split(path.sep);
  if (!gameId || gameId === '..' || staging !== '.staging' || !reviewId) {
    throw new Error('设计工具只能在设计暂存目录中调用');
  }
  return { gameId, reviewId };
}

/**
 * Read-only cross-agent query tool for `SceneDesignerAgent` (`tarven-scene`).
 * Reads world setting, paginated subjects, paginated existing scenes, or a single subject/character card.
 */
export function createSceneContextTool(runtime: () => TarvenHostRuntime): ToolDefinition {
  return defineTool({
    name: 'read_scene_context',
    description:
      '只读查询当前故事已确认的世界背景、已有地点目录、主体目录或单个主体详情，辅助构思空间结构与归属。',
    parameters: {
      section: {
        type: 'string',
        required: true,
        enum: ['world', 'subjects', 'subject', 'scenes'],
        description: '查询分区：world（世界背景与设定）、subjects（主体分页目录）、subject（单个主体详情）、scenes（已有场景分页目录）',
      },
      subjectId: {
        type: 'string',
        description: '当 section 为 subject 时必填，填写目标主体 ID',
      },
      offset: {
        type: 'number',
        description: '分页起始偏移（每页 20 条，默认 0）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute(
      args: { section: 'world' | 'subjects' | 'subject' | 'scenes'; subjectId?: string; offset?: number },
      exec: ToolRunContext,
    ) {
      const host = runtime();
      const { gameId } = resolveStagingTarget(host, exec.agent!);
      const start = Math.max(0, Math.floor(args.offset ?? 0));

      switch (args.section) {
        case 'world': {
          return JSON.stringify({
            worldMd: host.workspace.readWorldMd(gameId),
            settings: host.workspace.listWorldSettings(gameId),
          });
        }
        case 'subjects': {
          const all = host.workspace.listSubjects(gameId);
          return JSON.stringify({
            items: all.slice(start, start + 20),
            total: all.length,
            next: start + 20 < all.length ? start + 20 : null,
          });
        }
        case 'subject': {
          const subjectId = args.subjectId?.trim();
          if (!subjectId) throw new Error('section 为 subject 时必须提供 subjectId');
          const subject = host.workspace.getSubject(gameId, subjectId);
          const character = host.workspace.hasCharacter(gameId, subjectId)
            ? host.workspace.getCharacter(gameId, subjectId)
            : null;
          return JSON.stringify({ subject, character });
        }
        case 'scenes': {
          const all = host.workspace.listScenes(gameId).map((s) => ({
            id: s.id,
            name: s.name,
            spaceType: s.spaceType,
            parentSceneId: s.parentSceneId,
            ownerId: s.ownerId,
            ownerName: s.ownerName,
          }));
          return JSON.stringify({
            items: all.slice(start, start + 20),
            total: all.length,
            next: start + 20 < all.length ? start + 20 : null,
          });
        }
        default:
          throw new Error(`未知查询分区：${String(args.section)}`);
      }
    },
  });
}
