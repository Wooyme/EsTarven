import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { resolveDshProfile, setupDshProfile } from '../src/agents/profile.ts';
import { buildPlugin } from './build-plugin.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await buildPlugin(root);

const profile = resolveDshProfile(root);
setupDshProfile(profile);

const child = spawn(
  process.execPath,
  [
    path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    '--profile',
    profile.profileName,
    '--patch',
    profile.runtimePatchPath,
    '--no-open',
    '--host',
    process.env.HOST || '127.0.0.1',
    '--port',
    process.env.PORT || '3000',
  ],
  {
    cwd: profile.workspaceDir,
    env: {
      ...process.env,
      DSH_HOME: profile.homeDir,
      TAVERN_WORKSPACE_DIR: profile.workspaceDir,
      TAVERN_PERSONA_CAPS_DIR: profile.personaCapsDirectory,
    },
    stdio: 'inherit',
  },
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => child.kill(signal));
}

child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
