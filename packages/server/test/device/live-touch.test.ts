// The user's finger on the live picture (src/device/live-touch.ts) and the
// rules of the DeviceController for it. Mock Mirroir only.

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeviceAction, PolicyDecision } from '@iphone-ai/shared';

import { DeviceError, type ActionContext } from '../../src/device/device-controller.js';
import { LiveTouch, TOUCH_SILENCE_MS } from '../../src/device/live-touch.js';
import { createDeviceContext, type DeviceContext } from '../helpers/context.js';

const ALLOW: PolicyDecision = { verdict: 'allow', risk: 'low', reasons: [], rules: [] };
const user = (patch: Partial<ActionContext> = {}): ActionContext => ({ actor: 'user', geometryId: '410x898', decision: ALLOW, ...patch });

describe('the finger', () => {
  let now: number;
  let sent: unknown[][];
  let reachable: boolean;
  let refuse: string | null;
  let done: { action: DeviceAction; failure: string | null }[];
  let device: EventEmitter;
  let touch: LiveTouch;
  beforeEach(() => {
    now = 1000;
    sent = [];
    reachable = true;
    refuse = null;
    done = [];
    device = Object.assign(new EventEmitter(), {
      assertTouch: () => {
        if (refuse) throw new DeviceError(refuse, 'stop_latched');
        return { width: 410, height: 898 };
      },
      finishTouch: (action: DeviceAction, _ctx: ActionContext, failure: string | null) => done.push({ action, failure }),
    });
    const sendTouch = (phase: string, point: { x: number; y: number }) => {
      if (reachable) sent.push([phase, point.x, point.y]);
      return reachable;
    };
    touch = new LiveTouch(device as never, { sendTouch }, () => now);
  });

  it.each([
    ['a tap', [], 90, { x: 102, y: 201 }, { kind: 'tap', x: 100, y: 200 }],
    ['a long press', [], 900, { x: 100, y: 200 }, { kind: 'long_press', x: 100, y: 200, durationMs: 900 }],
    ['a swipe', [[50, 100, 150]], 100, { x: 100, y: 50 }, { kind: 'swipe', fromX: 100, fromY: 200, toX: 100, toY: 50, durationMs: 150 }],
    ['a drag after holding', [[600, 100, 150]], 100, { x: 100, y: 50 }, { kind: 'drag', fromX: 100, fromY: 200, toX: 100, toY: 50, durationMs: 700 }],
    ['there and back', [[50, 100, 100]], 100, { x: 100, y: 200 }, { kind: 'drag', fromX: 100, fromY: 200, toX: 100, toY: 200, durationMs: 150 }],
  ] as const)('is recorded as %s', (_name, moves, wait, end, action) => {
    touch.down('a', { x: 100, y: 200 }, user());
    for (const [after, x, y] of moves) {
      now += after;
      touch.move('a', { x, y });
    }
    now += wait;
    touch.up('a', end);
    expect(done).toEqual([{ action, failure: null }]);
    expect(sent).toEqual([['down', 100, 200], ...moves.map(([, x, y]) => ['move', x, y]), ['up', end.x, end.y]]);
  });

  it('stays on the screen', () => {
    touch.down('a', { x: 100, y: 200 }, user());
    touch.move('a', { x: -50, y: 5000 });
    expect(sent.at(-1)).toEqual(['move', 0, 898]);
  });

  it('is lifted as soon as a rule says no', () => {
    touch.down('a', { x: 100, y: 200 }, user());
    refuse = 'Emergency stop is engaged.';
    expect(() => touch.move('a', { x: 100, y: 190 })).toThrow('Emergency stop');
    expect(sent.at(-1)).toEqual(['up', 100, 190]);
    expect(done[0]!.failure).toContain('Emergency stop');
    expect(() => touch.down('a', { x: 1, y: 1 }, user())).toThrow('Emergency stop');
    expect(sent).toHaveLength(2);
  });

  it('is lifted before any other input and when its window goes away', () => {
    touch.down('a', { x: 100, y: 200 }, user());
    device.emit('lift');
    device.emit('lift');
    touch.up('a', { x: 100, y: 200 });
    expect(sent).toEqual([['down', 100, 200], ['up', 100, 200]]);
    touch.down('a', { x: 1, y: 2 }, user());
    touch.cancel('b');
    expect(sent).toHaveLength(3);
    touch.cancel('a');
    expect(sent.at(-1)).toEqual(['up', 1, 2]);
  });

  it('is one finger: another window waits until the first is gone', () => {
    touch.down('a', { x: 100, y: 200 }, user());
    expect(() => touch.down('b', { x: 1, y: 1 }, user())).toThrow('another window');
    touch.move('b', { x: 1, y: 1 });
    touch.up('b', { x: 1, y: 1 });
    expect(sent).toHaveLength(1);
    now += TOUCH_SILENCE_MS;
    touch.down('b', { x: 1, y: 1 }, user());
    expect(sent.slice(1)).toEqual([['up', 100, 200], ['down', 1, 1]]);
  });

  it('does not start without the picture, and ends with it', () => {
    reachable = false;
    expect(() => touch.down('a', { x: 1, y: 1 }, user())).toThrow('not ready');
    expect(done).toEqual([]);
    reachable = true;
    touch.down('a', { x: 1, y: 1 }, user());
    reachable = false;
    expect(() => touch.move('a', { x: 1, y: 1 })).toThrow('ended');
    expect(done).toHaveLength(1);
  });
});

