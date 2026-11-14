import 'dotenv/config';
import express from 'express';
import * as http from 'node:http';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { TarvenRuntime } from './src/tarven/runtime.ts';
import { resolveDshProfile, setupDshProfile } from './src/tarven/dsh-profile.ts';
import type { ObserverDomain } from './src/tarven/types.ts';

const PORT = Number(process.env.PORT || 3000);
const DSH_INTERNAL_PORT = Number(process.env.DSH_INTERNAL_PORT || 3080);
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const profile = resolveDshProfile(ROOT_DIR);
const WORKSPACE_DIR = profile.workspaceDir;
const DSH_HOME_DIR = profile.homeDir;
const PROFILE_NAME = profile.profileName;

const runtime = new TarvenRuntime(WORKSPACE_DIR);
const sessionToGameMap = new Map<string, string>();

function cleanDshUserMessage(raw: string): string {
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\n*Time sampled while preparing turn[\s\S]*$/i, '')
    .trim();
}

let dshSessionCookie = '';
let dshReady = false;
let dshChild: ChildProcess | null = null;

async function exchangeLaunchToken(launchUrl: string): Promise<void> {
  try {
    const res = await fetch(launchUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Host: `127.0.0.1:${DSH_INTERNAL_PORT}`,
      },
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const rawCookieHeader = res.headers.get('set-cookie');
    const cookieList =
      setCookies.length > 0
        ? setCookies
        : rawCookieHeader
          ? [rawCookieHeader]
          : [];
    if (cookieList.length > 0) {
      dshSessionCookie = cookieList.map((c) => c.split(';')[0]).join('; ');
      console.log('[Tarven DSH Host] Minted DSH Web session cookie successfully.');
    }
    dshReady = true;
  } catch (err) {
    console.error('[Tarven DSH Host] Failed to exchange launch token:', err);
  }
}

