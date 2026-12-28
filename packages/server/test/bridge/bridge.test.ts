// The Windows USB bridge against a simulated iPhone (fake-iphone.mjs). MOCK
// evidence only. The bridge is started exactly as the app starts it, as a
// separate process speaking MCP over stdio. Input: input.test.ts.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { swipeAction } from '@iphone-ai/shared';

import { bridgeCommand } from '../../src/bridge/command.js';
import { describeSource } from '../../src/bridge/describe.js';
import { decodePlist, encodePlist } from '../../src/bridge/plist.js';
import { usbmuxPort } from '../../src/bridge/usb.js';
import { silentLogger } from '../../src/core/logger.js';
import { DeviceController } from '../../src/device/device-controller.js';
import { MirroirManager } from '../../src/mcp/mirroir-manager.js';
import { parseDescribeScreen, parseHealth, parseStatus } from '../../src/mcp/parsers.js';
import { STOP_NOTIFICATION } from '../../src/mcp/stop-notification.js';
import { MUTATING_TOOLS, READONLY_TOOLS } from '../../src/mcp/workspace.js';
import { createCoreContext, waitFor, type CoreContext } from '../helpers/context.js';
import { png, SOURCE, startFakeIPhone, type FakeIPhone, type FakeInput } from './fake-iphone.mjs';

const PHONE = { id: 7, udid: '00008140-0000000000000001', productType: 'iPhone17,1' };

describe('property lists', () => {
  it('reads back what it writes', () => {
    const value = { a: 'x < y & "z" ’', n: 3, neg: -1.5, t: true, f: false, list: [1, 'two', {}], data: Buffer.from('hi'), empty: '' };
    expect(decodePlist(encodePlist(value))).toEqual(value);
  });

  it('reads comments, entities and empty elements, and refuses malformed input', () => {
    expect(decodePlist(Buffer.from('<plist><!-- <key>no</key> --><dict><key>a</key><array/><key>b</key><string>&#x41;&#66;&amp;lt;</string></dict></plist>'))).toEqual({ a: [], b: 'AB&lt;' });
    for (const bad of ['', '<dict>', '<dict><string>x</string></dict>', '<integer>x</integer>', '<bogus/>', 'bplist00']) {
      expect(() => decodePlist(Buffer.from(bad)), bad).toThrow();
    }
  });
});

describe('usbmuxPort', () => {
  it('accepts only this computer', () => {
    expect(usbmuxPort(undefined)).toBe(27015);
    expect(usbmuxPort('127.0.0.1:1234')).toBe(1234);
    expect(usbmuxPort('tcp://localhost:1234')).toBe(1234);
    for (const bad of ['10.0.0.5:27015', 'evil.example:27015', '127.0.0.1:0', '127.0.0.1:99999', '/var/run/usbmuxd']) {
      expect(() => usbmuxPort(bad), bad).toThrow(/127\.0\.0\.1/);
    }
  });
});

describe('describeSource', () => {
  const size = { width: 402, height: 874, orientation: 'portrait' } as const;
  const parsed = parseDescribeScreen(describeSource(SOURCE as object, size));
  const labels = parsed.elements.map((e) => e.label);

  it('lists what is on screen, in reading order, in the format the app parses', () => {
    expect(labels).toEqual(['Account', 'Wi-Fi', 'Home', 'Airplane Mode: On', 'someone@example.com', 'Your password', 'trash', 'Delete account', 'مرحبا', 'He said "hi" and left', '']);
    expect(parsed.elements.find((e) => e.label === 'Wi-Fi')).toMatchObject({ x: 50, y: 142 });
    expect(parsed.icons).toEqual([{ x: 368, y: 84, sizePt: 36 }]);
    expect(parsed.noText).toBe(false);
  });

  it('never contains the contents of a password field', () => {
    expect(describeSource(SOURCE as object, size)).not.toContain('hunter2');
    const bare = { type: 'SecureTextField', value: 'hunter2', isVisible: '1', rect: { x: 0, y: 0, width: 10, height: 10 } };
    expect(describeSource(bare, size)).toContain('- "Password" at (5, 5)');
  });

  it('leaves out hidden and off-screen elements and survives odd input', () => {
    expect(labels).not.toContain('Hidden');
    expect(labels).not.toContain('Below the fold');
    const odd = { type: 7, children: [null, 'x', { label: 'no rect', isVisible: '1' }, { label: 'NaN', isVisible: '1', rect: { x: null, y: 'a', width: 1, height: 1 } }] };
    expect(parseDescribeScreen(describeSource(odd, size))).toMatchObject({ elements: [], noText: true });
  });
});

