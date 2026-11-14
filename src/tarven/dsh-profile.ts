import * as fs from 'node:fs';
import * as path from 'node:path';
import os from 'node:os';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';

export function resolveDshProfile(projectRoot: string, env: NodeJS.ProcessEnv = process.env) {
  const rootDir = path.resolve(projectRoot);
  const profileName = env.TARVEN_PROFILE || 'EsTarven';
  if (profileName === '.' || profileName === '..' || /[/\\\0]/.test(profileName)) {
    throw new Error('TARVEN_PROFILE must be a profile name, not a path');
  }
  const homeDir = resolveDshHome(undefined, env);
  const profileDir = path.join(homeDir, 'profiles', profileName);
  return {
    rootDir,
    personaCapsDirectory: path.resolve(rootDir, (env.TARVEN_PERSONA_CAPS_DIR?.trim() || '../AniGamePersonaCaps').replace(/^~(?=\/|$)/, os.homedir())),
    homeDir,
    profileName,
    profileDir,
    workspaceDir: path.join(profileDir, 'workspace'),
    sessionsDir: path.join(profileDir, 'sessions'),
    storagesDir: path.join(profileDir, 'storages'),
    runtimePatchPath: path.join(profileDir, 'tarven-runtime.patch.yml'),
  };
}

export type DshProfilePaths = ReturnType<typeof resolveDshProfile>;

function writeIfChanged(filename: string, value: unknown): void {
  const text = JSON.stringify(value, null, 2) + '\n';
  if (!fs.existsSync(filename) || fs.readFileSync(filename, 'utf-8') !== text) {
    fs.writeFileSync(filename, text, 'utf-8');
  }
}

/** Prepare only this profile; legacy shared stories and sessions are never imported. */
export function setupDshProfile(paths: DshProfilePaths): void {
  const { rootDir, profileName, profileDir, workspaceDir, sessionsDir, storagesDir } = paths;
  for (const directory of [profileDir, workspaceDir, sessionsDir, storagesDir]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  const pluginSrc = path.join(rootDir, 'plugins', 'dsh-tarven-plugin');
  const pluginRelativePath = path.relative(profileDir, pluginSrc).split(path.sep).join('/');
  const manifestPath = path.join(profileDir, 'package.json');
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    : {
        name: `dsh-profile-${profileName}`,
        private: true,
        version: '1.0.0',
        type: 'module',
        packageManager: 'pnpm@12.16.1',
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-tarven-plugin'],
          },
        },
      };
  manifest.dependencies = {
    ...manifest.dependencies,
    'dsh-tarven-plugin': `link:${pluginRelativePath}`,
  };
  writeIfChanged(manifestPath, manifest);

  const userPatchPath = path.join(profileDir, 'cordis.patch.yml');
  if (!fs.existsSync(userPatchPath)) fs.writeFileSync(userPatchPath, '[]\n', 'utf-8');

  const modulesDir = path.join(profileDir, 'node_modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const pluginLink = path.join(modulesDir, 'dsh-tarven-plugin');
  const relativeTarget = path.relative(modulesDir, pluginSrc);
  // lstat also sees dangling links copied from another machine.
  const existing = fs.lstatSync(pluginLink, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    if (fs.readlinkSync(pluginLink) !== relativeTarget) fs.unlinkSync(pluginLink);
  } else if (existing) {
    throw new Error(`Expected a plugin symlink at ${pluginLink}`);
  }
  if (!fs.lstatSync(pluginLink, { throwIfNoEntry: false })) {
    fs.symlinkSync(relativeTarget, pluginLink, 'dir');
  }

  // JSON is valid YAML. Regenerate deployment paths on launch, leaving the user's patch alone.
  writeIfChanged(paths.runtimePatchPath, [
    { id: 'storage-json', config: { root: storagesDir } },
    { id: 'session-persistence-jsonl', config: { root: sessionsDir } },
    { id: 'working-directory', config: { defaultDirectory: workspaceDir } },
    { id: 'dsh-tarven-plugin', config: { workspaceDirectory: workspaceDir, personaCapsDirectory: paths.personaCapsDirectory } },
  ]);
}
