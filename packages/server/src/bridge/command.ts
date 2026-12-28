// How to start the USB bridge (Windows only): the bundled file next to
// server.mjs, or its TypeScript source during development. Also decides whether
// the bridge may send input at all.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_USBMUX_PORT, usbmuxPort } from './usb.js';

/**
 * Taps, swipes and typing on a REAL iPhone over USB: off. A first short
 * test worked (docs/TESTING.md); open it only when the owner asks for it. Not a
 * setting on purpose.
 */
const REAL_IPHONE_INPUT = false;

/**
 * Whether the bridge may send input through this USB service. Apple's own
 * service (a real iPhone) is view only; another address is the simulated iPhone.
 * Checked by the app and again by the bridge process.
 */
export function usbInputAllowed(address: string | undefined): boolean {
  try {
    return REAL_IPHONE_INPUT || usbmuxPort(address) !== DEFAULT_USBMUX_PORT;
  } catch {
    return false;
  }
}

export interface BridgeCommand {
  command: string;
  args: string[];
  /** The bridge's own file, for diagnostics. */
  script: string;
}

export function bridgeCommand(): BridgeCommand | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Read by the bridge itself, which gets only a minimal environment.
  const usbService = process.env.USBMUXD_SOCKET_ADDRESS ? [process.env.USBMUXD_SOCKET_ADDRESS] : [];
  const bundled = path.join(here, 'iphone-bridge.mjs');
  if (existsSync(bundled)) return { command: process.execPath, args: [bundled, ...usbService], script: bundled };
  const source = path.join(here, 'main.ts');
  if (path.basename(here) !== 'bridge' || !existsSync(source)) return null;
  return { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), source, ...usbService], script: source };
}