describe('texts under a see-through toolbar (seen in Settings on iOS 27)', () => {
  type N = { type: string; label?: string; value?: string; isVisible: string; rect: { x: number; y: number; width: number; height: number }; children: N[] };
  const size = { width: 466, height: 678, orientation: 'portrait' } as const;
  const el = (type: string, label: string | null, [x, y, width, height]: [number, number, number, number], shown: 0 | 1, children: N[] = [], more = {}): N => ({
    type, ...(label ? { label } : {}), isVisible: String(shown), rect: { x, y, width, height }, children, ...more,
  });
  const FULL: [number, number, number, number] = [0, 0, 466, 678];
  const row = (label: string, y: number, extra: N[] = []) => el('Cell', null, [20, y, 362, 54], 0, [el('Button', label, [20, y, 362, 54], 0, [el('StaticText', label, [80, y + 15, 100, 24], 0), ...extra])]);
  const page = (toolbar: [number, number, number, number], front: N[] = [], rest: N[] = []) =>
    el('Application', 'Settings', FULL, 1, [
      el('Window', null, FULL, 1, [
        el('Toolbar', 'Toolbar', toolbar, 1, front),
        el('CollectionView', null, [0, 60, 466, 618], 0, [
          row('Scrolled away', 10), row('Wi-Fi', 100, [el('StaticText', 'Not Connected', [224, 115, 116, 24], 0)]), row('Bluetooth', 380), row('Cellular', 560), row('Below', 700),
          el('Other', 'Vertical scroll bar', [433, 82, 30, 537], 0),
          el('SecureTextField', null, [20, 200, 362, 40], 0, [], { value: 'hunter2', placeholderValue: 'PIN' }),
        ]),
      ]),
      el('Window', null, FULL, 0, [el('StaticText', 'Another window', [20, 300, 100, 20], 0)]),
      ...rest,
    ]);
  const labels = (root: N) => parseDescribeScreen(describeSource(root, size)).elements.map((e) => e.label);

  it('lists what is on screen by position, but not what is scrolled away or in a hidden window', () => {
    expect(labels(page(FULL))).toEqual(['Wi-Fi', 'Not Connected', 'PIN', 'Bluetooth', 'Cellular']);
  });

  it('leaves out what the keyboard or a control covers', () => {
    const search = el('SearchField', 'Search', [20, 366, 362, 82], 1, [], { value: 'wifi' });
    const keyboard = el('Window', null, FULL, 1, [el('Keyboard', null, [12, 450, 442, 100], 1)]);
    expect(labels(page(FULL, [search], [keyboard]))).toEqual(['Wi-Fi', 'Not Connected', 'PIN', 'wifi']);
  });

  it("trusts iOS where the toolbar is an ordinary bar", () => {
    expect(labels(page([0, 620, 466, 58]))).toEqual([]);
  });
});

// Node itself sometimes crashes here within its first second (0xC0000409; docs/TESTING.md).
const FLAKY_NODE = { retry: process.platform === 'win32' ? 2 : 0 };