function startDshProcess(): void {
  setupDshProfile(profile);
  console.log(`[Tarven DSH Host] Profile: ${PROFILE_NAME} (${profile.profileDir})`);

  const dshBin = path.join(ROOT_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(dshBin)) {
    throw new Error('DSH 构建产物不存在，请先运行 pnpm --dir ../deepseek-harness run build');
  }

  dshChild = spawn(
    process.execPath,
    [dshBin, '--profile', PROFILE_NAME, '--patch', profile.runtimePatchPath,
      '--no-open', '--port', String(DSH_INTERNAL_PORT)],
    {
      cwd: WORKSPACE_DIR,
      env: {
        ...process.env,
        DSH_HOME: DSH_HOME_DIR,
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${PORT}/api/tarven/anthropic`,
        TARVEN_API_BASE: `http://127.0.0.1:${PORT}/api/tarven`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const handleOutput = (chunk: Buffer) => {
    const text = chunk.toString('utf-8');
    process.stdout.write(text);
    const tokenPrefix = 'http://127.0.0.1:';
    const startIdx = text.indexOf(tokenPrefix);
    if (startIdx !== -1 && text.includes('/?token=')) {
      const rest = text.slice(startIdx);
      const launchUrl = rest.split(' ')[0].split('\n')[0].split('\r')[0].trim();
      if (launchUrl.includes('/?token=')) {
        exchangeLaunchToken(launchUrl);
      }
    }
  };

  dshChild.stdout?.on('data', handleOutput);
  dshChild.stderr?.on('data', handleOutput);
  dshChild.on('exit', (code) => {
    console.warn(`[Tarven DSH Host] DSH process exited with code ${code}`);
    dshReady = false;
  });

  const killChild = () => {
    try {
      dshChild?.kill('SIGTERM');
    } catch {
      // ignore
    }
  };
  const shutdown = () => {
    killChild();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('exit', killChild);
}

async function main() {
  await runtime.ensureDefaultDemoGameSeeded();
  startDshProcess();

  const app = express();

  const tarvenRouter = express.Router();
  tarvenRouter.use(express.json({ limit: '2mb' }));

  tarvenRouter.get('/state', async (req, res) => {
    try {
      const explicitGameId = typeof req.query.gameId === 'string' ? req.query.gameId : undefined;
      const dshSessionId =
        typeof req.query.dshSessionId === 'string' && req.query.dshSessionId.trim()
          ? req.query.dshSessionId.trim()
          : undefined;
      const isBlank = req.query.isBlank === '1' || req.query.isBlank === 'true';

      let targetGameId = explicitGameId;
      if (targetGameId) {
        runtime.setActiveGameId(targetGameId);
        if (dshSessionId) {
          sessionToGameMap.set(dshSessionId, targetGameId);
        }
      } else if (dshSessionId) {
        const mappedGameId = sessionToGameMap.get(dshSessionId);
        if (mappedGameId) {
          targetGameId = mappedGameId;
          runtime.setActiveGameId(mappedGameId);
        } else if (isBlank) {
          // A brand-new blank DSH session gets its own isolated co-creation game context
          const created = await runtime.startCoCreationSession({
            skipInitialLlmGreeting: true,
          });
          targetGameId = created.game.gameId;
          sessionToGameMap.set(dshSessionId, targetGameId);
        } else {
          const currentActive = runtime.getActiveGameId();
          if (currentActive) {
            sessionToGameMap.set(dshSessionId, currentActive);
            targetGameId = currentActive;
          }
        }
      }

      res.json(runtime.getDashboardState(targetGameId));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.get('/prompt-prefix', (_req, res) => {
    res.json({ prefix: runtime.promptContext.getStableSystemPromptPrefix() });
  });

  tarvenRouter.get('/prompt-context', (req, res) => {
    try {
      const gameId =
        typeof req.query.gameId === 'string' ? req.query.gameId : runtime.getActiveGameId();
      if (!gameId) {
        res.json({ renderedText: '' });
        return;
      }
      const snapshot = runtime.promptContext.buildTrailingContext(gameId);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/turn', async (req, res) => {
    try {
      const out = await runtime.executeStoryTurn({
        gameId: req.body?.gameId,
        branchId: req.body?.branchId,
        playerInput: req.body?.playerInput || '继续推进剧情。',
        introduceCharacter: req.body?.introduceCharacter,
        consultWorldTopic: req.body?.consultWorldTopic,
        consultSceneAtmosphere: req.body?.consultSceneAtmosphere,
      });
      res.json({
        ...out,
        cacheMetrics: runtime.promptContext.getMetrics(),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/feedback', async (req, res) => {
    try {
      const out = await runtime.submitExplicitUiFeedback({
        gameId: req.body?.gameId,
        branchId: req.body?.branchId,
        turnId: req.body?.turnId,
        uiEntry: req.body?.uiEntry || 'message_plot',
        target: req.body?.target || { type: 'story_message', id: 'turn-latest' },
        polarity: req.body?.polarity || 'like',
        continueSeeingRating: req.body?.continueSeeingRating,
        exploreMore: req.body?.exploreMore,
        freeText: req.body?.freeText || '',
        scope: req.body?.scope,
        explicitDomain: req.body?.explicitDomain,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/entities/upsert', (req, res) => {
    try {
      const gameId = req.body?.gameId || runtime.getActiveGameId();
      if (!gameId) {
        res.status(400).json({ error: '请先开启篇章' });
        return;
      }
      const game = runtime.world.getGame(gameId);
      const branchId = game.activeBranchId;
      const entityType = req.body?.entityType === 'location' ? 'location' : 'character';
      const name = String(req.body?.name || '').trim();
      const summary = String(req.body?.summary || name).trim();
      const id = `${entityType}_${Date.now().toString(36)}`;
      const folder = entityType === 'location' ? 'locations' : 'characters';
      const relPath = `${folder}/${id}.md`;
      const fullPath = path.join(runtime.world.getBranchDir(gameId, branchId), relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const content = `# ${name}\n\n${summary}\n`;
      fs.writeFileSync(fullPath, content, 'utf-8');
      runtime.world.upsertEntityCardRecord(gameId, branchId, {
        id,
        name,
        type: entityType,
        filePath: relPath,
        summary,
        keywords: [],
        content,
      });
      res.json({ ok: true, id });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/rollback', async (req, res) => {
    try {
      const gameId = req.body?.gameId || runtime.getActiveGameId();
      const targetTurnNumber = Number(req.body?.targetTurnNumber ?? 1);
      const out = await runtime.world.rollbackAndForkBranch({
        gameId,
        fromBranchId: req.body?.fromBranchId,
        targetTurnNumber,
        newBranchId: req.body?.newBranchId,
        reasonDomain: req.body?.reasonDomain as ObserverDomain | undefined,
        freeTextReason: req.body?.freeTextReason,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/branches/switch', (req, res) => {
    try {
      const gameId = req.body?.gameId || runtime.getActiveGameId();
      const branchId = req.body?.branchId || 'main';
      const game = runtime.world.switchBranch(gameId, branchId);
      res.json({ game });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/preference-correction', async (req, res) => {
    try {
      const out = await runtime.world.applyPreferenceCorrection({
        gameId: req.body?.gameId || runtime.getActiveGameId(),
        branchId: req.body?.branchId,
        domain: (req.body?.domain || 'plot') as ObserverDomain,
        scope: req.body?.scope === 'long_term' ? 'long_term' : 'current_game',
        action: req.body?.action || 'modify',
        directive: req.body?.directive || '',
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/games/co-create/start', async (req, res) => {
    try {
      const out = await runtime.startCoCreationSession({
        gameId: req.body?.gameId,
        skipInitialLlmGreeting: Boolean(req.body?.skipInitialLlmGreeting),
      });
      const dshSessionId =
        typeof req.body?.dshSessionId === 'string' && req.body.dshSessionId.trim()
          ? req.body.dshSessionId.trim()
          : undefined;
      if (dshSessionId && out.game?.gameId) {
        sessionToGameMap.set(dshSessionId, out.game.gameId);
      }
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/games/co-create/draft', async (req, res) => {
    try {
      const out = await runtime.updateCoCreationDraft({
        gameId: req.body?.gameId,
        title: req.body?.title,
        worldSummary: req.body?.worldSummary,
        protagonistSummary: req.body?.protagonistSummary,
        openingSummary: req.body?.openingSummary,
        toneNotes: req.body?.toneNotes,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.get('/dsh-prompt-bundle', (req, res) => {
    try {
      const gameId = typeof req.query.gameId === 'string' ? req.query.gameId : undefined;
      res.json(runtime.getDshPromptBundle(gameId));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/native-turn-sync', (req, res) => {
    try {
      const cp = runtime.recordNativeStoryTurn({
        gameId: req.body?.gameId,
        playerInput: String(req.body?.playerInput || '').trim(),
        assistantText: String(req.body?.assistantText || '').trim(),
      });
      res.json({ ok: true, checkpoint: cp });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/anthropic/v1/messages', async (req, res) => {
    try {
      const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
      let lastUserText = '';
      for (let i = rawMessages.length - 1; i >= 0; i--) {
        const msg = rawMessages[i];
        if (msg && msg.role === 'user') {
          if (typeof msg.content === 'string') {
            lastUserText = msg.content.trim();
          } else if (Array.isArray(msg.content)) {
            lastUserText = msg.content
              .filter(
                (b: { type?: string; text?: string }) =>
                  b && b.type === 'text' && typeof b.text === 'string',
              )
              .map((b: { text: string }) => b.text)
              .join('\n')
              .trim();
          }
          if (lastUserText) break;
        }
      }

      const cleanedUserText = cleanDshUserMessage(lastUserText);
      const userTurnCount = rawMessages.filter((m: { role?: string }) => m && m.role === 'user').length;

      let activeGameId = runtime.getActiveGameId();
      let activeGame = activeGameId ? runtime.world.getGame(activeGameId) : null;

      // Handle DSH's background session-title generation request without polluting game state
      const isTitleGenerationRequest =
        /^Generate the session title from this JSON array of human messages:/i.test(cleanedUserText);

      let replyText = '';

      if (isTitleGenerationRequest) {
        let extractedHumanText = '';
        try {
          const jsonStart = cleanedUserText.indexOf('[');
          if (jsonStart !== -1) {
            const parsed = JSON.parse(cleanedUserText.slice(jsonStart));
            if (Array.isArray(parsed) && parsed.length > 0) {
              extractedHumanText = String(parsed[parsed.length - 1]?.text || '').trim();
            }
          }
        } catch {
          // ignore parse error
        }
        if (activeGame && activeGame.title && activeGame.title !== '待定新篇') {
          replyText = `《${activeGame.title}》`;
        } else if (!extractedHumanText || extractedHumanText === '开启新篇') {
          replyText = '开篇共创';
        } else if (/请开启第一幕|开启第一幕/.test(extractedHumanText)) {
          replyText = activeGame?.title ? `《${activeGame.title}》` : '第一幕';
        } else {
          replyText = extractedHumanText.slice(0, 18);
        }
      } else {
        // If the user starts a brand-new conversation with "开启新篇" (or it's the first turn of a new co-creation),
        // guarantee that we are operating on a fresh co-creation game with zero prior history.
        const existingHistoryLen = activeGame?.coCreation?.negotiationHistory?.length ?? 0;
        if (
          cleanedUserText === '开启新篇' &&
          userTurnCount <= 1 &&
          (!activeGame || activeGame.phase !== 'co_creation' || existingHistoryLen > 0)
        ) {
          const freshSession = await runtime.startCoCreationSession({
            skipInitialLlmGreeting: true,
          });
          activeGame = freshSession.game;
          activeGameId = activeGame.gameId;
        }

        if (!activeGame || activeGame.phase === 'co_creation') {
          const out = await runtime.sendCoCreationMessage({
            gameId: activeGame?.gameId,
            playerMessage: cleanedUserText || '你好，我想开启一段新篇章。',
          });
          replyText = out.turnResult.reply;
        } else {
          const checkpoints = runtime.world.listCheckpoints(
            activeGame.gameId,
            activeGame.activeBranchId,
          );
          if (
            checkpoints.length === 1 &&
            /请开启第一幕|开启第一幕/.test(cleanedUserText) &&
            checkpoints[0]?.assistantText
          ) {
            replyText = checkpoints[0].assistantText;
          } else {
            const turnResult = await runtime.executeStoryTurn({
              gameId: activeGame.gameId,
              playerInput: cleanedUserText || '继续推进剧情。',
            });
            replyText = turnResult.narrativeText;
          }
        }
      }

      const modelId = typeof req.body?.model === 'string' ? req.body.model : 'deepseek-flash';
      const safeReply =
        replyText || '请告诉我你想构建什么样的世界、扮演什么样的角色，以及想以什么形式开场。';

      if (req.body?.stream === false) {
        res.json({
          id: `msg_${Date.now().toString(36)}`,
          type: 'message',
          role: 'assistant',
          model: modelId,
          content: [{ type: 'text', text: safeReply }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 128,
            output_tokens: Math.max(1, Math.ceil(safeReply.length / 2)),
          },
        });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });

      const sendSse = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      sendSse('message_start', {
        type: 'message_start',
        message: {
          id: `msg_${Date.now().toString(36)}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model: modelId,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 128, output_tokens: 0 },
        },
      });

      sendSse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });

      sendSse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: safeReply },
      });

      sendSse('content_block_stop', {
        type: 'content_block_stop',
        index: 0,
      });

      sendSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: Math.max(1, Math.ceil(safeReply.length / 2)) },
      });

      sendSse('message_stop', {
        type: 'message_stop',
      });

      res.end();
    } catch (err) {
      res.status(500).json({
        error: {
          type: 'api_error',
          message: (err as Error).message,
        },
      });
    }
  });

  tarvenRouter.post('/games/co-create/message', async (req, res) => {
    try {
      const out = await runtime.sendCoCreationMessage({
        gameId: req.body?.gameId,
        playerMessage: String(req.body?.playerMessage || '').trim(),
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/games/create', async (req, res) => {
    try {
      const existing = runtime.world.listGames();
      const gameId = req.body?.gameId || `game-${existing.length + 1}`;
      const title = req.body?.title || `新篇章 #${existing.length + 1}`;
      const out = await runtime.world.createGameInCoCreation({
        playerId: runtime.defaultPlayerId,
        gameId,
        title,
        context: req.body?.context,
        themeOverride: req.body?.themeOverride,
        initialDirection: req.body?.initialDirection,
      });
      runtime.setActiveGameId(gameId);
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/games/select', (req, res) => {
    try {
      const gameId = req.body?.gameId;
      runtime.setActiveGameId(gameId);
      res.json({ activeGameId: runtime.getActiveGameId() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/games/confirm-co-creation', async (req, res) => {
    try {
      const out = await runtime.confirmCoCreationAndStartActOne({
        gameId: req.body?.gameId,
        worldSettingSummary: req.body?.worldSettingSummary,
        openingSceneTitle: req.body?.openingSceneTitle,
        selectedOptionId: req.body?.selectedOptionId,
      });
      const dshSessionId =
        typeof req.body?.dshSessionId === 'string' && req.body.dshSessionId.trim()
          ? req.body.dshSessionId.trim()
          : undefined;
      if (dshSessionId && out.game?.gameId) {
        sessionToGameMap.set(dshSessionId, out.game.gameId);
      }
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/tools/design_character', async (req, res) => {
    try {
      const out = await runtime.observers.designCharacter({
        playerId: runtime.defaultPlayerId,
        gameId: req.body?.gameId || runtime.getActiveGameId(),
        worldContext: req.body?.worldContext || '',
        roleInStory: req.body?.roleInStory || '',
        constraints: req.body?.constraints,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/tools/consult_world', async (req, res) => {
    try {
      const out = await runtime.observers.consultWorld({
        playerId: runtime.defaultPlayerId,
        gameId: req.body?.gameId || runtime.getActiveGameId(),
        context: req.body?.context || '',
        themeOverride: req.body?.themeOverride,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/tools/consult_scene', async (req, res) => {
    try {
      const out = await runtime.observers.consultScene({
        playerId: runtime.defaultPlayerId,
        gameId: req.body?.gameId || runtime.getActiveGameId(),
        scenePurpose: req.body?.scenePurpose || '',
        participatingCharacters: req.body?.participatingCharacters,
      });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  tarvenRouter.post('/debug-toggle', (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    runtime.setDebugMode(enabled);
    res.json({ debugMode: runtime.isDebugMode() });
  });

  app.use('/api/tarven', tarvenRouter);

  // Reverse proxy all other HTTP requests to DSH Web App on 127.0.0.1:3080
  app.use((req, res) => {
    if (!dshReady || !dshSessionCookie) {
      res.status(503).send(
        `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>Starting Tarven DSH Web...</title></head><body style="background:#0f1117;color:#e2e8f0;font-family:sans-serif;padding:40px;"><h2>正在启动 DeepSeek Harness (DSH) + Tarven Plugin...</h2><p>请稍候，页面将自动刷新 (dshReady=${dshReady})。</p></body></html>`,
      );
      return;
    }

    const proxyHeaders: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: `127.0.0.1:${DSH_INTERNAL_PORT}`,
      origin: `http://127.0.0.1:${DSH_INTERNAL_PORT}`,
      referer: `http://127.0.0.1:${DSH_INTERNAL_PORT}/`,
      'sec-fetch-site': 'same-origin',
      cookie: dshSessionCookie,
    };

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: DSH_INTERNAL_PORT,
        path: req.originalUrl,
        method: req.method,
        headers: proxyHeaders,
      },
      (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        delete resHeaders['x-frame-options'];
        delete resHeaders['content-security-policy'];
        res.writeHead(proxyRes.statusCode || 200, resHeaders);
        proxyRes.pipe(res, { end: true });
      },
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.status(503).send(
          `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>Starting Tarven DSH Web...</title></head><body style="background:#0f1117;color:#e2e8f0;font-family:sans-serif;padding:40px;"><h2>正在启动 DeepSeek Harness (DSH) + Tarven Plugin...</h2><p>请稍候，页面将自动刷新 (dshReady=${dshReady})。</p></body></html>`,
        );
      }
    });

    req.pipe(proxyReq, { end: true });
  });

  const httpServer = http.createServer(app);

  // Reverse proxy WebSocket upgrades (e.g. /api/remote.mux) to DSH Web App on 127.0.0.1:3080
  httpServer.on('upgrade', (req, clientSocket, head) => {
    const targetSocket = net.connect(DSH_INTERNAL_PORT, '127.0.0.1', () => {
      const headerLines: string[] = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`];
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: `127.0.0.1:${DSH_INTERNAL_PORT}`,
        origin: `http://127.0.0.1:${DSH_INTERNAL_PORT}`,
        'sec-fetch-site': 'same-origin',
      };
      if (dshSessionCookie) {
        headers.cookie = dshSessionCookie;
      }
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headerLines.push(`${k}: ${item}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      headerLines.push('', '');
      targetSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) {
        targetSocket.write(head);
      }
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });

    targetSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => targetSocket.destroy());
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[Tarven Server] Listening on http://0.0.0.0:${PORT} -> proxying HTTP & WS to DSH Web (127.0.0.1:${DSH_INTERNAL_PORT})`,
    );
  });
}

main().catch((err) => {
  console.error('[Tarven Server] Fatal error:', err);
  process.exit(1);
});
