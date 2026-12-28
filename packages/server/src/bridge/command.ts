// How to start the USB bridge and the live picture (Windows only): the bundled
// files next to server.mjs, or their TypeScript sources during development.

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
  // Read by the bridge itself, which gets only a minimal environment.
  return script('iphone-bridge.mjs', 'main.ts', process.env.USBMUXD_SOCKET_ADDRESS ? [process.env.USBMUXD_SOCKET_ADDRESS] : []);
}

/** The live picture (stream.ts), started like the macOS capture helper. */
export function streamCommand(): BridgeCommand | null {
  return script('iphone-stream.mjs', 'stream.ts', process.env.USBMUXD_SOCKET_ADDRESS ? ['--usb', process.env.USBMUXD_SOCKET_ADDRESS] : []);
}

function script(bundle: string, sourceFile: string, extra: string[]): BridgeCommand | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundled = path.join(here, bundle);
  if (existsSync(bundled)) return { command: process.execPath, args: [bundled, ...extra], script: bundled };
  const source = path.join(here, sourceFile);
  if (path.basename(here) !== 'bridge' || !existsSync(source)) return null;
  return { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), source, ...extra], script: source };
}