describe('the bridge process', FLAKY_NODE, () => {
  let phone: FakeIPhone;
  let client: Client;
  let transport: StdioClientTransport;

  beforeEach(async () => {
    phone = await startFakeIPhone();
    const { command, args } = bridgeCommand()!; // its last argument is the address of vitest.config.ts
    transport = new StdioClientTransport({ command, args: [...args.slice(0, -1), phone.address], stderr: 'ignore' });
    client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
    await client.connect(transport);
  });
  afterEach(async () => {
    await client.close();
    await phone.close();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
    return { error: result.isError === true, text: result.content.find((c) => c.type === 'text')?.text ?? '', image: result.content.find((c) => c.type === 'image') };
  };

  it('reports a connected iPhone without its name or serial number', async () => {
    const { text } = await call('status');
    expect(parseStatus(text)).toMatchObject({ state: 'connected', geometry: { widthPt: 402, heightPt: 874, orientation: 'portrait' } });
    expect(text).toContain('iPhone17,1, iOS 26.1');
    expect(text).not.toMatch(/Sam|00008140/);
    phone.state.orientation = 'LANDSCAPE';
    expect(parseStatus((await call('status')).text).geometry).toMatchObject({ widthPt: 874, heightPt: 402, orientation: 'landscape' });
    expect((await call('get_orientation')).text).toBe('Orientation: landscape (window: 874x402)');
  });

  it('says what is missing at every step of the connection', async () => {
    const status = async () => {
      const { text } = await call('status');
      return `${parseStatus(text).state}: ${text}`;
    };
    phone.state.devices = [];
    expect(await status()).toMatch(/^not_running: .*no iPhone is connected by USB/);
    phone.state.devices = [{ ...PHONE, connection: 'Network' }];
    expect(await status()).toMatch(/^not_running: .*no iPhone is connected by USB/);
    phone.state.devices = [{ ...PHONE, id: 8, productType: 'iPad16,3' }];
    expect(await status()).toMatch(/^not_running: .*no iPhone is connected by USB/);
    phone.state.devices = [PHONE, { ...PHONE, id: 9, udid: 'other' }];
    expect(await status()).toMatch(/^not_running: .*more than one device/);
    phone.state.devices = [PHONE];
    phone.state.wda = false;
    expect(await status()).toMatch(/^no_window: .*WebDriverAgent is not running/);
    phone.state.wda = true;
    phone.state.error = 'boom\nsecond line';
    expect(await status()).toMatch(/^no_window: .*could not read the screen: boom second line/);
    phone.state.error = null;
    expect(await status()).toMatch(/^connected: /);
    await phone.close();
    expect(await status()).toMatch(/^not_running: .*Apple Devices/);
  });

  it('answers status before the app gives up on a phone that does not answer', async () => {
    phone.state.devices = [{ ...PHONE, id: 10, silent: true }];
    const started = Date.now();
    expect((await call('status')).text).toMatch(/^Not running — the iPhone on the USB cable does not answer/);
    phone.state.devices = [PHONE];
    phone.state.wda = 'silent';
    expect((await call('status')).text).toMatch(/^No window — WebDriverAgent on the iPhone did not answer in time/);
    expect(Date.now() - started).toBeLessThan(14_000);
  }, 20_000);

  it('returns the screen, waiting until it stops changing when asked', async () => {
    phone.state.frames = [10, 20, 30, 30];
    expect((await call('screenshot', { settle_ms: 0 })).image).toEqual({ type: 'image', mimeType: 'image/png', data: png(402, 874, 10).toString('base64') });
    expect((await call('screenshot', { settle_ms: 5000 })).image?.data).toBe(png(402, 874, 30).toString('base64'));
    phone.state.screenshot = Buffer.from('ffd8ffe000104a46494600010101', 'hex');
    expect(await call('screenshot')).toMatchObject({ error: true, text: expect.stringContaining('not a PNG') });
  });

  it('describes the screen, with or without the picture', async () => {
    const full = await call('describe_screen');
    expect(parseDescribeScreen(full.text).elements.map((e) => e.label)).toContain('Delete account');
    expect(full.image?.mimeType).toBe('image/png');
    expect((await call('describe_screen', { omit_screenshot: true })).image).toBeUndefined();
  });

  it('checks the connection step by step', async () => {
    expect(parseHealth((await call('check_health')).text)).toMatchObject({ ok: true, items: [{ status: 'ok' }, { status: 'ok' }, { status: 'ok' }] });
    phone.state.wda = false;
    expect(parseHealth((await call('check_health')).text)).toMatchObject({ ok: false, items: [{ status: 'ok', name: 'iPhone over USB' }, { status: 'fail', name: 'Screen helper on the iPhone' }] });
  });

  it('without a permission file: offers no input tool, refuses every one, and only ever reads from the phone', async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) expect(READONLY_TOOLS).toContain(tool.name);
    for (const name of ['status', 'get_orientation', 'list_targets', 'check_health', 'screenshot', 'describe_screen']) await call(name, { scroll: true });
    const before = phone.requests.length;
    for (const name of [...MUTATING_TOOLS, 'constructor', '__proto__']) {
      expect(await call(name, { x: 1, y: 1, text: 'x', name: 'Settings' }), name).toMatchObject({ error: true, text: expect.stringContaining('Nothing was sent to the iPhone') });
    }
    expect(phone.requests).toHaveLength(before);
    expect(phone.requests.filter((r) => !/^GET \/(wda\/screens|orientation|screenshot|source\?format=json&excluded_attributes=[\w,]+)$/.test(r))).toEqual([]);
    expect(phone.ports.filter((p) => p !== 8100 && p !== 62078)).toEqual([]);
  });

  it('stops at once when told to, even while a call is waiting for the phone', async () => {
    phone.state.wda = 'silent';
    const waiting = client.callTool({ name: 'screenshot' }).catch((err: unknown) => err);
    await waitFor(() => phone.requests.length > 0);
    const closed = new Promise<void>((resolve) => (client.onclose = resolve));
    const started = Date.now();
    await transport.send({ jsonrpc: '2.0', method: STOP_NOTIFICATION });
    await closed;
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await waiting).toBeInstanceOf(Error);
  });
});

