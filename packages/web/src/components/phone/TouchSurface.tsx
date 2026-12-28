// Pointer and keyboard layer over the phone picture that turns input into
// device actions: a click is a tap (or long-press / double-tap, per the mode);
// a drag is a Mirroir swipe with the user's own start/end points, and a flick
// (released while moving) pages (a click-drag in Long press mode;
// lib/gestures.ts). While the screen is focused, the arrow keys page like a
// flick (↑ = next item). Over USB the arrow keys scroll the way they point, from
// anywhere on the page, and so does the mouse wheel over the screen.
// Over USB, on a picture that takes live touches (FrameMeta.touch), the pointer is
// the finger itself in Tap mode: down, every move and up go out as they happen
// (lib/live-screen.ts), and iOS decides what it was.

import type { DeviceAction, FrameMeta } from '@iphone-ai/shared';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

import { distance, pointerToWindowPoint, windowPointToElement, type WindowPoint } from '../../lib/geometry';
import {
  flickAction,
  flickDirectionForKey,
  pointerGestureAction,
  releaseVelocity,
  RELEASE_WINDOW_MS,
  type PointerSample,
  type TouchMode,
} from '../../lib/gestures';
import { isTypingTarget, openDialog, useWindowKeydown } from '../../lib/hotkeys';
import { useI18n } from '../../lib/i18n';
import { liveScreen, type TouchHandle } from '../../lib/live-screen';
import { wheelPixels, type ScrollDirection } from '../../lib/phone-scroll';
import { useAppStore } from '../../state/store';
import { phoneScroll, reportTouchRefusal, scrollScreen, sendManualAction } from './phone-actions';

export type { TouchMode } from '../../lib/gestures';

export interface TouchSurfaceProps {
  /** The element showing the picture (screenshot <img> or live <canvas>); only its on-screen box is used. */
  imageRef: RefObject<HTMLElement | null>;
  meta: FrameMeta;
  natural: { width: number; height: number };
  mode: TouchMode;
  /** Arrow keys flick the screen while this surface has focus (Live Control). */
  keyboardFlicks?: boolean;
  onSent?: (result: { focusChanged: boolean } | null) => void;
}

interface Gesture {
  pointerId: number;
  startClient: { x: number; y: number };
  lastClient: { x: number; y: number };
  startPoint: WindowPoint;
  startTime: number;
  moved: boolean;
  /** Recent pointer positions (window points) for the release speed. */
  samples: PointerSample[];
  /** The finger on the iPhone while this is a live touch. */
  live: TouchHandle | null;
}

interface Ripple {
  id: number;
  x: number;
  y: number;
  long: boolean;
}

type Line = { from: { x: number; y: number }; to: { x: number; y: number } };

/** Over USB touches made while one is still being sent wait their turn, up to this many in all. */
const USB_MAX_TOUCHES = 3;
const FLICK_TRAIL_MS = 260;
const FLICK_KEYS = 'ArrowUp ArrowDown ArrowLeft ArrowRight';
const SCROLL_KEYS: Record<string, ScrollDirection> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** A key held down scrolls again after this time. */
const KEY_REPEAT_MS = 600;

let rippleSeq = 0;

