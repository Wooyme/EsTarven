import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { ObserverDomain } from '../ui/remote.ts';

export const OBSERVER_DOMAIN_READ_TOOLS: Readonly<Record<ObserverDomain, readonly string[]>> = {
  character: ['read_story_message', 'read_character'],
  plot: ['read_story_message'],
  world: ['read_story_message', 'read_world_setting'],
  scene: ['read_story_message', 'read_scene'],
  writing: ['read_story_message'],
};

/**
 * Resolve the owning `gameId` of a running ObserverAgent strictly from its confined `cwd`
 * (`<workspaceRoot>/games/<gameId>/player/observers/<domain>`) or parent session lineage.
 * The model never supplies `gameId`, preventing cross-game reads.
 */
export function resolveObserverGameId(ctx: Context, exec: ToolRunContext): string {
  const host = ctx.tavern;
  if (!host) {
    throw new Error('Tavern 运行时尚未就绪');
  }
  const agent = exec.agent as any;
  const session = agent?.session;
  const workingDirService = (ctx as any).get?.('workingDirectory');
  const sessionCwd: string | undefined =
    (session && workingDirService ? workingDirService.get(session) : undefined) ?? session?.header?.cwd;

  let cwdGameId: string | undefined;
  if (sessionCwd) {
    const rel = path.relative(host.workspace.gamesRoot(), path.resolve(sessionCwd));
    const parts = rel.split(path.sep);
    if (
      parts.length >= 3 &&
      parts[0] &&
      parts[0] !== '..' &&
      !path.isAbsolute(rel) &&
      parts[1] === 'player' &&
      parts[2] === 'observers' &&
      host.workspace.hasGame(parts[0])
    ) {
      cwdGameId = parts[0];
    }
  }

  const parentSessionId: string | undefined = session?.header?.parentSession;
  const parentGameId = parentSessionId ? host.tryResolveSession(parentSessionId)?.gameId : undefined;

  if (cwdGameId && parentGameId && cwdGameId !== parentGameId) {
    throw new Error('Observer 工作目录与父会话所属篇章不一致');
  }

  const resolved = cwdGameId ?? parentGameId;
  if (!resolved || !host.workspace.hasGame(resolved)) {
    throw new Error('无法确定当前偏好观察任务所属篇章');
  }
  return resolved;
}

async function findMessageInGameSessions(ctx: Context, gameId: string, messageId: string): Promise<string | undefined> {
  const host = ctx.tavern;
  const anyCtx = ctx as any;
  const game = host.workspace.getGame(gameId);
  const candidateSessionIds = [
    ...(game.coCreationSessionId ? [game.coCreationSessionId] : []),
    ...host.workspace
      .listChapters(gameId)
      .flatMap((ch) => [ch.sessionId, ch.summarySessionId].filter((id): id is string => Boolean(id))),
  ];

  const extractText = (blocks: unknown): string =>
    Array.isArray(blocks)
      ? blocks
          .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('\n')
          .trim()
      : '';

  for (const sid of candidateSessionIds) {
    let events: any[] | undefined = anyCtx.agents?.get?.(sid)?.session?.snapshotEvents?.();
    if (!events && anyCtx.sessionPersistence?.open) {
      try {
        const handle = await anyCtx.sessionPersistence.open(sid, 'read');
        try {
          events = (await handle.read()).events;
        } finally {
          await handle.close();
        }
      } catch {
        events = undefined;
      }
    }
    if (!events) continue;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'assistant/message' && ev.data?.message?.id === messageId) {
        const text = extractText(ev.data.message.content);
        if (text) return text;
      }
      if (ev?.type === 'user/message' && ev.data?.id === messageId) {
        const text = extractText(ev.data.content);
        if (text) return text;
      }
    }
  }
  return undefined;
}

/**
 * Build the domain-scoped cross-agent read-only tools for an `ObserverAgent`.
 */
