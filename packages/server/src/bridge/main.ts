// iPhone AI's USB bridge — WINDOWS ONLY, VIEW ONLY.
//
// Windows has no iPhone Mirroring, so this small MCP server stands where
// Mirroir stands on the Mac: same tool names, same text formats, spoken over
// stdio with MirroirManager. macOS never runs it.
//
// It offers the read-only tools below and nothing else. There is no input tool
// here, whatever the permission file or the control mode says, and the code
// that talks to the phone can only read (screen-reader.ts).
//
// It exits when its stdin closes and, at once, on STOP_NOTIFICATION. Screen
// contents are never logged.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { APP_VERSION } from '@iphone-ai/shared';

import { STOP_NOTIFICATION } from '../mcp/stop-notification.js';
import { describeSource } from './describe.js';
import { ScreenReader, ScreenReaderError, type ScreenSize } from './screen-reader.js';
import { UsbError, UsbMux, usbmuxPort, type IPhoneInfo, type UsbDevice } from './usb.js';

/** `status` runs every 2 s and the app gives it 10 s; it must fail before that. */
const STATUS_TIMEOUT_MS = 7000;
/** The app allows 20 s and more for a screenshot. */
const READ_TIMEOUT_MS = 15000;
/**
 * describe_screen as a whole; the app allows 30 s. iOS decides for every element
 * whether it is visible, about 8 ms each: 8.5 s for the ~1000 elements of a real
 * Home Screen. Leaving that out takes 1 s, but then texts of hidden windows are
 * listed as if they were on screen.
 */
const DESCRIBE_TIMEOUT_MS = 27000;
const DEFAULT_SETTLE_MS = 1000;
const MAX_SETTLE_MS = 5000;

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult {
  content: Content[];
  isError: boolean;
}

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: false });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** Why there is no picture. `state` starts the status text and is what parseStatus reads. */
class NotConnected extends Error {
  constructor(
    readonly state: 'Not running' | 'No window',
    message: string,
  ) {
    super(message);
  }
}

interface Phone extends IPhoneInfo {
  device: UsbDevice;
}

const usb = new UsbMux(usbmuxPort(process.argv[2]));
const reader = new ScreenReader(usb);
/** Model and version per plugged-in device (the id changes on every reconnect). Null: not an iPhone. */
const known = new Map<number, IPhoneInfo | null>();

/** The one iPhone on the cable. With several, none is chosen: showing the wrong phone would be worse. */
async function findPhone(): Promise<Phone> {
  const devices = await usb.listDevices();
  for (const id of known.keys()) if (!devices.some((d) => d.id === id)) known.delete(id);
  const phones: Phone[] = [];
  let silent = false;
  for (const device of devices) {
    let info = known.get(device.id);
    if (info === undefined) {
      try {
        info = await usb.deviceInfo(device);
        known.set(device.id, info);
      } catch (err) {
        if (!(err instanceof UsbError)) throw err;
        silent = true;
        continue;
      }
    }
    if (info) phones.push({ ...info, device });
  }
  if (phones.length > 1 || (phones.length === 1 && silent)) {
    throw new NotConnected('Not running', 'more than one device is connected by USB. Leave only the iPhone you want to use plugged in.');
  }
  if (phones[0]) return phones[0];
  throw new NotConnected(
    'Not running',
    silent
      ? 'the iPhone on the USB cable does not answer. Unlock it, tap Trust, and plug it in again.'
      : 'no iPhone is connected by USB. Plug it in, unlock it and tap Trust.',
  );
}

const describePhone = (p: IPhoneInfo) => `${p.productType}, iOS ${p.iosVersion}`;

/** Turns a failure into a NotConnected that says what to do; rethrows bugs. */
function explain(err: unknown): NotConnected {
  if (err instanceof NotConnected) return err;
  if (err instanceof ScreenReaderError) {
    return new NotConnected(
      'No window',
      err.code === 'not_running'
        ? 'the iPhone is connected by USB, but WebDriverAgent is not running on it, so its screen cannot be read.'
        : err.message,
    );
  }
  if (err instanceof UsbError) {
    return new NotConnected(
      'Not running',
      err.code === 'service_missing'
        ? "Apple's USB service was not found. Install the “Apple Devices” app from the Microsoft Store, open it once, then plug the iPhone in again."
        : err.message,
    );
  }
  throw err;
}

async function connected(): Promise<{ phone: Phone; size: ScreenSize }> {
  const phone = await findPhone();
  return { phone, size: await reader.size(phone.device, STATUS_TIMEOUT_MS) };
}

