import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  resolveDshProfile,
  setupDshProfile,
} from '../src/tarven/dsh-profile.ts';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = resolveDshProfile(root);
setupDshProfile(profile);
if (!fs.existsSync(path.join(root, 'plugins/dsh-tarven-plugin/lib/index.js')))
  throw new Error('请先运行 pnpm build');
const child = spawn(
  process.execPath,
  [
    path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    '--profile',
    profile.profileName,
    '--patch',
    profile.runtimePatchPath,
    '--no-open',
    '--port',
    process.env.PORT || '3000',
  ],
  {
    cwd: profile.workspaceDir,
    env: { ...process.env, DSH_HOME: profile.homeDir },
    stdio: 'inherit',
  },
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => child.kill(signal));
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
