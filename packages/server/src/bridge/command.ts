// How to start the USB bridge (Windows only): the bundled file next to
// server.mjs, or its TypeScript source during development.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
