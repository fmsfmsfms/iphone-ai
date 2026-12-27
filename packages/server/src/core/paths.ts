// Filesystem locations used by the backend.
//
// Production: ~/Library/Application Support/iPhone AI (Windows: %LOCALAPPDATA%\iPhone AI)
// Development: <repo>/.data (Windows: %LOCALAPPDATA%\iPhone AI Dev), or IPHONE_AI_DATA_DIR
//
// Mirroir is always launched with `cwd = mirroirWorkspace`, so the
// project-local `.mirroir-mcp/permissions.json` written there applies to it
// and the user's global ~/.mirroir-mcp configuration is never modified.

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface AppPaths {
  dataDir: string;
  dbFile: string;
  logsDir: string;
  logFile: string;
  screenshotsDir: string;
  exportsDir: string;
  /** Encrypted API keys on Windows (macOS keeps them in the Keychain). */
  secretsFile: string;
  mirroirWorkspace: string;
  mirroirConfigDir: string;
  mirroirPermissionsFile: string;
  mirroirSettingsFile: string;
  mirroirSkillsDir: string;
  /** Directory containing the built web UI, if present. */
  webDistDir: string | null;
}

/** Where the app keeps its data unless IPHONE_AI_DATA_DIR says otherwise. */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') {
    // Local, not Roaming: the keys are encrypted for this computer only.
    return path.win32.join(env.LOCALAPPDATA ?? path.win32.join(homedir(), 'AppData', 'Local'), 'iPhone AI');
  }
  return path.join(homedir(), 'Library', 'Application Support', 'iPhone AI');
}

export function resolveAppPaths(options: { dataDir?: string; webDistDir?: string | null } = {}): AppPaths {
  const dataDir = options.dataDir ?? process.env.IPHONE_AI_DATA_DIR ?? defaultDataDir();
  const logsDir = path.join(dataDir, 'logs');
  const mirroirWorkspace = path.join(dataDir, 'mirroir-workspace');
  const mirroirConfigDir = path.join(mirroirWorkspace, '.mirroir-mcp');
  return {
    dataDir,
    dbFile: path.join(dataDir, 'iphone-ai.sqlite'),
    logsDir,
    logFile: path.join(logsDir, 'iphone-ai.log'),
    screenshotsDir: path.join(dataDir, 'screenshots'),
    exportsDir: path.join(dataDir, 'exports'),
    secretsFile: path.join(dataDir, 'secrets.json'),
    mirroirWorkspace,
    mirroirConfigDir,
    mirroirPermissionsFile: path.join(mirroirConfigDir, 'permissions.json'),
    mirroirSettingsFile: path.join(mirroirConfigDir, 'settings.json'),
    mirroirSkillsDir: path.join(mirroirConfigDir, 'skills', 'iphone-ai'),
    webDistDir: options.webDistDir ?? process.env.IPHONE_AI_WEB_DIST ?? null,
  };
}

/**
 * Creates every directory with owner-only permissions (data may include
 * screenshots). Windows ignores the mode: the user's profile folder is already
 * closed to other users.
 */
export function ensureAppDirectories(paths: AppPaths): void {
  for (const dir of [
    paths.dataDir,
    paths.logsDir,
    paths.screenshotsDir,
    paths.exportsDir,
    paths.mirroirWorkspace,
    paths.mirroirConfigDir,
    paths.mirroirSkillsDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
