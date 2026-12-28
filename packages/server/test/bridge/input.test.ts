// Taps, swipes and typing through the Windows USB bridge. MOCK evidence only:
// everything goes to the simulated iPhone (fake-iphone.mjs), which follows
// WebDriverAgent's rules but not iOS. vitest.config.ts keeps every test away from
// Apple's own USB service, because a real iPhone could be plugged in.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { swipeAction, touchPageSwipe } from '@iphone-ai/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentSystemPrompt } from '../../src/ai/agent/prompts.js';
import { bridgeCommand } from '../../src/bridge/command.js';
import { typeable } from '../../src/bridge/screen-input.js';
import { STOP_NOTIFICATION } from '../../src/mcp/stop-notification.js';
import { MUTATING_TOOLS, READONLY_TOOLS } from '../../src/mcp/workspace.js';
import { waitFor } from '../helpers/context.js';
import { FakeCoreDevice } from './fake-coredevice.js';
import { startFakeIPhone, type FakeIPhone, type FakeInput } from './fake-iphone.mjs';

it('the tests cannot reach a real iPhone: the bridge gets another address than Apple\'s USB service', () => {
  expect(bridgeCommand()!.args.at(-1)).toBe('127.0.0.1:1');
});

type Call = (name: string, args?: Record<string, unknown>) => Promise<{ error: boolean; text: string }>;

