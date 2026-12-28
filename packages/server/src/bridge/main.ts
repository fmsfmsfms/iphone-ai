// iPhone AI's USB bridge — WINDOWS ONLY.
//
// Windows has no iPhone Mirroring, so this small MCP server stands where
// Mirroir stands on the Mac: same tool names, same text formats, spoken over
// stdio with MirroirManager. macOS never runs it.
//
// Input tools exist only as far as the app's permission file in the working
// directory allows them, read once at startup like Mirroir does. No file, or one
// that cannot be read, means no input. A tool that is not offered is refused when called.
//
// It exits when its stdin closes and, at once, on STOP_NOTIFICATION; a gesture
// already on the phone ends by itself (screen-input.ts). Screen contents and
// typed text are never logged.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { APP_VERSION, MIRROIR_FLICK_SPEED_PT_PER_S, RECENT_STATUS_MS } from '@iphone-ai/shared';

import { STOP_NOTIFICATION } from '../mcp/stop-notification.js';
import { checkLaunchName } from '../policy/engine.js';
import { BLOCKED, controlOverOwnTunnel } from './coredevice/control.js';
import { describeSource } from './describe.js';
import { InputError, ScreenInput, typeable, type Point, type TouchStep } from './screen-input.js';
import { isCutOff, ScreenReader, type ScreenSize } from './screen-reader.js';
import { UsbError, UsbMux, usbmuxPort, type IPhoneInfo, type UsbDevice } from './usb.js';
import { WdaError } from './wda.js';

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
const input = new ScreenInput(usb);
const permissions = readPermissions();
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
  if (err instanceof WdaError) {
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

let lastSize: { deviceId: number; size: ScreenSize; at: number } | null = null;

async function connected(): Promise<{ phone: Phone; size: ScreenSize }> {
  const phone = await findPhone();
  const size = await reader.size(phone.device, STATUS_TIMEOUT_MS);
  lastSize = { deviceId: phone.device.id, size, at: Date.now() };
  return { phone, size };
}

/**
 * Like connected(), for input: a size read moments ago (the app asks for the
 * status every 2 s) is good enough if the screen has not been turned since,
 * which costs a few ms to find out instead of 0.1 s.
 */
async function connectedForInput(): Promise<{ phone: Phone; size: ScreenSize }> {
  const recent = lastSize;
  if (!recent || Date.now() - recent.at > RECENT_STATUS_MS) return connected();
  const phone = await findPhone();
  if (phone.device.id !== recent.deviceId) return connected();
  if ((await reader.isLandscape(phone.device, STATUS_TIMEOUT_MS)) !== (recent.size.orientation === 'landscape')) {
    lastSize = null;
    throw new InputError('The iPhone was turned just now. Nothing was sent.');
  }
  return { phone, size: recent.size };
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

interface Tool {
  description: string;
  properties?: Record<string, unknown>;
  required?: string[];
  run: (args: Record<string, unknown>) => Promise<ToolResult>;
}

const READ_TOOLS: Record<string, Tool> = {
  status: {
    description: 'Whether an iPhone is connected by USB and its screen can be read.',
    run: async () => {
      try {
        const { phone, size } = await connected();
        return ok(`Connected — mirroring active (window: ${size.width}x${size.height}, pos=(0,0), ${size.orientation}) — ${describePhone(phone)}, USB`);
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
      await input.readEverything(phone.device, deadline);
      let root = await reader.source(phone.device, left());
      if (isCutOff(root)) {
        await input.restoreDepth(phone.device, deadline);
        root = await reader.source(phone.device, left());
      }
      const content: Content[] = [{ type: 'text', text: describeSource(root, size) }];
      if (args.omit_screenshot !== true) content.push(imageBlock(await reader.screenshot(phone.device, left())));
      return { content, isError: false };
    },
  },
};

// ───────────────────────────── input ─────────────────────────────

/** The parts of the permission file (mcp/workspace.ts) that concern the bridge. */
function readPermissions(): { allow: string[]; blockedApps: string[] } {
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  try {
    const file = JSON.parse(readFileSync(path.join(process.cwd(), '.mirroir-mcp', 'permissions.json'), 'utf8')) as Record<string, unknown>;
    const deny = strings(file.deny);
    return { allow: strings(file.allow).filter((tool) => !deny.includes(tool)), blockedApps: strings(file.blockedApps) };
  } catch {
    return { allow: [], blockedApps: [] };
  }
}

const SLOW_SWIPE_PT_PER_MS = 1.5;

const NUMBER = { type: 'number' };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function number(args: Record<string, unknown>, name: string, fallback?: number): number {
  const value = args[name] ?? fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new InputError(`"${name}" must be a number. Nothing was sent.`);
  return value;
}
const duration = (args: Record<string, unknown>, fallback: number, min: number) => Math.min(10_000, Math.max(min, number(args, 'duration_ms', fallback)));

/** A point on the screen; the very edge (x = width) counts as the last point inside. */
function pointIn(size: ScreenSize, x: number, y: number): Point {
  if (x < 0 || y < 0 || x > size.width || y > size.height) {
    throw new InputError(`(${Math.round(x)}, ${Math.round(y)}) is outside the iPhone screen (${size.width}×${size.height}). Nothing was sent.`);
  }
  return { x: Math.min(x, size.width - 1), y: Math.min(y, size.height - 1) };
}

const at = (p: Point) => `(${Math.round(p.x)},${Math.round(p.y)})`;
const tapSteps = (p: Point, ms = 60): TouchStep[] => [{ move: p, ms: 0 }, { down: true }, { hold: ms }, { up: true }];
const stroke = (from: Point, to: Point, ms: number, holdFirst = 0, holdLast = 0): TouchStep[] => [
  { move: from, ms: 0 },
  { down: true },
  ...(holdFirst ? [{ hold: holdFirst }] : []),
  { move: to, ms },
  ...(holdLast ? [{ hold: holdLast }] : []),
  { up: true },
];

/** `limitMs` stays below the app's own time limit for the tool (toolTimeout). */
function inputTool(description: string, limitMs: number | ((args: Record<string, unknown>) => number), run: (args: Record<string, unknown>, phone: Phone, size: ScreenSize, deadline: number) => Promise<string>, properties: Record<string, unknown> = {}, required: string[] = []): Tool {
  return {
    description,
    properties,
    required,
    run: async (args) => {
      const deadline = Date.now() + (typeof limitMs === 'number' ? limitMs : limitMs(args));
      const { phone, size } = await connectedForInput().catch((err: unknown) => {
        if (err instanceof WdaError && err.code === 'no_answer') throw new InputError('WebDriverAgent on the iPhone did not answer in time. Nothing was sent.');
        throw err;
      });
      return ok(await run(args, phone, size, deadline));
    },
  };
}

async function openSpotlight(phone: Phone, size: ScreenSize, deadline: number): Promise<void> {
  // From the Home Screen, where the gesture always means Spotlight and no field has the keyboard.
  await input.home(phone.device, deadline);
  await wait(600);
  const x = size.width / 2;
  await input.touch(phone.device, stroke({ x, y: size.height * 0.35 }, { x, y: size.height * 0.65 }, 200), deadline);
  await wait(800);
}

const XY = { x: NUMBER, y: NUMBER };
const FROM_TO = { from_x: NUMBER, from_y: NUMBER, to_x: NUMBER, to_y: NUMBER, duration_ms: NUMBER };
const ends = (args: Record<string, unknown>, size: ScreenSize) =>
  [pointIn(size, number(args, 'from_x'), number(args, 'from_y')), pointIn(size, number(args, 'to_x'), number(args, 'to_y'))] as const;

const INPUT_TOOLS: Record<string, Tool> = {
  tap: inputTool('Tap a point.', 11_000, async (args, phone, size, deadline) => {
    const p = pointIn(size, number(args, 'x'), number(args, 'y'));
    await input.touch(phone.device, tapSteps(p), deadline);
    return `Tapped at ${at(p)}`;
  }, XY, ['x', 'y']),
  double_tap: inputTool('Double-tap a point.', 11_000, async (args, phone, size, deadline) => {
    const p = pointIn(size, number(args, 'x'), number(args, 'y'));
    await input.touch(phone.device, [...tapSteps(p), { hold: 80 }, ...tapSteps(p).slice(1)], deadline);
    return `Double-tapped at ${at(p)}`;
  }, XY, ['x', 'y']),
  long_press: inputTool('Touch and hold a point.', (args) => 11_000 + duration(args, 500, 100), async (args, phone, size, deadline) => {
    const p = pointIn(size, number(args, 'x'), number(args, 'y'));
    const ms = duration(args, 500, 100);
    await input.touch(phone.device, tapSteps(p, ms), deadline);
    return `Long-pressed at ${at(p)} for ${Math.round(ms)} ms`;
  }, { ...XY, duration_ms: NUMBER }, ['x', 'y']),
  swipe: inputTool('Swipe from one point to another. Content follows the finger.', (args) => 12_000 + duration(args, 300, 50), async (args, phone, size, deadline) => {
    const [from, to] = ends(args, size);
    const ms = duration(args, 300, 50);
    // A slow swipe scrolls exactly that far: resting before the lift leaves no momentum.
    // That makes its speed irrelevant, so it is not replayed as slowly as it was drawn.
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const slow = distance / ms < MIRROIR_FLICK_SPEED_PT_PER_S / 1000;
    await input.touch(phone.device, slow ? stroke(from, to, Math.min(ms, Math.max(100, distance / SLOW_SWIPE_PT_PER_MS)), 0, 120) : stroke(from, to, ms), deadline);
    return `Swiped from ${at(from)} to ${at(to)}`;
  }, FROM_TO, ['from_x', 'from_y', 'to_x', 'to_y']),
  drag: inputTool('Drag slowly from one point to another.', (args) => 12_000 + duration(args, 1000, 200), async (args, phone, size, deadline) => {
    const [from, to] = ends(args, size);
    await input.touch(phone.device, stroke(from, to, duration(args, 1000, 200), 150, 150), deadline);
    return `Dragged from ${at(from)} to ${at(to)}`;
  }, FROM_TO, ['from_x', 'from_y', 'to_x', 'to_y']),
  type_text: inputTool('Type text into the active field.', (args) => 15_000 + String(args.text ?? '').length * 40, async (args, phone, _size, deadline) => {
    if (typeof args.text !== 'string' || !args.text) throw new InputError('There is no text to type.');
    const count = await input.type(phone.device, args.text, deadline);
    return `Typed ${count} characters`;
  }, { text: { type: 'string' } }, ['text']),
  press_key: inputTool('Press a key: return, tab, delete, space, escape, up, down, left, right or one character.', 11_000, async (args, phone, _size, deadline) => {
    if (typeof args.key !== 'string' || !args.key) throw new InputError('There is no key to press.');
    const modifiers = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
    await input.press(phone.device, args.key, modifiers, deadline);
    return 'Pressed the key';
  }, { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } } }, ['key']),
  press_home: inputTool('Go to the Home Screen.', 11_000, async (_args, phone, _size, deadline) => {
    await input.home(phone.device, deadline);
    return 'Went to the Home Screen';
  }),
  press_back: inputTool('Go back with a swipe from the left edge.', 11_000, async (_args, phone, size, deadline) => {
    const y = size.height / 2;
    await input.touch(phone.device, stroke({ x: 1, y }, { x: size.width * 0.7, y }, 250), deadline);
    return 'Swiped back from the left edge';
  }),
  press_app_switcher: inputTool('Open the App Switcher.', 11_000, async (_args, phone, size, deadline) => {
    const pressed = await controlOverOwnTunnel(usb, phone.device, { do: 'app_switcher' });
    if (pressed) return pressed.text;
    // Before iOS 27.
    const x = size.width / 2;
    await input.touch(phone.device, stroke({ x, y: size.height - 1 }, { x, y: size.height * 0.6 }, 400, 0, 700), deadline);
    return 'Swiped up from the bottom edge and held';
  }),
  spotlight: inputTool('Open Spotlight search.', 11_000, async (_args, phone, size, deadline) => {
    await openSpotlight(phone, size, deadline);
    return 'Opened Spotlight from the Home Screen';
  }),
  launch_app: inputTool('Open an app by name.', 36_000, async (args, phone, size, deadline) => {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    // A line break or tab in the name would press a key before the name is complete.
    if (!name || typeable(name).some((c) => /\s/.test(c) && c !== ' ')) throw new InputError('That is not an app name. Nothing was sent.');
    if (checkLaunchName(name, permissions.blockedApps)?.kind === 'blocked') throw new InputError(BLOCKED);
    const opened = await controlOverOwnTunnel(usb, phone.device, { do: 'launch_app', name, blockedApps: permissions.blockedApps });
    if (opened?.ok) return opened.text;
    if (opened) throw new InputError(opened.text);
    // Before iOS 27, or a name that only Spotlight knows.
    await openSpotlight(phone, size, deadline);
    await input.type(phone.device, name, deadline);
    await wait(1000);
    await input.press(phone.device, 'return', [], deadline);
    return 'Searched for the app in Spotlight and opened the first result';
  }, { name: { type: 'string' } }, ['name']),
};

const TOOLS: Record<string, Tool> = {
  ...READ_TOOLS,
  ...Object.fromEntries(Object.entries(INPUT_TOOLS).filter(([name]) => permissions.allow.includes(name))),
};

const server = new Server({ name: 'iphone-ai-usb-bridge', version: APP_VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: { type: 'object' as const, properties: t.properties ?? {}, ...(t.required?.length ? { required: t.required } : {}) },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<{ content: Content[]; isError: boolean }> => {
  const { name } = request.params;
  if (!Object.hasOwn(TOOLS, name)) {
    return fail(
      Object.hasOwn(INPUT_TOOLS, name)
        ? `"${name}" is not allowed by the current control settings. Nothing was sent to the iPhone.`
        : `"${name}" is not available over USB. Nothing was sent to the iPhone.`,
    );
  }
  try {
    return await TOOLS[name]!.run(request.params.arguments ?? {});
  } catch (err) {
    if (err instanceof InputError) return fail(err.message);
    if (err instanceof WdaError && err.code === 'no_answer' && Object.hasOwn(INPUT_TOOLS, name)) {
      return fail('The iPhone did not confirm this in time. It may still have happened: look at the screen before trying again.');
    }
    const reason = explain(err);
    return fail(`${reason.message.charAt(0).toUpperCase()}${reason.message.slice(1)}`);
  }
});

server.fallbackNotificationHandler = async ({ method }) => {
  if (method === STOP_NOTIFICATION) process.exit(143);
};
process.stdin.on('end', () => process.exit(0));

await server.connect(new StdioServerTransport());
