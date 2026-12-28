// A finger on the iPhone's screen, live: down, moves, up (iOS 27 and later).
// The message is the one that Apple's service for this takes; its fields were
// read from go-ios (ios/hid/digitizer.go), Copyright (c) 2019 danielpaulus, MIT
// License; see THIRD_PARTY_NOTICES.md.
//
// The iPhone takes touches only while it sends its screen, and it never
// answers: that a touch was sent does not say that it did anything.

import type { NetStack } from './net.js';
import { RemoteXpc } from './remote-xpc.js';
import { u64 } from './xpc.js';

export const TOUCH_SERVICE = 'com.apple.coredevice.hid.indigo';
const PHASE = { down: 0, move: 1, up: 2 } as const;
const EDGE = { none: 0, top: 1, left: 2, bottom: 3, right: 4 } as const;
/** A finger that comes down this close to the edge can start a gesture of iOS itself: Home, back, Control Center. */
const EDGE_PT = 20;
/** The service must read the last message before the connection closes. */
const CLOSE_MS = 100;

/** It takes about 15 ms; a lost attempt must not cost the user seconds. */
const OPEN_MS = 1500;

export interface TouchPoint {
  /** In points, on a screen of ptW × ptH. */
  x: number;
  y: number;
}

export class PhoneTouch {
  private held: { point: TouchPoint; edge: number } | null = null;

  private constructor(
    private readonly xpc: RemoteXpc,
    private readonly screen: { displayId: number; ptW: number; ptH: number },
  ) {}

  static async open(net: NetStack, port: number, screen: { displayId: number; ptW: number; ptH: number }): Promise<PhoneTouch> {
    return new PhoneTouch(await RemoteXpc.open(net, port, OPEN_MS), screen);
  }

  get closed(): boolean {
    return this.xpc.closed;
  }

  get isDown(): boolean {
    return this.held !== null;
  }

  down(point: TouchPoint): void {
    this.up();
    this.held = { point, edge: this.edgeAt(point) };
    this.send(PHASE.down);
  }

  move(point: TouchPoint): void {
    if (!this.held) return;
    this.held.point = point;
    this.send(PHASE.move);
  }

  up(point?: TouchPoint): void {
    if (!this.held) return;
    if (point) this.held.point = point;
    this.send(PHASE.up);
    this.held = null;
  }

  /** Lifts the finger first. */
  async close(): Promise<void> {
    this.up();
    if (!this.closed) await new Promise((resolve) => setTimeout(resolve, CLOSE_MS));
    this.xpc.close();
  }

  private edgeAt({ x, y }: TouchPoint): number {
    const { ptW, ptH } = this.screen;
    if (y >= ptH - EDGE_PT) return EDGE.bottom;
    if (y <= EDGE_PT) return EDGE.top;
    if (x <= EDGE_PT) return EDGE.left;
    return x >= ptW - EDGE_PT ? EDGE.right : EDGE.none;
  }

  private send(phase: number): void {
    if (!this.held || this.closed) return;
    const { point, edge } = this.held;
    const part = (value: number, size: number) => Math.min(1, Math.max(0, value / size));
    this.xpc.send({
      messageType: 'IndigoDigitizerEvent',
      payload: {
        pointOne: { x: part(point.x, this.screen.ptW), y: part(point.y, this.screen.ptH) },
        eventType: u64(phase),
        edge: u64(edge),
        target: u64(this.screen.displayId),
      },
      featureIdentifier: 'com.apple.coredevice.feature.remote.hid.digitizer',
    });
  }
}
