// What leaves the server for whom: diagnostics exports and remote sessions get
// settings without anything that may carry credentials or reveal the macOS
// account name. Local sessions keep the full values (the Settings editor
// round-trips them).

import { homedir } from 'node:os';

import type { AppSettings } from '@iphone-ai/shared';

import { redactSecrets, redactUrl } from '../core/redact.js';
import { isWindows } from '../core/windows.js';
import type { AuthSession } from './auth.js';

/** Replaces the home directory with "~" so exports do not reveal the account name. */
export function scrubText(text: string): string {
  const home = homedir();
  const scrubbed = !home ? text : isWindows ? text.replace(windowsPathPattern(home), '~') : text.split(home).join('~');
  return redactSecrets(scrubbed);
}

/** Matches a Windows folder in any letter case, with /, \ or the \\ of JSON text between its parts. */
function windowsPathPattern(folder: string): RegExp {
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Not inside a longer name: C:\Users\sam must not match C:\Users\samuel.
  return new RegExp(`${escaped.join('[\\\\/]+')}(?![\\p{L}\\p{N}_-])`, 'giu');
}

/** Settings without anything secret-like (settings never hold keys; URLs may carry credentials). */
export function exportableSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    connection: { ...settings.connection, mirroirBinaryPath: scrubText(settings.connection.mirroirBinaryPath) },
    ai: {
      ...settings.ai,
      providers: settings.ai.providers.map((p) => ({ ...p, baseUrl: p.baseUrl ? redactUrl(p.baseUrl) : null })),
    },
  };
}

/** Local sessions see settings as stored; remote sessions (and anything unauthenticated) only redacted ones. */
export function settingsForSession(settings: AppSettings, session: Pick<AuthSession, 'kind'> | null): AppSettings {
  return session && session.kind !== 'remote' ? settings : exportableSettings(settings);
}
