import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PhoneScroll, wheelPixels } from './phone-scroll';

const SCREEN = { width: 466, height: 678, geometryId: 'g1' };
type Report = [string, number, number, number];

function setup() {
  const reports: Report[] = [];
  const refused = vi.fn();
  let onEnd: Parameters<ConstructorParameters<typeof PhoneScroll>[0]>[2] = () => undefined;
  const state = { connected: true };
  const scroll = new PhoneScroll(
    (p, geometryId, end) => {
      if (!state.connected) return null;
      expect(geometryId).toBe('g1');
      onEnd = end;
      reports.push(['down', p.x, p.y, Date.now()]);
      return {
        move: (to) => reports.push(['move', to.x, to.y, Date.now()]),
        up: (to) => reports.push(['up', to.x, to.y, Date.now()]),
        cancel: () => reports.push(['cancel', 0, 0, Date.now()]),
      };
    },
    refused,
    () => Date.now(),
  );
  return { scroll, reports, refused, state, end: (r: Parameters<typeof onEnd>[0]) => onEnd(r) };
}
/** Points per ms over the last reports: what iOS sees when the finger is lifted. */
const speedAtEnd = (reports: Report[]) => {
  const [a, b] = [reports.at(-3)!, reports.at(-1)!];
  return Math.hypot(b[1] - a[1], b[2] - a[2]) / (b[3] - a[3]);
};

describe('PhoneScroll', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('an arrow pages: down means the finger goes up, fast and lifted while moving', () => {
    const { scroll, reports } = setup();
    expect(scroll.page('down', SCREEN)).toBe(true);
    // Held down, the key does not start a second finger.
    expect(scroll.page('down', SCREEN)).toBe(true);
    vi.advanceTimersByTime(400);
    expect(reports.map(([kind]) => kind).filter((k) => k !== 'move')).toEqual(['down', 'up']);
    expect(reports[0]![2] - reports.at(-1)![2]).toBeCloseTo(SCREEN.height * 0.3, -1.3);
    expect(reports.every((r) => r[1] === SCREEN.width / 2)).toBe(true);
    expect(speedAtEnd(reports)).toBeGreaterThan(1);
    reports.length = 0;
    for (const [direction, dx, dy] of [['up', 0, 1], ['left', 1, 0], ['right', -1, 0]] as const) {
      scroll.page(direction, SCREEN);
      vi.advanceTimersByTime(400);
      const [from, to] = [reports[0]!, reports.at(-1)!];
      expect([Math.sign(to[1] - from[1]), Math.sign(Math.round(to[2] - from[2]))], direction).toEqual([dx, dy]);
      reports.length = 0;
    }
  });

  it('one notch of the wheel is one short stroke at the mouse, never a tap', () => {
    const { scroll, reports } = setup();
    scroll.wheel({ x: 0, y: 100 }, { x: 120, y: 500 }, SCREEN);
    vi.advanceTimersByTime(300);
    expect(reports[0]).toMatchObject(['down', 120, 500, expect.any(Number)]);
    expect(reports.at(-1)![0]).toBe('up');
    expect(500 - reports.at(-1)![2]).toBeCloseTo(70, -1);
    expect(speedAtEnd(reports)).toBeGreaterThan(0.64);
  });

  it('notches in a row are one stroke that stays on the screen; those the other way wait for its end', () => {
    const { scroll, reports } = setup();
    for (let i = 0; i < 12; i += 1) {
      scroll.wheel({ x: 0, y: 100 }, { x: 5, y: 40 }, SCREEN);
      vi.advanceTimersByTime(16);
    }
    scroll.wheel({ x: 0, y: -100 }, { x: 5, y: 40 }, SCREEN);
    vi.advanceTimersByTime(500);
    expect(reports.filter(([kind]) => kind === 'down')).toHaveLength(1);
    expect(reports.filter(([kind]) => kind === 'up')).toHaveLength(1);
    expect(reports[0]!.slice(1, 3)).toEqual([25, 360]);
    expect(Math.min(...reports.map((r) => r[2]))).toBeCloseTo(60, -1);
  });

  it('adds up the small steps of a touchpad, and forgets a single one', () => {
    const { scroll, reports } = setup();
    scroll.wheel({ x: 0, y: -10 }, { x: 200, y: 300 }, SCREEN);
    vi.advanceTimersByTime(1000);
    scroll.wheel({ x: 0, y: -10 }, { x: 200, y: 300 }, SCREEN);
    expect(reports).toHaveLength(0);
    for (let i = 0; i < 3; i += 1) scroll.wheel({ x: 0, y: -10 }, { x: 200, y: 300 }, SCREEN);
    vi.advanceTimersByTime(500);
    expect(reports[0]![0]).toBe('down');
    expect(reports.at(-1)![2] - reports[0]![2]).toBeGreaterThanOrEqual(36);
  });

  it('stops when the finger is lifted from the other side, and says when it cannot start', () => {
    const { scroll, reports, refused, state, end } = setup();
    scroll.page('down', SCREEN);
    vi.advanceTimersByTime(20);
    end({ code: 'stopped', message: 'STOP' } as never);
    expect(refused).toHaveBeenCalledOnce();
    const count = reports.length;
    vi.advanceTimersByTime(500);
    expect(reports).toHaveLength(count);
    state.connected = false;
    expect(scroll.page('down', SCREEN)).toBe(false);
    expect(scroll.wheel({ x: 0, y: 100 }, { x: 1, y: 1 }, SCREEN)).toBe(false);
  });

  it('reads lines and pages of a wheel as pixels, and Shift as sideways', () => {
    expect(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1, shiftKey: false })).toEqual({ x: 0, y: 100 });
    expect(wheelPixels({ deltaX: 0, deltaY: 100, deltaMode: 0, shiftKey: true })).toEqual({ x: 100, y: 0 });
  });
});