/** A bridge with this permission file. */
async function withBridge(permissions: object, address: string, run: (b: { client: Client; transport: StdioClientTransport; call: Call }) => Promise<void>) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'iphone-ai-bridge-'));
  mkdirSync(path.join(cwd, '.mirroir-mcp'));
  writeFileSync(path.join(cwd, '.mirroir-mcp', 'permissions.json'), JSON.stringify(permissions));
  const { command, args } = bridgeCommand()!;
  const own = args.slice(0, args.findIndex((a) => /main\.ts$|iphone-bridge\.mjs$/.test(a)) + 1);
  const transport = new StdioClientTransport({ command, args: [...own, address], cwd, stderr: 'ignore' });
  const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const call: Call = async (name, args = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text?: string }[]; isError?: boolean };
      return { error: result.isError === true, text: result.content[0]?.text ?? '' };
    };
    await run({ client, transport, call });
  } finally {
    await client.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// Node itself sometimes crashes here within its first second (0xC0000409; docs/TESTING.md).
const FLAKY_NODE = { retry: process.platform === 'win32' ? 2 : 0 };

describe('input on the simulated iPhone', FLAKY_NODE, () => {
  let phone: FakeIPhone;
  beforeEach(async () => {
    phone = await startFakeIPhone();
  });
  afterEach(() => phone.close());

  const everything = { allow: [...MUTATING_TOOLS], deny: ['open_url'], blockedApps: ['Wallet'] };
  const touches = () => phone.input.filter((i): i is Extract<FakeInput, { kind: 'touch' }> => i.kind === 'touch');
  const ends = (t: { path: { x: number; y: number }[] }) => [t.path[0]!, t.path.at(-1)!].flatMap((p) => [p.x, p.y]);

  it('taps, double-taps, holds, swipes and drags where it was told to', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      expect(await call('tap', { x: 100.26, y: 200, cursor_mode: 'preserving' })).toEqual({ error: false, text: 'Tapped at (100,200)' });
      await call('double_tap', { x: 10, y: 20 });
      await call('long_press', { x: 10, y: 20, duration_ms: 600 });
      await call('swipe', { from_x: 200, from_y: 600, to_x: 200, to_y: 200, duration_ms: 300 });
      await call('swipe', { from_x: 200, from_y: 400, to_x: 200, to_y: 354, duration_ms: 100 });
      await call('drag', { from_x: 5, from_y: 6, to_x: 50, to_y: 60, duration_ms: 200 });
      const [tap, first, second, hold, flick, slow, drag] = touches();
      expect(tap).toEqual({ kind: 'touch', path: [{ x: 100.3, y: 200, t: 0 }, { x: 100.3, y: 200, t: 60 }], ms: 60 });
      expect([first, second].map((t) => ends(t!))).toEqual([[10, 20, 10, 20], [10, 20, 10, 20]]);
      expect(hold!.ms).toBe(600);
      // A flick is lifted while moving; a slow swipe rests first, so it has no momentum.
      expect(flick).toMatchObject({ path: [{ x: 200, y: 600, t: 0 }, { x: 200, y: 200, t: 300 }], ms: 300 });
      expect(slow).toMatchObject({ path: [{ y: 400, t: 0 }, { y: 354, t: 100 }, { y: 354, t: 220 }] });
      expect(drag!.path.map((p) => p.t)).toEqual([0, 150, 350, 500]);
      expect(ends(drag!)).toEqual([5, 6, 50, 60]);
      expect(touches()).toHaveLength(7);
      // One session for all of it, which opened no app, and no waiting for animations.
      expect(phone.session).toMatchObject({ count: 1, settings: { animationCoolOffTimeout: 0 } });
      expect(phone.input.some((i) => i.kind === 'app')).toBe(false);
    });
  });

  it('replays a slow swipe quickly, and still rests before the lift', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      await call('swipe', { from_x: 200, from_y: 700, to_x: 200, to_y: 325, duration_ms: 816 });
      expect(touches()).toEqual([{ kind: 'touch', path: [{ x: 200, y: 700, t: 0 }, { x: 200, y: 325, t: 250 }, { x: 200, y: 325, t: 370 }], ms: 370 }]);
    });
  });

  it('lets WebDriverAgent read little of the app for touches and all of it for texts and typing', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      const full = await call('describe_screen');
      expect(phone.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
      await call('tap', { x: 1, y: 1 });
      await call('tap', { x: 1, y: 1 });
      expect(phone.state.depth).toBe(1);
      expect(phone.requests.filter((r) => r.endsWith('/appium/settings'))).toHaveLength(2); // the session's own, and this one once
      expect(await call('describe_screen')).toEqual(full);
      await call('tap', { x: 1, y: 1 });
      await call('type_text', { text: 'a' });
      expect(phone.state.depth).toBe(50);
      // WebDriverAgent restarted or served somebody else: the new session gets it again.
      phone.session.id = 'OTHER';
      await call('tap', { x: 1, y: 1 });
      expect(phone.state.depth).toBe(1);
      expect(touches()).toHaveLength(4);
      // Left behind by a bridge that was ended after a touch.
      await withBridge({ allow: [] }, phone.address, async (other) => expect(await other.call('describe_screen')).toEqual(full));
    });
  });

  it('refuses points outside the screen and bad arguments, and sends nothing', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      for (const [name, args] of [
        ['tap', { x: 403, y: 5 }],
        ['tap', { x: -1, y: 5 }],
        ['tap', { x: 5 }],
        ['tap', { x: '5', y: 5 }],
        ['swipe', { from_x: 5, from_y: 5, to_x: 5, to_y: 900 }],
        ['type_text', { text: '' }],
        ['type_text', { text: 'abc\ue006' }],
        ['type_text', { text: 'abc\u0008' }],
        ['press_key', { key: 'ab' }],
        ['press_key', { key: '\ue003' }],
        ['press_key', { key: 'a', modifiers: ['hyper'] }],
        ['launch_app', { name: 'Wallet' }],
        ['launch_app', { name: 'Set\ntings' }],
        ['scroll_to', { label: 'x' }],
        ['open_url', { url: 'https://example.com' }],
      ] as const) {
        expect((await call(name, args)).error, `${name} ${JSON.stringify(args)}`).toBe(true);
      }
      expect(phone.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
      // The far edge itself is still on the screen.
      expect((await call('tap', { x: 402, y: 874 })).error).toBe(false);
    });
  });

  it('refuses a touch when the iPhone was turned since its size was read', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      await call('status');
      phone.state.orientation = 'LANDSCAPE';
      expect(await call('tap', { x: 1, y: 1 })).toEqual({ error: true, text: 'The iPhone was turned just now. Nothing was sent.' });
      expect(phone.input).toEqual([]);
      // The next one knows the new size.
      expect((await call('tap', { x: 300, y: 300 })).error).toBe(false);
      expect((await call('tap', { x: 300, y: 500 })).text).toContain('outside the iPhone screen (874×402)');
    });
  });

  it('does not ask for the screen size again right after a status', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      await call('status');
      await call('tap', { x: 1, y: 1 });
      expect(phone.requests.filter((r) => r === 'GET /wda/screens')).toHaveLength(1);
    });
  });

  it('types any language in short pieces and never repeats the text in an answer', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      const text = 'Hello مرحبا 👨‍👩‍👧 café — aabb 12345\nsecond line';
      expect(await call('type_text', { text })).toEqual({ error: false, text: `Typed ${typeable(text).length} characters` });
      const pieces = phone.input.filter((i) => i.kind === 'type').map((i) => (i as { text: string }).text);
      expect(pieces.join('')).toBe(text);
      expect(pieces.length).toBeGreaterThan(1);
      // The route that logs the first characters of the text is never used.
      expect(phone.requests.join()).not.toContain('/wda/keys');
      // Nor when WebDriverAgent's own error message quotes it.
      phone.state.inputAnswer = 'refuse';
      const failed = await call('type_text', { text: 'secret' });
      expect(failed).toEqual({ error: true, text: 'WebDriverAgent could not do this (unknown error).' });
    });
  });

  it('presses keys, with and without modifiers', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      for (const args of [{ key: 'return' }, { key: 'delete' }, { key: 'space' }, { key: 'a' }, { key: 'escape' }, { key: 'left' }, { key: 'a', modifiers: ['command', 'shift'] }]) {
        expect((await call('press_key', args)).error, JSON.stringify(args)).toBe(false);
      }
      expect(phone.input).toEqual([
        { kind: 'type', text: '\r' },
        { kind: 'type', text: '\b' },
        { kind: 'type', text: ' ' },
        { kind: 'type', text: 'a' },
        { kind: 'key', key: 'XCUIKeyboardKeyEscape', modifierFlags: 0 },
        { kind: 'key', key: 'XCUIKeyboardKeyLeftArrow', modifierFlags: 0 },
        { kind: 'key', key: 'a', modifierFlags: 18 },
      ]);
    });
  });

  it('goes home, back, to the App Switcher and opens an app through Spotlight', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      await call('press_home');
      await call('press_back');
      await call('press_app_switcher');
      const [back, switcher] = touches();
      expect(back!.path).toEqual([{ x: 1, y: 437, t: 0 }, { x: 281.4, y: 437, t: 250 }]);
      expect(switcher!.path.map((p) => [Math.round(p.y), p.t])).toEqual([[873, 0], [524, 400], [524, 1100]]);
      phone.input.length = 0;
      expect((await call('launch_app', { name: 'Settings' })).error).toBe(false);
      expect(phone.input.map((i) => (i.kind === 'type' ? i.text : i.kind))).toEqual(['home', 'touch', 'Settings', '\r']);
    });
  });

  it('on iOS 27 opens apps directly and presses the App Switcher key', async () => {
    const core = new FakeCoreDevice();
    core.apps = [
      { name: 'Settings', bundleIdentifier: 'com.apple.Preferences' },
      { name: '\u200eWhatsApp Business', bundleIdentifier: 'net.whatsapp.WhatsAppSMB' },
      { name: '\u200eWhatsApp', bundleIdentifier: 'net.whatsapp.WhatsApp' },
      { name: 'الطقس', bundleIdentifier: 'com.apple.weather' },
      { name: 'Alinma', bundleIdentifier: 'com.example.app' },
      { name: 'My money', bundleIdentifier: 'com.alinma.money' },
    ];
    phone.state.coredevice = core;
    await withBridge({ allow: MUTATING_TOOLS, blockedApps: ['Alinma'] }, phone.address, async ({ call }) => {
      expect(await call('press_app_switcher')).toEqual({ error: false, text: 'Pressed the App Switcher key' });
      await waitFor(() => core.buttons.length === 2);
      expect(core.buttons).toEqual([[1, 0xff01, 0x10], [2, 0xff01, 0x10]]);
      for (const name of ['settings', 'whats app', 'Whats', 'الطقس']) expect((await call('launch_app', { name })).error, name).toBe(false);
      expect(core.opened).toEqual(['com.apple.Preferences', 'net.whatsapp.WhatsApp', 'net.whatsapp.WhatsApp', 'com.apple.weather']);
      for (const name of ['Alinma', 'Alinma app', 'my money']) expect(await call('launch_app', { name }), name).toMatchObject({ error: true, text: expect.stringContaining('blocked') });
      expect(core.opened).toHaveLength(4);
      expect(phone.input).toEqual([]);
      // Not on the list: Spotlight may know it.
      expect((await call('launch_app', { name: 'Calendar' })).error).toBe(false);
      expect(phone.input.map((i) => (i.kind === 'type' ? i.text : i.kind))).toEqual(['home', 'touch', 'Calendar', '\r']);
    });
  });

  it('starts a new session when the phone forgot the old one, without doing anything twice', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      await call('tap', { x: 1, y: 1 });
      phone.session.id = 'someone-else';
      expect((await call('tap', { x: 2, y: 2 })).error).toBe(false);
      expect(phone.session.count).toBe(2);
      expect(touches()).toHaveLength(2);
    });
  });

  it('says so when the phone does not confirm, and does not try again', async () => {
    await withBridge(everything, phone.address, async ({ call }) => {
      phone.state.inputAnswer = 'silent';
      expect(await call('tap', { x: 1, y: 1 })).toMatchObject({ error: true, text: expect.stringContaining('may still have happened') });
      expect(touches()).toHaveLength(1);
    });
  }, 20_000);

  it('allows only what the permission file allows', async () => {
    await withBridge({ allow: ['tap', 'swipe'], deny: ['swipe'] }, phone.address, async ({ client, call }) => {
      const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => !READONLY_TOOLS.includes(n));
      expect(names).toEqual(['tap']);
      expect(await call('swipe', { from_x: 1, from_y: 1, to_x: 1, to_y: 50 })).toMatchObject({ error: true, text: expect.stringContaining('not allowed by the current control settings') });
      expect(phone.input).toEqual([]);
    });
  });

  it('STOP ends typing after the piece that is already on the phone', async () => {
    await withBridge(everything, phone.address, async ({ client, transport, call }) => {
      const typing = call('type_text', { text: 'x'.repeat(400) }).catch((err: unknown) => err);
      await waitFor(() => phone.input.length >= 2);
      const closed = new Promise<void>((resolve) => (client.onclose = resolve));
      await transport.send({ jsonrpc: '2.0', method: STOP_NOTIFICATION });
      await closed;
      const sent = phone.input.length;
      expect(await typing).toBeInstanceOf(Error);
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(phone.input.length).toBe(sent);
      expect(sent).toBeLessThan(6);
    });
  });
});

describe('a page swipe with real touches', () => {
  it('keeps clear of the edges where iOS starts its own gestures', () => {
    for (const [w, h] of [[402, 874], [466, 678], [951, 669]] as const) {
      for (const direction of ['up', 'down', 'left', 'right'] as const) {
        const s = touchPageSwipe(swipeAction(direction, 'long', w, h), w, h);
        for (const [v, size] of [[s.fromX, w], [s.toX, w], [s.fromY, h], [s.toY, h]] as const) {
          expect(v).toBeGreaterThan(size * 0.15);
          expect(v).toBeLessThan(size * 0.85);
        }
        const d = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[direction];
        expect([Math.sign(s.toX - s.fromX), Math.sign(s.toY - s.fromY)]).toEqual(d);
      }
    }
  });
});

describe('what the AI is told', () => {
  const base = { mode: 'supervised', maxActions: 5, vision: false, tools: ['tap'] } as const;
  it('names the Mac only on the Mac', () => {
    expect(agentSystemPrompt(base)).toContain("iPhone Mirroring on their Mac");
    expect(agentSystemPrompt({ ...base, usb: true })).not.toMatch(/Mac\b|iPhone Mirroring/);
  });
});