describe.runIf(process.platform === 'win32')('the app on Windows', FLAKY_NODE, () => {
  let phone: FakeIPhone;
  let core: CoreContext;
  let mirroir: MirroirManager;
  let device: DeviceController;
  const previous = process.env.USBMUXD_SOCKET_ADDRESS;

  beforeEach(async () => {
    phone = await startFakeIPhone();
    process.env.USBMUXD_SOCKET_ADDRESS = phone.address;
    // The most permissive settings there are.
    core = createCoreContext({ settings: { permissions: { manualControlEnabled: true, controlMode: 'supervised' } } as never });
    mirroir = new MirroirManager({ paths: core.paths, settings: core.settings, log: silentLogger, activity: core.activity });
    device = new DeviceController(mirroir, core.settings, core.hub, core.activity, silentLogger, { screenRecording: 'granted', accessibility: 'granted', source: 'usb' });
    await mirroir.start();
    await device.refreshPermissions();
    await device.refreshStatus();
  });
  afterEach(async () => {
    if (previous === undefined) delete process.env.USBMUXD_SOCKET_ADDRESS;
    else process.env.USBMUXD_SOCKET_ADDRESS = previous;
    await mirroir.stop();
    await phone.close();
    await core.cleanup();
  });

  it('shows the iPhone through the bridge', async () => {
    expect(device.getStatus()).toMatchObject({ server: { state: 'ready', usb: true }, mirroring: { state: 'connected', geometry: { widthPt: 402, heightPt: 874 } } });
    expect((await device.captureFrame()).meta).toMatchObject({ widthPx: 402, heightPx: 874, pxPerPt: 1 });
    expect((await device.describe()).elements.length).toBeGreaterThan(5);
  });

  const decision = { verdict: 'allow', reasons: [], rules: [] } as never;
  const user = { actor: 'user', decision, geometryId: '402x874' } as const;

  it('sends manual input, pages clear of the edges and leaves the focus alone', async () => {
    expect(await device.perform({ kind: 'tap', x: 5, y: 6 }, user)).toMatchObject({ ok: true, focusChanged: false });
    await device.perform({ ...swipeAction('up', 'long', 402, 874), kind: 'swipe' }, user);
    const swipe = phone.input[1] as Extract<FakeInput, { kind: 'touch' }>;
    expect(swipe.path.at(-1)).toEqual({ x: 201, y: 175, t: 300 });
    expect(phone.input).toHaveLength(2); // no settle nudge
    await expect(device.perform({ kind: 'scroll_to', label: 'x' }, user)).rejects.toMatchObject({ code: 'not_authorized' });
    await expect(device.perform({ kind: 'tap', x: 5, y: 6 }, { ...user, geometryId: '1x1' })).rejects.toMatchObject({ code: 'geometry_changed' });
    expect(phone.input).toHaveLength(2);
  });

  it('STOP ends typing on the phone and blocks input until it is re-armed', async () => {
    const typing = device.perform({ kind: 'type_text', text: 'y'.repeat(400) }, user).catch((err: unknown) => err);
    await waitFor(() => phone.input.length >= 2);
    await device.emergencyStop('test', 'user');
    const sent = phone.input.length;
    expect(await typing).toBeInstanceOf(Error);
    await expect(device.perform({ kind: 'tap', x: 5, y: 6 }, user)).rejects.toMatchObject({ code: 'stop_latched' });
    await waitFor(() => mirroir.isReady());
    expect(phone.input).toHaveLength(sent);
    device.rearm('user');
    expect((await device.perform({ kind: 'tap', x: 5, y: 6 }, user)).ok).toBe(true);
  }, 20_000);

  it('offers no input in Observe Only without manual control', async () => {
    core.settings.update({ permissions: { manualControlEnabled: false, controlMode: 'observe' } } as never);
    await mirroir.restart('test');
    expect(mirroir.info().tools.filter((t) => t.mutating)).toEqual([]);
    await expect(device.perform({ kind: 'tap', x: 5, y: 6 }, user)).rejects.toMatchObject({ code: 'not_authorized' });
    expect(phone.input).toEqual([]);
  });

  it('follows the phone being unplugged and plugged in again', async () => {
    phone.state.devices = [];
    await device.refreshStatus();
    expect(device.getStatus().mirroring).toMatchObject({ state: 'not_running', geometry: null });
    await expect(device.captureFrame()).rejects.toMatchObject({ code: 'not_connected', message: expect.stringContaining('no iPhone is connected by USB') });
    phone.state.devices = [{ ...PHONE, id: 11 }];
    await device.refreshStatus();
    expect(device.getStatus().mirroring.state).toBe('connected');
  });
});
