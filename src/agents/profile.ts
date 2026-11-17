import * as fs from 'node:fs';
import * as path from 'node:path';
import os from 'node:os';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { assertSafeIdentifier } from '../validators/identifier-safety.ts';

export interface DshProfilePaths {
  readonly rootDir: string;
  readonly personaCapsDirectory: string;
  readonly homeDir: string;
  readonly profileName: string;
  readonly profileDir: string;
  readonly workspaceDir: string;
  readonly sessionsDir: string;
  readonly storagesDir: string;
  readonly runtimePatchPath: string;
}

/**
 * Resolve DSH profile paths for Tarven (defaults to `EsTarven` under `$DSH_HOME/profiles/`).
 */
export function resolveDshProfile(projectRoot: string, env: NodeJS.ProcessEnv = process.env): DshProfilePaths {
  const rootDir = path.resolve(projectRoot);
  const rawProfileName = env.TARVEN_PROFILE || 'EsTarven';
  const profileName = assertSafeIdentifier(rawProfileName, {
    label: 'TARVEN_PROFILE',
    mode: 'path_segment',
    message: 'TARVEN_PROFILE must be a profile name, not a path',
  });
  const homeDir = resolveDshHome(undefined, env);
  const profileDir = path.join(homeDir, 'profiles', profileName);
  const rawCaps = (env.TARVEN_PERSONA_CAPS_DIR?.trim() || '../AniGamePersonaCaps').replace(
    /^~(?=\/|$)/,
    os.homedir(),
  );
  return {
    rootDir,
    personaCapsDirectory: path.resolve(rootDir, rawCaps),
    homeDir,
    profileName,
    profileDir,
    workspaceDir: path.join(profileDir, 'workspace'),
    sessionsDir: path.join(profileDir, 'sessions'),
    storagesDir: path.join(profileDir, 'storages'),
    runtimePatchPath: path.join(profileDir, 'tarven-runtime.patch.yml'),
  };
}

function writeJsonIfChanged(filename: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!fs.existsSync(filename) || fs.readFileSync(filename, 'utf-8') !== text) {
    fs.writeFileSync(filename, text, 'utf-8');
  }
}

/**
 * Materialize the `EsTarven` profile directory, linking `dsh-tarven-plugin` directly to repo root.
 */
export function setupDshProfile(paths: DshProfilePaths): void {
  const { rootDir, profileName, profileDir, workspaceDir, sessionsDir, storagesDir } = paths;
  for (const directory of [profileDir, workspaceDir, sessionsDir, storagesDir]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  const pluginRelativePath = path.relative(profileDir, rootDir).split(path.sep).join('/');
  const manifestPath = path.join(profileDir, 'package.json');
  const manifest = fs.existsSync(manifestPath)
    ? (JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>)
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
    ...((manifest.dependencies as Record<string, string> | undefined) ?? {}),
    'dsh-tarven-plugin': `link:${pluginRelativePath}`,
  };
  writeJsonIfChanged(manifestPath, manifest);

  const userPatchPath = path.join(profileDir, 'cordis.patch.yml');
  if (!fs.existsSync(userPatchPath)) {
    fs.writeFileSync(userPatchPath, '[]\n', 'utf-8');
  }

  const modulesDir = path.join(profileDir, 'node_modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const pluginLink = path.join(modulesDir, 'dsh-tarven-plugin');
  const relativeTarget = path.relative(modulesDir, rootDir);
  const existing = fs.lstatSync(pluginLink, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    if (fs.readlinkSync(pluginLink) !== relativeTarget) {
      fs.unlinkSync(pluginLink);
    }
  } else if (existing) {
    throw new Error(`Expected a plugin symlink at ${pluginLink}`);
  }
  if (!fs.lstatSync(pluginLink, { throwIfNoEntry: false })) {
    fs.symlinkSync(relativeTarget, pluginLink, 'dir');
  }

  // Keep `dsh-tarven-plugin` out of the `--patch` CLI overlay: DSH's `ConfigEditor.edit`
  // (`@deepseek-ai/dsh-config-editor`) applies `--patch` overlays AFTER `cordis.patch.yml`
  // via shallow entry `config` replacement (`target.config = value`), which would shadow and
  // reject every WebUI `SettingsForm` (`models` / `tones`) save on `dsh-tarven-plugin`.
  // `workspaceDirectory` and `personaCapsDirectory` come from `dsh-tarven-plugin`'s bundle
  // `cordis.patch.yml` (`!!js` expressions backed by `TARVEN_*` env / `profileContext`).
  writeJsonIfChanged(paths.runtimePatchPath, [
    { id: 'storage-json', config: { root: storagesDir } },
    { id: 'session-persistence-jsonl', config: { root: sessionsDir } },
    { id: 'working-directory', config: { defaultDirectory: workspaceDir } },
  ]);
}
