// A finger that the user holds on the iPhone's screen right now — WINDOWS ONLY
// (USB). The window reports it as it moves (http/ws-screen.ts), and every report
// goes on to the iPhone at once (LiveCapture → bridge/stream.ts), past the
// queue of finished gestures. The same rules apply as in DeviceController.
// perform(), checked again for every report: the emergency stop, a turned-off
// switch or an AI task that takes over lift the finger.
//
// There is one finger. It is lifted when its window goes away, before any other
// input, and by bridge/stream.ts when no report has come for a while.

import type { DeviceAction } from '@iphone-ai/shared';

import { DeviceError, type ActionContext, type DeviceController } from './device-controller.js';
import type { LiveCapture } from './live-capture.js';

/** The window reports a resting finger every 250 ms; after this it is gone. bridge/stream.ts lifts it after the same time. */
export const TOUCH_SILENCE_MS = 1500;
/** Up to here a finger rests: the same as iOS allows for a tap. */
const SLOP_PT = 10;
const LONG_PRESS_MS = 500;

export interface TouchPoint {
  x: number;
  y: number;
}

interface Finger {
  owner: string;
  ctx: ActionContext;
  from: TouchPoint;
  at: TouchPoint;
  size: { width: number; height: number };
  startedAt: number;
  seenAt: number;
  /** When it first left its place. */
  movedAt: number | null;
}

type TouchDevice = Pick<DeviceController, 'assertTouch' | 'finishTouch' | 'on'>;
type TouchSender = Pick<LiveCapture, 'sendTouch'>;

export class LiveTouch {
  private finger: Finger | null = null;

  constructor(
    private readonly device: TouchDevice,
    private readonly sender: TouchSender,
    private readonly now: () => number = Date.now,
  ) {
    device.on('lift', () => this.cancel());
  }

  /** Throws a DeviceError when it is not allowed; nothing was sent then. */
  down(owner: string, point: TouchPoint, ctx: ActionContext): void {
    const other = this.finger;
    if (other && other.owner !== owner && this.now() - other.seenAt < TOUCH_SILENCE_MS) throw new DeviceError('The iPhone is being touched from another window.', 'lease_conflict');
    this.cancel();
    const size = this.device.assertTouch({ kind: 'tap', ...point }, ctx, true);
    if (!this.sender.sendTouch('down', point)) throw new DeviceError('The live picture is not ready for touches. Try again.', 'not_connected');
    const now = this.now();
    this.finger = { owner, ctx, from: point, at: point, size, startedAt: now, seenAt: now, movedAt: null };
  }

  /** Also reports that the finger rests. Throws when it is not allowed any more; the finger is lifted then. */
  move(owner: string, point: TouchPoint): void {
    const finger = this.track(owner, point);
    if (!finger) return;
    try {
      this.device.assertTouch({ kind: 'tap', ...finger.at }, finger.ctx, false);
      if (!this.sender.sendTouch('move', finger.at)) throw new DeviceError('The live picture ended during the touch.', 'not_connected');
    } catch (err) {
      this.lift(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  up(owner: string, point: TouchPoint): void {
    if (this.track(owner, point)) this.lift(null);
  }

  /** Lifts the finger where it is: of one window, or whoever's it is. */
  cancel(owner?: string): void {
    if (this.finger && (owner === undefined || this.finger.owner === owner)) this.lift('The touch was ended early.');
  }

  private track(owner: string, { x, y }: TouchPoint): Finger | null {
    const finger = this.finger;
    if (!finger || finger.owner !== owner) return null;
    finger.at = { x: Math.min(finger.size.width, Math.max(0, x)), y: Math.min(finger.size.height, Math.max(0, y)) };
    finger.seenAt = this.now();
    if (distance(finger.from, finger.at) > SLOP_PT) finger.movedAt ??= finger.seenAt;
    return finger;
  }

  private lift(problem: string | null): void {
    const finger = this.finger;
    if (!finger) return;
    this.finger = null;
    const sent = this.sender.sendTouch('up', finger.at);
    const failure = problem ?? (sent ? null : 'The live picture ended during the touch.');
    this.device.finishTouch(asAction(finger, this.now()), finger.ctx, failure, this.now() - finger.startedAt);
  }
}

const distance = (a: TouchPoint, b: TouchPoint) => Math.hypot(a.x - b.x, a.y - b.y);

/** What the finger did, for the activity log and the recorder. */
function asAction({ from, at, startedAt, movedAt }: Finger, now: number): DeviceAction {
  const durationMs = Math.round(now - startedAt);
  if (movedAt === null) return durationMs < LONG_PRESS_MS ? { kind: 'tap', ...from } : { kind: 'long_press', ...from, durationMs };
  const ends = { fromX: from.x, fromY: from.y, toX: at.x, toY: at.y, durationMs };
  // Held before it moved, or back where it began: that is no swipe that could be repeated.
  return { kind: movedAt - startedAt >= LONG_PRESS_MS || distance(from, at) <= SLOP_PT ? 'drag' : 'swipe', ...ends };
}
