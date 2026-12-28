// Windows-only helpers. Nothing here changes what macOS does.
//
// Windows' own tools replace the macOS command-line tools the backend uses
// (security, sips, open), so no native Node modules are needed. Programs are
// started by absolute path and secrets only ever travel over stdin.

import { spawn } from 'node:child_process';
import { renameSync } from 'node:fs';
import path from 'node:path';

export const isWindows = process.platform === 'win32';

/** Waits between attempts to replace a file (about 300 ms in total). */
const REPLACE_RETRY_MS = [5, 10, 20, 40, 75, 150];

/**
 * Renames `tmp` over `file`. Windows refuses while another program has the file
 * open, even just to read it (a virus scan, our own iPhone bridge), so a refusal
 * is retried briefly there. On macOS this is one plain rename.
 */
export function replaceFileSync(tmp: string, file: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      const wait = REPLACE_RETRY_MS[attempt];
      if (!isWindows || wait === undefined || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** Absolute path of a program in the Windows system folder (never looked up on PATH). */
export function windowsSystemPath(...parts: string[]): string {
  return path.win32.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', ...parts);
}

/** The given variables from our own environment (names are case-insensitive on Windows). */
export function pickEnv(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** What a Windows program needs to find the system folder and the user's profile. */
export const WINDOWS_BASE_ENV = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'USERPROFILE',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'TEMP',
  'TMP',
] as const;

/**
 * Runs a fixed script in Windows PowerShell and returns its stdout. The script
 * must be a constant: data goes through `input` (stdin), never into the script
 * or the argument list, where other processes could read it.
 */
export function runPowerShell(script: string, input: string, timeoutMs = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      windowsSystemPath('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: timeoutMs, env: pickEnv(WINDOWS_BASE_ENV) },
    );
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => stdout.push(d));
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8').trim());
      else reject(new Error(stderr.trim().split('\n')[0]?.trim() || `PowerShell ended with ${code ?? 'a timeout'}`));
    });
    // A script that fails early closes stdin; its exit code reports the error.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}
