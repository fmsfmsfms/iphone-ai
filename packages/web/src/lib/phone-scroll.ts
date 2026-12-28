// Scrolls the iPhone with a finger that the app moves itself: one page for an
// arrow, and as far as the wheel was turned for the mouse. The finger goes the
// way of a live touch (lib/live-screen.ts), so this works only on pictures that
// take live touches (FrameMeta.touch, over USB). It is lifted while it still
// moves, like a real one: lists glide on and video feeds go to the next video.

import type { LiveTouchRefusal } from '@iphone-ai/shared';

import type { Size, WindowPoint } from './geometry';
import type { TouchHandle } from './live-screen';

/** Where to go in what is shown: `down` is further down, or the next video. */
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

const TICK_MS = 8;
/** An arrow moves the finger over this part of the screen, in this time. */
const PAGE = { x: 0.5, y: 0.3 } as const;
const PAGE_MS = 160;
/** One notch of the wheel is 100 px; the finger moves this far for it. */
const PT_PER_PX = 0.7;
const MIN_SPEED = 0.65;
/** Turned faster than that, the finger catches up within this time. */
const CATCH_UP_MS = 150;
/** Less than this could be a tap for iOS. */
const MIN_TRAVEL_PT = 40;
/** The small steps of a touchpad count together until they are worth a finger. */
const START_PT = 18;
const START_WITHIN_MS = 200;
/** iOS has gestures of its own at the edges. */
const MARGIN = { x: 25, y: 60 } as const;
const ROOM_PT = 300;

export interface ScrollScreen extends Size {
  geometryId: string;
}

type Axis = 'x' | 'y';
type StartTouch = (point: WindowPoint, geometryId: string, onEnd: (refusal: LiveTouchRefusal | null) => void) => TouchHandle | null;

interface Stroke {
  finger: TouchHandle;
  at: WindowPoint;
  axis: Axis;
  sign: 1 | -1;
  /** Points still to go, and the points left before the edge. */
  left: number;
  room: number;
  /** Fixed for a page (points per ms); null: follows the wheel. */
  speed: number | null;
  movedAt: number;
  timer: ReturnType<typeof setInterval>;
}

export class PhoneScroll {
  private stroke: Stroke | null = null;
  private turned = { axis: 'y' as Axis, pt: 0, at: -Infinity };

  constructor(
    private readonly startTouch: StartTouch,
    private readonly onRefused: (refusal: LiveTouchRefusal) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** False when the iPhone takes no live touch now. While a finger is still moving, nothing more is done. */
  page(direction: ScrollDirection, screen: ScrollScreen): boolean {
    if (this.stroke) return true;
    const axis: Axis = direction === 'left' || direction === 'right' ? 'x' : 'y';
    // The finger goes the other way than the content's place.
    const sign = direction === 'down' || direction === 'right' ? -1 : 1;
    const travel = PAGE[axis] * (axis === 'x' ? screen.width : screen.height);
    const from = { x: screen.width / 2, y: screen.height / 2 };
    from[axis] -= (sign * travel) / 2;
    return this.start(from, screen, { axis, sign, left: travel, room: travel, speed: travel / PAGE_MS });
  }

  /** A turn of the wheel in CSS pixels, with the mouse at this place. False when the iPhone takes no live touch now. */
  wheel(delta: { x: number; y: number }, point: WindowPoint, screen: ScrollScreen): boolean {
    const axis: Axis = Math.abs(delta.x) > Math.abs(delta.y) ? 'x' : 'y';
    const pt = delta[axis] * PT_PER_PX;
    if (!pt) return true;
    const running = this.stroke;
    if (running) {
      if (running.speed === null && running.axis === axis && running.sign === -Math.sign(pt)) running.left = Math.min(running.room, running.left + Math.abs(pt));
      return true;
    }
    const { turned } = this;
    const goesOn = turned.axis === axis && turned.pt * pt > 0 && this.now() - turned.at < START_WITHIN_MS;
    this.turned = { axis, pt: (goesOn ? turned.pt : 0) + pt, at: this.now() };
    const wanted = Math.abs(this.turned.pt);
    if (wanted < START_PT) return true;
    this.turned = { axis, pt: 0, at: -Infinity };

    const sign = pt > 0 ? -1 : 1;
    const from = { x: clamp(point.x, MARGIN.x, screen.width - MARGIN.x), y: clamp(point.y, MARGIN.y, screen.height - MARGIN.y) };
    const [low, high] = [MARGIN[axis], (axis === 'x' ? screen.width : screen.height) - MARGIN[axis]];
    const needed = Math.min(ROOM_PT, high - low);
    from[axis] = sign < 0 ? Math.max(from[axis], low + needed) : Math.min(from[axis], high - needed);
    const room = sign < 0 ? from[axis] - low : high - from[axis];
    return this.start(from, screen, { axis, sign, left: Math.min(room, Math.max(MIN_TRAVEL_PT, wanted)), room, speed: null });
  }

  private start(from: WindowPoint, screen: ScrollScreen, way: Pick<Stroke, 'axis' | 'sign' | 'left' | 'room' | 'speed'>): boolean {
    let stroke: Stroke | null = null;
    // Lifted from the other side: refused, or the user's own finger is there now.
    const finger = this.startTouch({ ...from }, screen.geometryId, (refusal) => {
      if (stroke) this.end(stroke);
      if (refusal) this.onRefused(refusal);
    });
    if (!finger) return false;
    stroke = { finger, at: from, ...way, movedAt: this.now(), timer: setInterval(() => this.step(stroke!), TICK_MS) };
    this.stroke = stroke;
    return true;
  }

  private step(stroke: Stroke): void {
    const now = this.now();
    const speed = stroke.speed ?? Math.max(MIN_SPEED, stroke.left / CATCH_UP_MS);
    const step = speed * (now - stroke.movedAt);
    // A last step that is shorter than the others would look like braking to iOS.
    const last = stroke.left < step * 1.5;
    stroke.movedAt = now;
    stroke.left -= step;
    stroke.room -= step;
    stroke.at[stroke.axis] += stroke.sign * step;
    if (!last) {
      stroke.finger.move({ ...stroke.at });
      return;
    }
    this.end(stroke);
    stroke.finger.up({ ...stroke.at });
  }

  private end(stroke: Stroke): void {
    clearInterval(stroke.timer);
    if (this.stroke === stroke) this.stroke = null;
  }
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** A wheel event in CSS pixels: some mice report lines or pages. */
export function wheelPixels({ deltaX, deltaY, deltaMode, shiftKey }: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey'>): { x: number; y: number } {
  const unit = deltaMode === 1 ? 100 / 3 : deltaMode === 2 ? 300 : 1;
  // With Shift the wheel goes sideways, as in every window.
  return shiftKey && !deltaX ? { x: deltaY * unit, y: 0 } : { x: deltaX * unit, y: deltaY * unit };
}
