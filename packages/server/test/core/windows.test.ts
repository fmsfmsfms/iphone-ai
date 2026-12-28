// Windows-specific behaviour: data folder, encrypted key storage and path
// redaction. The parts that need Windows itself run only there.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultDataDir } from '../../src/core/paths.js';
import { replaceFileSync, runPowerShell } from '../../src/core/windows.js';
import { openWithSystem } from '../../src/http/routes/auth.js';
import { scrubText } from '../../src/http/redaction.js';
import { DpapiSecretStore } from '../../src/security/dpapi-secrets.js';
import { makeTempDir } from '../helpers/context.js';

describe('defaultDataDir', () => {
  it('uses Local AppData on Windows and Application Support on macOS', () => {
    expect(defaultDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' })).toBe('C:\\Users\\sam\\AppData\\Local\\iPhone AI');
    expect(defaultDataDir('darwin', { LOCALAPPDATA: 'ignored' })).toBe(path.join(homedir(), 'Library', 'Application Support', 'iPhone AI'));
  });
});

describe.runIf(process.platform === 'win32')('on Windows', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = makeTempDir();
    file = path.join(dir, 'data', 'secrets.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps keys encrypted on disk and reads them back, also from a new store', async () => {
    const store = new DpapiSecretStore(file);
    const secret = 'sk-test-ключ-مفتاح-"quoted" $(x)';
    expect(await store.get('provider:openai')).toBeNull();
    expect(await store.has('provider:openai')).toBe(false);
    await Promise.all([store.set('provider:openai', secret), store.set('provider:anthropic', 'second')]);

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('sk-test');
    expect(raw).not.toContain(Buffer.from(secret, 'utf8').toString('base64').slice(0, 12));
    const reopened = new DpapiSecretStore(file);
    expect(await reopened.get('provider:openai')).toBe(secret);
    expect(await reopened.get('provider:anthropic')).toBe('second');

    await reopened.delete('provider:openai');
    expect(await reopened.has('provider:openai')).toBe(false);
    expect(await reopened.has('provider:anthropic')).toBe(true);
    expect(readdirSync(path.dirname(file))).toEqual(['secrets.json']);
  });

  it('refuses a blob moved to another account', async () => {
    const store = new DpapiSecretStore(file);
    await store.set('provider:a', 'secret-a');
    const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    writeFileSync(file, JSON.stringify({ 'provider:b': entries['provider:a'] }));
    expect(await store.get('provider:b')).toBeNull();
  });

  it('sets a damaged file aside instead of failing or overwriting it', async () => {
    const store = new DpapiSecretStore(file);
    await store.set('provider:a', 'one');
    writeFileSync(file, '{"provider:a": ');
    expect(await store.has('provider:a')).toBe(false);
    await store.set('provider:b', 'two');
    expect(await store.get('provider:b')).toBe('two');
    expect(readdirSync(path.dirname(file)).some((name) => name.startsWith('secrets.json.damaged-'))).toBe(true);
  });

  it('rejects invalid account names without touching the disk', async () => {
    const store = new DpapiSecretStore(file);
    await expect(store.set('bad name', 'x')).rejects.toThrow(/Invalid keychain account name/);
    expect(existsSync(file)).toBe(false);
  });

  it('replaces a file that another program is reading for a moment', async () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'old');
    writeFileSync(`${file}.tmp`, 'new');
    const hold = "const fd = fs.openSync(process.argv[1]); console.log('open'); setTimeout(() => fs.closeSync(fd), 100)";
    const reader = spawn(process.execPath, ['-e', hold, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(reader.stdout, 'data');
    replaceFileSync(`${file}.tmp`, file);
    expect(readFileSync(file, 'utf8')).toBe('new');
    if (reader.exitCode === null) await once(reader, 'exit');
  });

  it('gives up on a file that stays open, and keeps its contents', () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'old');
    writeFileSync(`${file}.tmp`, 'new');
    const fd = openSync(file, 'r');
    try {
      expect(() => replaceFileSync(`${file}.tmp`, file)).toThrow(/EPERM|EACCES|EBUSY/);
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(file, 'utf8')).toBe('old');
  });

  it('reports a failing PowerShell script', async () => {
    await expect(runPowerShell("throw 'broken'", '')).rejects.toThrow(/broken/);
  });

  it('hides the account name in every spelling of the home folder', () => {
    const home = homedir();
    const spellings = [home, home.toUpperCase(), home.replaceAll('\\', '/'), JSON.stringify(home).slice(1, -1)];
    for (const spelling of spellings) expect(scrubText(`at ${spelling}\\x`)).toBe('at ~\\x');
    // Another account whose name merely starts the same is not the home folder.
    expect(scrubText(`${home}-other\\x`)).toBe(`${home}-other\\x`);
  });

  it('opens web addresses only', async () => {
    expect(await openWithSystem('x-apple.systempreferences:com.apple.preference.security')).toBe(false);
    expect(await openWithSystem('C:\\Windows\\System32\\calc.exe')).toBe(false);
  });
});
