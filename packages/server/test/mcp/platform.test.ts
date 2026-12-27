// Which program connects to the iPhone: Mirroir on macOS, the USB bridge on
// Windows, never the other way round. The platform is simulated, so both
// halves run on every computer. No process is started and no phone is needed.

import { existsSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { silentLogger } from '../../src/core/logger.js';
import { createCoreContext, type CoreContext } from '../helpers/context.js';

let core: CoreContext | null = null;
afterEach(async () => {
  vi.doUnmock('../../src/core/windows.js');
  vi.resetModules();
  await core?.cleanup();
  core = null;
});

async function managerOn(platform: 'mac' | 'windows', mirroirBinaryPath: string) {
  vi.resetModules();
  vi.doMock('../../src/core/windows.js', async (original) => ({ ...(await original<object>()), isWindows: platform === 'windows' }));
  const { MirroirManager } = await import('../../src/mcp/mirroir-manager.js');
  core = createCoreContext();
  core.settings.update({ connection: { mirroirBinaryPath } });
  return new MirroirManager({ paths: core.paths, settings: core.settings, log: silentLogger, activity: core.activity });
}

describe('macOS', () => {
  it('uses Mirroir, never the USB bridge', async () => {
    const manager = await managerOn('mac', process.execPath); // any existing file
    expect(manager.usesUsbBridge).toBe(false);
    expect(manager.resolveBinary()).not.toMatch(/bridge/);
    expect(manager.info()).toMatchObject({ binaryPath: process.execPath });
    expect(manager.info()).not.toHaveProperty('usb');
  });

  it('reports a missing Mirroir binary without starting anything, and does not fall back to USB', async () => {
    const manager = await managerOn('mac', '/nonexistent/iphone-ai-test/mirroir');
    expect(manager.resolveBinary()).toBeNull();
    await manager.start();
    expect(manager.info()).toMatchObject({ state: 'binary_missing', pid: null });
    expect(manager.info().lastError).toContain('/nonexistent/iphone-ai-test/mirroir');
    await expect(manager.call('status')).rejects.toThrow(/not found/);
    expect(await manager.runDoctor()).toBeNull();
  });
});

describe('Windows', () => {
  it('uses the USB bridge, whatever the Mirroir path says', async () => {
    const manager = await managerOn('windows', process.execPath);
    expect(manager.usesUsbBridge).toBe(true);
    expect(manager.info().usb).toBe(true);
    expect(manager.resolveBinary()).toMatch(/bridge[\\/]main\.ts$/);
    expect(existsSync(manager.resolveBinary()!)).toBe(true);
    expect(await manager.runDoctor()).toBeNull();
  });
});
