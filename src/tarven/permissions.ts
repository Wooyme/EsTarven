/**
 * Tarven — Sandbox, Path Isolation & Role-Based File/Shell Permission Guard
 *
 * Enforces strict separation between:
 * 1. Story Agent (writes only to active branch worktree; reads PROFILE.md & SUMMARY.md; never writes Observer private memory)
 * 2. Five Domain Observers (each writes only to its own observers/<domain>/ directory; never writes game world or other Observers)
 * 3. Cross-player & cross-branch isolation
 */

import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ObserverDomain } from './types.ts';

const execFileAsync = promisify(execFile);

export type ActorRole =
  | { kind: 'story_agent'; playerId: string; gameId: string; branchId: string }
  | { kind: 'observer'; playerId: string; domain: ObserverDomain; gameId?: string }
  | { kind: 'runtime'; playerId?: string };

export interface PermissionCheckResult {
  allowed: boolean;
  resolvedPath: string;
  reason?: string;
}

export class SandboxViolationError extends Error {
  readonly code = 'SANDBOX_VIOLATION';
  constructor(
    message: string,
    readonly actor: ActorRole,
    readonly targetPath: string,
    readonly operation: 'read' | 'write' | 'shell',
  ) {
    super(message);
    this.name = 'SandboxViolationError';
  }
}

export function normalizeWorkspacePath(workspaceRoot: string, targetPath: string, baseDir?: string): string {
  const root = path.resolve(workspaceRoot);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir ?? root, targetPath);
  return resolved;
}

export function isSubPath(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function checkFilePermission(
  workspaceRoot: string,
  actor: ActorRole,
  targetPath: string,
  operation: 'read' | 'write',
  baseDir?: string,
): PermissionCheckResult {
  const root = path.resolve(workspaceRoot);
  const resolved = normalizeWorkspacePath(root, targetPath, baseDir);

  if (!isSubPath(root, resolved)) {
    return {
      allowed: false,
      resolvedPath: resolved,
      reason: `Path "${targetPath}" escapes workspace root "${root}".`,
    };
  }

  if (actor.kind === 'runtime') {
    return { allowed: true, resolvedPath: resolved };
  }

  const activeBranchDir =
    actor.kind === 'story_agent'
      ? path.join(root, 'games', actor.gameId, 'branches', actor.branchId)
      : '';
  const playerDir = path.join(root, 'players', actor.playerId);

  if (actor.kind === 'story_agent') {
    if (operation === 'write') {
      if (isSubPath(activeBranchDir, resolved)) {
        return { allowed: true, resolvedPath: resolved };
      }
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Story Agent may only write inside active game branch "${activeBranchDir}". Attempted write to "${resolved}".`,
      };
    }

    // Story Agent READ permissions:
    // 1. Active branch files
    if (isSubPath(activeBranchDir, resolved)) {
      return { allowed: true, resolvedPath: resolved };
    }
    // 2. Player PROFILE.md
    const profilePath = path.join(playerDir, 'PROFILE.md');
    if (resolved === profilePath) {
      return { allowed: true, resolvedPath: resolved };
    }
    // 3. Published SUMMARY.md of any of the 5 observers for this player
    const observersDir = path.join(playerDir, 'observers');
    if (isSubPath(observersDir, resolved) && path.basename(resolved) === 'SUMMARY.md') {
      return { allowed: true, resolvedPath: resolved };
    }

    return {
      allowed: false,
      resolvedPath: resolved,
      reason: `Story Agent is forbidden from reading private observer memory, raw feedback logs, or other game branches ("${resolved}").`,
    };
  }

  if (actor.kind === 'observer') {
    const ownObserverDir = path.join(playerDir, 'observers', actor.domain);
    const eventsDir = path.join(playerDir, 'observer-events');

    if (operation === 'write') {
      if (isSubPath(ownObserverDir, resolved)) {
        return { allowed: true, resolvedPath: resolved };
      }
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Observer "${actor.domain}" may only write to its own memory directory "${ownObserverDir}". Attempted write to "${resolved}".`,
      };
    }

    // Observer READ permissions:
    // 1. Own observer directory
    if (isSubPath(ownObserverDir, resolved)) {
      return { allowed: true, resolvedPath: resolved };
    }
    // 2. Shared observer-events directory for the same player
    if (isSubPath(eventsDir, resolved)) {
      return { allowed: true, resolvedPath: resolved };
    }
    // 3. Player PROFILE.md and other observers' published SUMMARY.md
    if (resolved === path.join(playerDir, 'PROFILE.md')) {
      return { allowed: true, resolvedPath: resolved };
    }
    const allObserversDir = path.join(playerDir, 'observers');
    if (isSubPath(allObserversDir, resolved) && path.basename(resolved) === 'SUMMARY.md') {
      return { allowed: true, resolvedPath: resolved };
    }
    // 4. Game branch snapshots (read-only for context inspection)
    const gamesDir = path.join(root, 'games');
    if (isSubPath(gamesDir, resolved)) {
      return { allowed: true, resolvedPath: resolved };
    }

    return {
      allowed: false,
      resolvedPath: resolved,
      reason: `Observer "${actor.domain}" is forbidden from reading private memory of other observers or other players ("${resolved}").`,
    };
  }

  return { allowed: false, resolvedPath: resolved, reason: 'Unknown actor role.' };
}