export function createObserverReadTools(ctx: Context, domain: ObserverDomain): ToolDefinition[] {
  const readStoryMessageTool = defineTool({
    name: 'read_story_message',
    description: '按 messageId 读取当前篇章中的单条故事消息原文快照（只读）。',
    parameters: {
      messageId: {
        type: 'string',
        required: true,
        description: '需要查看的消息 ID（评价对象类型为 story_message 时即 target.id）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const gameId = resolveObserverGameId(ctx, exec);
      const messageId = args.messageId.trim();
      if (!messageId) {
        throw new Error('messageId 不能为空');
      }
      const snapshot =
        ctx.tavern.workspace.readTextSnapshot(gameId, messageId) ??
        (await findMessageInGameSessions(ctx, gameId, messageId));
      if (!snapshot) {
        throw new Error(`未找到消息原文：${messageId}`);
      }
      return snapshot;
    },
  });

  const tools: ToolDefinition[] = [readStoryMessageTool];

  if (domain === 'character') {
    tools.push(
      defineTool({
        name: 'read_character',
        description: '按 ID 只读读取当前篇章中的人物档案或简单主体资料。',
        parameters: {
          characterId: {
            type: 'string',
            required: true,
            description: '人物 ID 或简单主体 ID',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const gameId = resolveObserverGameId(ctx, exec);
          const id = args.characterId.trim();
          if (!id) throw new Error('characterId 不能为空');
          const ws = ctx.tavern.workspace;
          if (ws.hasCharacter(gameId, id)) {
            const card = ws.getCharacter(gameId, id);
            return `# ${card.name}（性别：${card.gender}）\n\n${card.content}`;
          }
          if (ws.hasSubject(gameId, id)) {
            const subject = ws.getSubject(gameId, id);
            return [
              `# ${subject.name}（主体记录）`,
              `已知信息：${subject.knownFacts}`,
              subject.heldItemsAndInfo ? `相关线索与物品：${subject.heldItemsAndInfo}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');
          }
          throw new Error(`未找到人物或主体资料：${id}`);
        },
      }),
    );
  } else if (domain === 'scene') {
    tools.push(
      defineTool({
        name: 'read_scene',
        description: '按 ID 只读读取当前篇章中的场景风物档案。',
        parameters: {
          sceneId: {
            type: 'string',
            required: true,
            description: '场景 ID',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const gameId = resolveObserverGameId(ctx, exec);
          const id = args.sceneId.trim();
          if (!id) throw new Error('sceneId 不能为空');
          const scene = ctx.tavern.workspace.getScene(gameId, id);
          return [
            `# ${scene.name}（类型：${scene.spaceType}，归属：${scene.ownerName}）`,
            `## 空间结构\n${scene.structure}`,
            `## 氛围与细节\n${scene.atmosphere}`,
          ].join('\n\n');
        },
      }),
    );
  } else if (domain === 'world') {
    tools.push(
      defineTool({
        name: 'read_world_setting',
        description: '只读读取当前篇章的世界背景（WORLD.md）或指定世界设定条目。',
        parameters: {
          settingId: {
            type: 'string',
            description: '可选的设定条目 ID；省略或填 world 时读取世界总览与条目目录',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const gameId = resolveObserverGameId(ctx, exec);
          const ws = ctx.tavern.workspace;
          const id = args.settingId?.trim();
          if (!id || id === 'world' || id === 'WORLD.md') {
            const worldMd = ws.readWorldMd(gameId).trim();
            const entries = ws.listWorldSettings(gameId);
            const catalog =
              entries.length > 0
                ? `\n\n## 设定条目目录\n${entries.map((e) => `- ${e.id}：${e.title}`).join('\n')}`
                : '';
            return `${worldMd}${catalog}`.trim();
          }
          const found = ws.listWorldSettings(gameId).find((item) => item.id === id);
          if (!found) {
            throw new Error(`未找到世界设定条目：${id}`);
          }
          return `# ${found.title}\n\n${found.content}`;
        },
      }),
    );
  }

  return tools;
}
