// Secret storage on Windows (macOS uses the Keychain, see secrets.ts).
//
// Each secret is encrypted with the Windows Data Protection API for the signed-in
// Windows user and kept in <data>/secrets.json. The file is useless to other
// users and on other computers. Like the macOS Keychain setup, it does not
// protect against programs running as the same Windows user.

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { replaceFileSync, runPowerShell } from '../core/windows.js';
import { assertAccount, type SecretStore } from './secrets.js';

// stdin: line 1 the data, line 2 the entropy; both base64, as is the output.
const script = (method: 'Protect' | 'Unprotect') => `
[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
$data = [Convert]::FromBase64String([Console]::In.ReadLine())
$entropy = [Convert]::FromBase64String([Console]::In.ReadLine())
$out = [Security.Cryptography.ProtectedData]::${method}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($out))`;
const PROTECT = script('Protect');
const UNPROTECT = script('Unprotect');

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

export class DpapiSecretStore implements SecretStore {
  /** Writes run one after another, so two saves never overwrite each other. */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  async get(account: string): Promise<string | null> {
    assertAccount(account);
    const blob = (await this.read())?.[account];
    if (!blob) return null;
    try {
      const plain = await runPowerShell(UNPROTECT, `${blob}\n${this.entropy(account)}\n`);
      return Buffer.from(plain, 'base64').toString('utf8') || null;
    } catch {
      // Encrypted by another Windows user or on another computer, or damaged.
      return null;
    }
  }

  async set(account: string, secret: string): Promise<void> {
    assertAccount(account);
    let blob: string;
    try {
      blob = await runPowerShell(PROTECT, `${base64(secret)}\n${this.entropy(account)}\n`);
    } catch (err) {
      throw new Error(`Windows could not encrypt the key: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!blob) throw new Error('Windows could not encrypt the key: no data was returned');
    await this.update((entries) => {
      entries[account] = blob;
    });
  }

  async delete(account: string): Promise<void> {
    assertAccount(account);
    if (!(await this.has(account))) return;
    await this.update((entries) => {
      delete entries[account];
    });
  }

  async has(account: string): Promise<boolean> {
    assertAccount(account);
    return Boolean((await this.read())?.[account]);
  }

  /** Binds a blob to its account, so entries cannot be swapped inside the file. */
  private entropy(account: string): string {
    return base64(`iPhone AI:${account}`);
  }

  /** The encrypted entries by account; null when the file is damaged. */
  private async read(): Promise<Record<string, string> | null> {
    if (!existsSync(this.file)) return Object.create(null) as Record<string, string>;
    const text = await readFile(this.file, 'utf8');
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const strings = Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string');
      return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(strings));
    } catch {
      return null;
    }
  }

  private update(change: (entries: Record<string, string>) => void): Promise<void> {
    const write = this.writes.then(async () => {
      let entries = await this.read();
      if (!entries) {
        // Keep a damaged file for inspection instead of overwriting it.
        await rename(this.file, `${this.file}.damaged-${Date.now()}`);
        entries = Object.create(null) as Record<string, string>;
      }
      change(entries);
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      try {
        await writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
        replaceFileSync(tmp, this.file);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
