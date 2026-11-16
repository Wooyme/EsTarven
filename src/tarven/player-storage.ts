import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { OBSERVER_DOMAINS } from './types.ts';

export function playerDirectory(root: string, gameId: string) {
  if (!gameId || gameId === '.' || gameId === '..' || path.basename(gameId) !== gameId) throw new Error('无效游戏编号');
  return path.join(root, 'games', gameId, 'player');
}
const files = ['PROFILE.md', ...OBSERVER_DOMAINS.flatMap(d => ['SUMMARY.md', 'MEMORY.md', 'HYPOTHESES.md'].map(f => path.join('observers', d, f)))];
export function copyPlayer(source: string, destination: string) {
  if (fs.realpathSync(source) !== path.resolve(source) || !fs.statSync(source).isDirectory()) throw new Error('来源阅读偏好不存在');
  if (fs.existsSync(destination)) throw new Error('目标阅读偏好已存在');
  const temp = destination + '.copy-' + crypto.randomUUID();
  try {
    fs.mkdirSync(temp, { recursive: true });
    for (const file of files) {
      const from = path.join(source, file), to = path.join(temp, file);
      if (!fs.existsSync(from)) continue;
      if (fs.realpathSync(from) !== path.resolve(from) || !fs.lstatSync(from).isFile()) throw new Error('偏好文件必须是普通文件');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    fs.renameSync(temp, destination);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
/** Run before any observer or review worker starts. Metadata is the durable migration marker. */
export function migratePlayers(root: string) {
  const games = path.join(root, 'games'), legacy = path.join(root, 'players');
  if (!fs.existsSync(games)) return;
  const journalPath = path.join(root, '.player-migration.json');
  const journal: Record<string, string> = fs.existsSync(journalPath) ? JSON.parse(fs.readFileSync(journalPath, 'utf8')) : {};
  const used = new Set<string>(Object.values(journal));
  for (const entry of fs.readdirSync(games, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(games, entry.name, 'game.json');
    if (!fs.existsSync(metaPath)) continue;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta.playerId) continue;
    if (meta.formatVersion !== 2 || path.basename(meta.playerId) !== meta.playerId || ['.', '..'].includes(meta.playerId)) throw new Error('旧偏好数据无法安全迁移');
    const source = path.join(legacy, meta.playerId), target = playerDirectory(root, entry.name);
    if (fs.existsSync(target) && journal[entry.name] !== meta.playerId) throw new Error('目标 player 已存在，迁移未覆盖');
    journal[entry.name] = meta.playerId;
    fs.writeFileSync(journalPath + '.tmp', JSON.stringify(journal)); fs.renameSync(journalPath + '.tmp', journalPath);
    used.add(meta.playerId);
    if (!fs.existsSync(target)) {
      if (fs.existsSync(source)) copyPlayer(source, target);
      else fs.mkdirSync(target, { recursive: true });
    }
    // Clear old queued feedback before publishing migration completion.
    const reviews = path.join(root, 'consultation-reviews.json');
    if (fs.existsSync(reviews)) {
      const rows = JSON.parse(fs.readFileSync(reviews, 'utf8'));
      for (const r of rows) if (r.gameId === entry.name) r.feedbackQueue = [];
      fs.writeFileSync(reviews + '.tmp', JSON.stringify(rows)); fs.renameSync(reviews + '.tmp', reviews);
    }
    delete meta.playerId;
    meta.playerStorageVersion = 1;
    fs.writeFileSync(metaPath + '.tmp', JSON.stringify(meta, null, 2)); fs.renameSync(metaPath + '.tmp', metaPath);
  }
  if (fs.existsSync(legacy)) {
    const remaining = fs.readdirSync(legacy);
    if (remaining.every(id => used.has(id))) fs.rmSync(legacy, { recursive: true, force: true });
    else throw new Error('players 中存在无法归属的数据，已保留原目录');
  }
  fs.rmSync(journalPath, { force: true });
}