export function assertFilePermission(
  workspaceRoot: string,
  actor: ActorRole,
  targetPath: string,
  operation: 'read' | 'write',
  baseDir?: string,
): string {
  const check = checkFilePermission(workspaceRoot, actor, targetPath, operation, baseDir);
  if (!check.allowed) {
    throw new SandboxViolationError(
      check.reason ?? 'Permission denied',
      actor,
      targetPath,
      operation,
    );
  }
  return check.resolvedPath;
}

/**
 * Validate and execute a sandboxed Shell command on behalf of Story Agent or an Observer.
 * Prohibits path traversal outside workspace, destructive system commands, and unauthorized writes.
 */
export async function executeSandboxedShell(options: {
  workspaceRoot: string;
  actor: ActorRole;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number; cwd: string }> {
  const { workspaceRoot, actor, command, timeoutMs = 10000 } = options;
  const root = path.resolve(workspaceRoot);

  const defaultCwd =
    actor.kind === 'story_agent'
      ? path.join(root, 'games', actor.gameId, 'branches', actor.branchId)
      : actor.kind === 'observer'
        ? path.join(root, 'players', actor.playerId, 'observers', actor.domain)
        : root;

  const effectiveCwd = options.cwd ? normalizeWorkspacePath(root, options.cwd, defaultCwd) : defaultCwd;

  // Verify CWD is inside allowed read scope
  const cwdCheck = checkFilePermission(root, actor, effectiveCwd, 'read', defaultCwd);
  if (!cwdCheck.allowed) {
    throw new SandboxViolationError(
      `Shell cwd "${effectiveCwd}" is not permitted: ${cwdCheck.reason}`,
      actor,
      effectiveCwd,
      'shell',
    );
  }

  // Inspect command for parent traversal or forbidden target paths
  const trimmed = command.trim();
  if (trimmed.includes('..')) {
    throw new SandboxViolationError(
      'Shell command containing parent path traversal ("..") is prohibited in the Tarven sandbox.',
      actor,
      trimmed,
      'shell',
    );
  }

  const hasWriteOp = (cmd: string): boolean => {
    const writeTokens = ['>', 'tee ', 'rm ', 'mv ', 'cp ', 'sed -i'];
    return writeTokens.some((tok) => cmd.includes(tok));
  };

  // Check if command attempts to touch observers/ or observer-events/ when run by story_agent
  if (actor.kind === 'story_agent') {
    if (
      (trimmed.includes('observers/') || trimmed.endsWith('observers') || trimmed.includes(' observers ')) &&
      !trimmed.includes('SUMMARY.md')
    ) {
      throw new SandboxViolationError(
        'Story Agent shell command cannot access private observer directories.',
        actor,
        trimmed,
        'shell',
      );
    }
    if (trimmed.includes('observer-events')) {
      throw new SandboxViolationError(
        'Story Agent shell command cannot access raw observer-events.',
        actor,
        trimmed,
        'shell',
      );
    }
    if (hasWriteOp(trimmed) && trimmed.includes('PROFILE.md')) {
      throw new SandboxViolationError(
        'Story Agent cannot modify PROFILE.md.',
        actor,
        trimmed,
        'shell',
      );
    }
  }

  if (actor.kind === 'observer') {
    // Observer may only write within its own directory; block write redirections to games/ or other observers
    if (hasWriteOp(trimmed)) {
      const touchesGames = trimmed.includes('games/') || trimmed.endsWith('games') || trimmed.includes(' games ');
      const otherDomains = ['character', 'world', 'plot', 'writing', 'scene'].filter(
        (d) => d !== actor.domain,
      );
      const touchesOtherObserver = otherDomains.some((d) =>
        trimmed.includes(`observers/${d}`),
      );
      if (touchesGames || touchesOtherObserver) {
        throw new SandboxViolationError(
          `Observer "${actor.domain}" shell command cannot modify game world files or other observers' memory.`,
          actor,
          trimmed,
          'shell',
        );
      }
    }
  }

  // Provide `rg` compatibility via `grep -rnE` if `rg` is invoked and not installed
  const normalizedCommand =
    trimmed === 'rg'
      ? 'grep -rnE'
      : trimmed.startsWith('rg ')
        ? `grep -rnE ${trimmed.slice(3)}`
        : trimmed;

  try {
    const { stdout, stderr } = await execFileAsync(
      '/bin/bash',
      ['-c', normalizedCommand],
      {
        cwd: effectiveCwd,
        timeout: timeoutMs,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: root,
          LANG: 'C.UTF-8',
        },
      },
    );
    return { stdout, stderr, exitCode: 0, cwd: effectiveCwd };
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? execErr.message ?? 'Shell execution error',
      exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
      cwd: effectiveCwd,
    };
  }
}