/** Repeats the capture until two in a row are the same or the time is up. */
async function settledScreenshot(device: UsbDevice, settleMs: number): Promise<string> {
  const until = Date.now() + settleMs;
  let image = await reader.screenshot(device, READ_TIMEOUT_MS);
  while (Date.now() < until) {
    const next = await reader.screenshot(device, READ_TIMEOUT_MS);
    if (next === image) break;
    image = next;
  }
  return image;
}

const imageBlock = (data: string): Content => ({ type: 'image', data, mimeType: 'image/png' });

const TOOLS: Record<string, { description: string; properties?: Record<string, unknown>; run: (args: Record<string, unknown>) => Promise<ToolResult> }> = {
  status: {
    description: 'Whether an iPhone is connected by USB and its screen can be read.',
    run: async () => {
      try {
        const { phone, size } = await connected();
        return ok(`Connected — mirroring active (window: ${size.width}x${size.height}, pos=(0,0), ${size.orientation}) — ${describePhone(phone)}, USB, view only`);
      } catch (err) {
        const reason = explain(err);
        return ok(`${reason.state} — ${reason.message}`);
      }
    },
  },
  get_orientation: {
    description: 'Orientation and size of the iPhone screen.',
    run: async () => {
      const { size } = await connected();
      return ok(`Orientation: ${size.orientation} (window: ${size.width}x${size.height})`);
    },
  },
  list_targets: {
    description: 'The connected iPhone.',
    run: async () => {
      try {
        const { size } = await connected();
        return ok(`- iphone (active): connected (${size.width}x${size.height}) []`);
      } catch (err) {
        return ok(`- iphone (active): ${explain(err).state === 'No window' ? 'noWindow' : 'notRunning'} (no window) []`);
      }
    },
  },
  check_health: {
    description: 'Checks the USB connection step by step.',
    run: async () => {
      const lines: string[] = [];
      try {
        const phone = await findPhone();
        lines.push(`[ok] iPhone connected by USB (${describePhone(phone)})`);
        const size = await reader.size(phone.device, STATUS_TIMEOUT_MS);
        lines.push(`[ok] WebDriverAgent is running (screen: ${size.width}x${size.height})`);
        const started = Date.now();
        await reader.screenshot(phone.device, READ_TIMEOUT_MS);
        lines.push(`[ok] Screen capture working (${Date.now() - started} ms)`);
      } catch (err) {
        lines.push(`[FAIL] ${explain(err).message}`);
      }
      const passed = lines.every((l) => l.startsWith('[ok]'));
      return ok(`${passed ? 'All checks passed' : 'Issues detected'}\n\n${lines.join('\n')}`);
    },
  },
  screenshot: {
    description: 'The iPhone screen as a PNG image.',
    properties: { settle_ms: { type: 'integer', description: 'How long to wait for two identical frames in a row, in milliseconds. 0 returns the first frame.' } },
    run: async (args) => {
      const settle = typeof args.settle_ms === 'number' ? Math.min(Math.max(0, args.settle_ms), MAX_SETTLE_MS) : DEFAULT_SETTLE_MS;
      const phone = await findPhone();
      return { content: [imageBlock(await settledScreenshot(phone.device, settle))], isError: false };
    },
  },
  describe_screen: {
    description: 'The texts on the iPhone screen with their positions in points, and a screenshot.',
    properties: { omit_screenshot: { type: 'boolean', description: 'Leave out the screenshot (default: false).' } },
    run: async (args) => {
      const deadline = Date.now() + DESCRIBE_TIMEOUT_MS;
      const left = () => Math.max(1000, deadline - Date.now());
      const { phone, size } = await connected();
      const content: Content[] = [{ type: 'text', text: describeSource(await reader.source(phone.device, left()), size) }];
      if (args.omit_screenshot !== true) content.push(imageBlock(await reader.screenshot(phone.device, left())));
      return { content, isError: false };
    },
  },
};

const server = new Server({ name: 'iphone-ai-usb-bridge', version: APP_VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: { type: 'object' as const, properties: t.properties ?? {} },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<{ content: Content[]; isError: boolean }> => {
  const { name } = request.params;
  if (!Object.hasOwn(TOOLS, name)) {
    return fail(`"${name}" is not available: the USB connection on Windows is view only, so nothing was sent to the iPhone.`);
  }
  try {
    return await TOOLS[name]!.run(request.params.arguments ?? {});
  } catch (err) {
    const reason = explain(err);
    return fail(`${reason.message.charAt(0).toUpperCase()}${reason.message.slice(1)}`);
  }
});

server.fallbackNotificationHandler = async ({ method }) => {
  if (method === STOP_NOTIFICATION) process.exit(143);
};
process.stdin.on('end', () => process.exit(0));

await server.connect(new StdioServerTransport());