describe('the rules for it', () => {
  let c: DeviceContext;
  beforeEach(async () => {
    c = await createDeviceContext({ settings: { permissions: { manualControlEnabled: true } } });
    vi.spyOn(c.mirroir, 'usesUsbBridge', 'get').mockReturnValue(true);
    await c.device.refreshStatus();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await c.cleanup();
  });
  const start = (ctx = user(), point = { x: 100, y: 200 }) => c.device.assertTouch({ kind: 'tap', ...point }, ctx, true);
  const code = (run: () => unknown) => {
    try {
      run();
    } catch (err) {
      return (err as DeviceError).code;
    }
    return null;
  };

  it('the App Switcher and opening an app go through the connection of the video, by the same rules', async () => {
    const asked: unknown[] = [];
    let answer: { ok: boolean; text: string } | null = { ok: true, text: 'Pressed the App Switcher key' };
    c.device.directControl = async (request) => (asked.push(request), answer);
    const bridge = vi.spyOn(c.mirroir, 'call');
    const inputs = () => bridge.mock.calls.map(([tool]) => tool).filter((tool) => ['press_app_switcher', 'launch_app', 'press_home'].includes(tool));
    expect(await c.device.perform({ kind: 'press_app_switcher' }, user())).toMatchObject({ ok: true, message: 'Pressed the App Switcher key' });
    await c.device.perform({ kind: 'launch_app', name: 'Settings' }, user());
    expect(asked).toEqual([{ do: 'app_switcher' }, { do: 'launch_app', name: 'Settings', blockedApps: expect.arrayContaining(c.settings.get().permissions.blockedApps) }]);
    expect(inputs()).toEqual([]);
    // Without that connection the bridge does it; so it does everything else.
    answer = null;
    await c.device.perform({ kind: 'press_app_switcher' }, user());
    await c.device.perform({ kind: 'press_home' }, user());
    expect(inputs()).toEqual(['press_app_switcher', 'press_home']);
    asked.length = 0;
    c.settings.update({ permissions: { manualControlEnabled: false } });
    await expect(c.device.perform({ kind: 'press_app_switcher' }, user())).rejects.toMatchObject({ code: 'not_authorized' });
    expect(asked).toEqual([]);
  });

  it('are those of every other touch', async () => {
    expect(start()).toEqual({ width: 410, height: 898 });
    expect(code(() => start(user({ geometryId: '898x410' })))).toBe('geometry_changed');
    expect(code(() => start(user(), { x: 5000, y: 1 }))).toBe('out_of_bounds');
    expect(code(() => start(user({ actor: 'remote-user', remoteControlAllowed: false })))).toBe('not_authorized');
    const lease = c.device.acquireLease('ai', 'Task');
    expect(code(() => c.device.assertTouch({ kind: 'tap', x: 1, y: 1 }, user(), false))).toBe('lease_conflict');
    lease.release();
    c.settings.update({ permissions: { manualControlEnabled: false } });
    expect(code(start)).toBe('not_authorized');
  });

  it('do not let it in on a Mac', () => {
    vi.spyOn(c.mirroir, 'usesUsbBridge', 'get').mockReturnValue(false);
    expect(code(start)).toBe('not_authorized');
  });

  it('lift it for the emergency stop at once', async () => {
    const lifted = vi.fn();
    c.device.on('lift', lifted);
    await c.device.emergencyStop('test', 'user');
    expect(lifted).toHaveBeenCalled();
    expect(code(() => c.device.assertTouch({ kind: 'tap', x: 1, y: 1 }, user(), false))).toBe('stop_latched');
  });

  it('lift it before another action, and keep it out while that runs', async () => {
    const seen: (string | null)[] = [];
    c.device.on('lift', () => seen.push(code(start)));
    await c.device.perform({ kind: 'tap', x: 100, y: 200 }, user());
    expect(seen).toEqual(['busy']);
    expect(code(start)).toBeNull();
  });
});