export function TouchSurface({ imageRef, meta, natural, mode, keyboardFlicks = false, onSent }: TouchSurfaceProps) {
  const { t } = useI18n();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const usb = useAppStore((s) => s.status?.server.usb === true);
  const busy = useRef(false);
  const touches = useRef({ open: 0, last: Promise.resolve(true) });
  const flickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [trail, setTrail] = useState<Line | null>(null);
  const [flick, setFlick] = useState<Line | null>(null);
  const [ripples, setRipples] = useState<Ripple[]>([]);
  /** Where the finger of a live touch is. */
  const [finger, setFinger] = useState<{ x: number; y: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const hintId = useId();

  const geometry = meta.geometry;
  const pxPerPt = meta.pxPerPt;

  useEffect(
    () => () => {
      if (flickTimer.current) clearTimeout(flickTimer.current);
      gesture.current?.live?.cancel();
    },
    [],
  );

  const toLocal = (clientX: number, clientY: number) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: 0, y: 0 };
  };

  const map = (clientX: number, clientY: number, clampToImage: boolean): WindowPoint | null => {
    const img = imageRef.current;
    if (!img || !geometry || !pxPerPt) return null;
    const rect = img.getBoundingClientRect();
    return pointerToWindowPoint({
      clientX,
      clientY,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      natural,
      pxPerPt,
      windowPt: { width: geometry.widthPt, height: geometry.heightPt },
      clamp: clampToImage,
    });
  };

  /** Window point → position inside this surface (for drawing feedback). */
  const toSurface = (point: WindowPoint) => {
    const img = imageRef.current;
    if (!img || !pxPerPt) return null;
    const rect = img.getBoundingClientRect();
    const pos = windowPointToElement(point, { width: rect.width, height: rect.height }, natural, pxPerPt);
    if (!pos) return null;
    return toLocal(rect.left + pos.x, rect.top + pos.y);
  };

  const addRipple = (local: { x: number; y: number }, long: boolean) => {
    rippleSeq += 1;
    const ripple: Ripple = { id: rippleSeq, x: local.x, y: local.y, long };
    setRipples((list) => [...list.slice(-4), ripple]);
    setTimeout(() => setRipples((list) => list.filter((r) => r.id !== ripple.id)), long ? 950 : 500);
  };

  const send = async (action: DeviceAction) => {
    const queue = touches.current;
    const before = queue.open > 0 ? queue.last : null;
    queue.open += 1;
    busy.current = queue.open >= (usb ? USB_MAX_TOUCHES : 1);
    setSending(true);
    const sent = (async () => {
      // After one that failed, those waiting behind it are dropped: they were meant for another screen.
      if (before && !(await before)) return false;
      const result = await sendManualAction(action, { geometryId: geometry?.geometryId ?? null, frameSeq: meta.seq });
      onSent?.(result);
      return result?.ok === true;
    })();
    queue.last = sent.catch(() => false);
    try {
      await sent;
    } finally {
      queue.open -= 1;
      busy.current = queue.open >= (usb ? USB_MAX_TOUCHES : 1);
      setSending(queue.open > 0);
    }
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy.current || gesture.current) return;
    const point = map(e.clientX, e.clientY, false);
    if (!point) return;
    e.preventDefault();
    if (keyboardFlicks) e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    // One that is still being sent goes first.
    const live = meta.touch && mode === 'tap' && geometry && touches.current.open === 0 ? liveScreen.startTouch(point, geometry.geometryId, (refusal) => {
      gesture.current = null;
      setFinger(null);
      if (refusal) reportTouchRefusal(refusal);
    }) : null;
    if (live) setFinger(toLocal(e.clientX, e.clientY));
    gesture.current = {
      live,
      pointerId: e.pointerId,
      startClient: { x: e.clientX, y: e.clientY },
      lastClient: { x: e.clientX, y: e.clientY },
      startPoint: point,
      startTime: performance.now(),
      moved: false,
      samples: [{ point, t: performance.now() }],
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    g.lastClient = { x: e.clientX, y: e.clientY };
    const point = map(e.clientX, e.clientY, true);
    if (g.live) {
      if (point) g.live.move(point);
      setFinger(toLocal(e.clientX, e.clientY));
      return;
    }
    if (point) {
      const now = performance.now();
      g.samples.push({ point, t: now });
      // Keep one sample older than the release window as the reference.
      while (g.samples.length > 2 && g.samples[1]!.t <= now - RELEASE_WINDOW_MS) g.samples.shift();
    }
    if (!g.moved && distance(g.startClient, g.lastClient) > 8) g.moved = true;
    if (g.moved) setTrail({ from: toLocal(g.startClient.x, g.startClient.y), to: toLocal(e.clientX, e.clientY) });
  };

  const finish = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gesture.current = null;
    setTrail(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (g.live) {
      const to = cancelled ? null : map(e.clientX, e.clientY, true);
      if (to) g.live.up(to);
      else g.live.cancel();
      setFinger(null);
      return;
    }
    if (cancelled) return;

    const travelPx = distance(g.startClient, { x: e.clientX, y: e.clientY });
    const now = performance.now();
    const to = map(e.clientX, e.clientY, true);
    const action = pointerGestureAction({
      mode,
      from: g.startPoint,
      to,
      travelPx,
      elapsedMs: now - g.startTime,
      release: to ? releaseVelocity(g.samples, { point: to, t: now }) : null,
      window: geometry ? { width: geometry.widthPt, height: geometry.heightPt } : null,
    });
    if (!action) return;
    if (action.kind === 'swipe') showSwipe(action);
    else if (action.kind === 'drag') addRipple(toLocal(e.clientX, e.clientY), false);
    else addRipple(toLocal(g.startClient.x, g.startClient.y), action.kind === 'long_press');
    void send(action);
  };

  /** Briefly draws the swipe actually sent (a flick pages with a centred swipe). */
  const showSwipe = (action: Extract<DeviceAction, { kind: 'swipe' }>) => {
    const from = toSurface({ x: action.fromX, y: action.fromY });
    const to = toSurface({ x: action.toX, y: action.toY });
    if (!from || !to) return;
    setFlick({ from, to });
    addRipple(to, false);
    if (flickTimer.current) clearTimeout(flickTimer.current);
    flickTimer.current = setTimeout(() => setFlick(null), FLICK_TRAIL_MS);
  };

  const scrolledAt = useRef(-Infinity);
  useWindowKeydown(
    (e) => {
      const direction = SCROLL_KEYS[e.key];
      if (!direction || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTypingTarget(e.target)) return;
      // With a dialog open, only the phone inside it (the enlarged view).
      const dialog = openDialog();
      if (dialog && !dialog.contains(surfaceRef.current)) return;
      e.preventDefault();
      if (busy.current || gesture.current || (e.repeat && performance.now() - scrolledAt.current < KEY_REPEAT_MS)) return;
      scrolledAt.current = performance.now();
      void scrollScreen(direction);
    },
    { enabled: usb && keyboardFlicks },
  );

  const onWheel = useRef<(e: WheelEvent) => void>(() => undefined);
  onWheel.current = (e) => {
    if (e.ctrlKey) return;
    e.preventDefault();
    const point = map(e.clientX, e.clientY, true);
    if (!point || !geometry || gesture.current || busy.current) return;
    const delta = wheelPixels(e);
    if (meta.touch && phoneScroll.wheel(delta, point, { width: geometry.widthPt, height: geometry.heightPt, geometryId: geometry.geometryId })) return;
    const [along, back, forth] = Math.abs(delta.x) > Math.abs(delta.y) ? ([delta.x, 'left', 'right'] as const) : ([delta.y, 'up', 'down'] as const);
    if (Math.abs(along) >= 30) void scrollScreen(along > 0 ? forth : back);
  };
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !usb) return;
    // React's own listener could not keep the page from scrolling.
    const listener = (e: WheelEvent) => onWheel.current(e);
    surface.addEventListener('wheel', listener, { passive: false });
    return () => surface.removeEventListener('wheel', listener);
  }, [usb]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (usb || !keyboardFlicks || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const direction = flickDirectionForKey(e.key);
    if (!direction) return;
    // Arrow keys never scroll the page while the phone screen has focus.
    e.preventDefault();
    if (e.repeat || busy.current || gesture.current) return;
    const action = flickAction(direction, geometry ? { width: geometry.widthPt, height: geometry.heightPt } : null);
    if (!action || action.kind !== 'swipe') return;
    showSwipe(action);
    void send(action);
  };

  const line = trail ?? flick;

  return (
    <div
      ref={surfaceRef}
      className={[
        'absolute inset-0 touch-none select-none outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset',
        sending ? 'cursor-progress' : 'cursor-crosshair',
      ].join(' ')}
      role="application"
      aria-label={t('viewer.touch.surfaceLabel')}
      aria-describedby={keyboardFlicks ? hintId : undefined}
      aria-keyshortcuts={keyboardFlicks ? FLICK_KEYS : undefined}
      aria-busy={sending}
      tabIndex={keyboardFlicks ? 0 : undefined}
      data-touch-surface=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, false)}
      onPointerCancel={(e) => finish(e, true)}
      onKeyDown={onKeyDown}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onContextMenu={(e) => e.preventDefault()}
    >
      {line ? (
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
          <line
            x1={line.from.x}
            y1={line.from.y}
            x2={line.to.x}
            y2={line.to.y}
            stroke="rgb(10 132 255 / 0.85)"
            strokeWidth={4}
            strokeLinecap="round"
          />
          <circle cx={line.from.x} cy={line.from.y} r={8} fill="rgb(10 132 255 / 0.35)" stroke="white" strokeWidth={2} />
        </svg>
      ) : null}
      {finger ? (
        <span aria-hidden data-live-finger="" className="pointer-events-none absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/60 bg-white/25" style={{ left: finger.x, top: finger.y }} />
      ) : null}
      {ripples.map((r) => (
        <span key={r.id} className={`touch-ripple ${r.long ? 'touch-ripple--long' : ''}`} style={{ left: r.x, top: r.y }} />
      ))}
      {keyboardFlicks ? (
        <span id={hintId} className="sr-only">
          {t(usb ? 'viewer.flick.descriptionUsb' : 'viewer.flick.description')}
        </span>
      ) : null}
      {sending ? (
        <span className="pointer-events-none absolute top-2 start-1/2 -translate-x-1/2 rounded-full bg-black/70 px-2.5 py-1 text-[11px] text-white rtl:translate-x-1/2">
          {t('viewer.touch.sending')}
        </span>
      ) : keyboardFlicks && focused && !usb ? (
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-3 start-1/2 -translate-x-1/2 rounded-full bg-black/70 px-2.5 py-1 text-[11px] whitespace-nowrap text-white rtl:translate-x-1/2"
        >
          {t('viewer.flick.focusedHint')}
        </span>
      ) : null}
    </div>
  );
}
