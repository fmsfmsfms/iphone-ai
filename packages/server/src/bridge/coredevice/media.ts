// The iPhone's screen and sound through the tunnel (iOS 27 and later): starts
// and stops the two streams, tells the iPhone that they arrive, and hands out
// whole pictures and plain sound. While the screen comes, a finger can be put on
// it (touch.ts).
//
// While the sound stream runs, the iPhone itself is silent. It plays again when
// the stream is stopped, or some seconds after this process is gone.

import { randomUUID } from 'node:crypto';

import { UsbError, type UsbDevice, type UsbMux } from '../usb.js';
import { EldDecoder, FRAME_SAMPLES } from './aac-eld.js';
import { controlPhone, type ControlOutcome, type ControlRequest } from './control.js';
import { coreDeviceRequest, DISPLAY_SERVICE, startStream, stopStreams, type MediaStream } from './display.js';
import { HevcAssembler, type Picture } from './hevc.js';
import type { UdpSocket } from './net.js';
import { listServices } from './remote-xpc.js';
import { PhoneTouch, TOUCH_SERVICE, type TouchPoint } from './touch.js';
import { openTunnel, type Tunnel } from './tunnel.js';

const INFO_SERVICE = 'com.apple.coredevice.deviceinfo';
const REPORT_MS = 1000;
/** What the reports are checked at. */
const CHECK_MS = 250;
/** With nothing changing on screen no pictures come: ask for one now and then, so the app sees that the stream lives. */
const IDLE_PICTURE_MS = 1000;
const KEY_REQUEST_GAP_MS = 250;
/** The iPhone reports about each stream every second. */
const SILENCE_MS = 5000;
/** The iPhone drops touches that come sooner after the start of the video. */
const TOUCH_SETTLE_MS = 500;
/** While there is no connection for touches, the user cannot scroll or drag: try again soon. */
const TOUCH_RETRY_MS = 1000;
/** A finger that nothing was heard of for this long is lifted (the same as in device/live-touch.ts). */
const TOUCH_SILENCE_MS = 1500;
/** Sound goes out in pieces of 20 ms. */
const FRAMES_PER_PIECE = 2;

export interface Screen {
  displayId: number;
  /** Size in points and pixels, as the display is built. */
  ptW: number;
  ptH: number;
  pxW: number;
  pxH: number;
  /** The picture is upright as it comes. */
  upright: boolean;
}

interface Running {
  stream: MediaStream;
  sessionId: string;
  socket: UdpSocket;
  timer: NodeJS.Timeout;
  highest: number;
  lastPacketAt: number;
  lastPictureAt: number;
  lastKeyRequestAt: number;
  pictures: HevcAssembler | null;
}

export interface MediaEvents {
  picture(picture: Picture, codec: string, screen: Screen): void;
  /** 16-bit stereo at 48 kHz. */
  sound(samples: Buffer): void;
  /** The iPhone does not take touches this way. */
  noTouch(error: unknown): void;
  closed(): void;
}

export class PhoneMedia {
  private readonly running: { video: Running | null; audio: Running | null } = { video: null, audio: null };
  private readonly lastReportAt = { video: 0, audio: 0 };
  private readonly touchPort: number | null;
  private touch: PhoneTouch | null = null;
  private touchScreen: Screen | null = null;
  private openTouchAt = Infinity;
  private lastTouchAt = 0;
  private touchClosing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly tunnel: Tunnel,
    private readonly displayPort: number,
    private readonly infoPort: number,
    private readonly services: ReadonlyMap<string, number>,
    private readonly events: MediaEvents,
  ) {
    this.touchPort = services.get(TOUCH_SERVICE) ?? null;
    tunnel.onClose(() => {
      for (const kind of ['video', 'audio'] as const) this.drop(kind);
      events.closed();
    });
  }

  static async open(usb: UsbMux, device: UsbDevice, events: MediaEvents): Promise<PhoneMedia> {
    const tunnel = await openTunnel(usb, device);
    try {
      const services = await listServices(tunnel.net, tunnel.servicePort);
      const [display, info] = [services.get(DISPLAY_SERVICE), services.get(INFO_SERVICE)];
      if (!display || !info) throw new UsbError('refused', 'Smooth video and sound need iOS 27 with Developer Mode.');
      return new PhoneMedia(tunnel, display, info, services, events);
    } catch (err) {
      tunnel.close();
      throw err;
    }
  }

  isRunning(kind: 'video' | 'audio'): boolean {
    return this.running[kind] !== null;
  }

  /** The display that is on: a foldable iPhone has two. */
  async screen(): Promise<Screen | null> {
    const { displays } = await coreDeviceRequest(this.tunnel.net, this.infoPort, 'com.apple.coredevice.feature.getdisplayinfo', null, {});
    for (const display of Array.isArray(displays) ? displays : []) {
      const d = display as { active?: unknown; external?: unknown; displayId?: unknown; pointScale?: unknown; currentOrientation?: unknown; currentMode?: { size?: unknown } };
      const [pxW, pxH] = Array.isArray(d.currentMode?.size) ? (d.currentMode.size as number[]) : [];
      const scale = Number(d.pointScale);
      if (d.active !== true || d.external === true || !pxW || !pxH || !(scale > 0)) continue;
      return { displayId: Number(d.displayId), pxW, pxH, ptW: Math.round(pxW / scale), ptH: Math.round(pxH / scale), upright: d.currentOrientation === 'rot0' };
    }
    return null;
  }

  async startVideo(screen: Screen): Promise<void> {
    const pictures = new HevcAssembler();
    this.touchScreen = screen;
    await this.start('video', pictures, screen.displayId, (run, sequence, marker, payload) => {
      const picture = pictures.push(sequence, marker, payload);
      if (picture && pictures.codec) {
        run.lastPictureAt = Date.now();
        this.events.picture(picture, pictures.codec, screen);
      } else if (marker && pictures.needsKey) this.requestKeyPicture();
    });
    this.openTouchAt = Date.now() + TOUCH_SETTLE_MS;
  }

  /** The App Switcher and opening an app, in the tunnel of the video. */
  control(request: ControlRequest): Promise<ControlOutcome | null> {
    return controlPhone(this.tunnel.net, this.services, request);
  }

  /** Touches reach the iPhone now. */
  get takesTouches(): boolean {
    return this.touch !== null && !this.touch.closed;
  }

  /** A finger on the screen that the video shows. */
  sendTouch(phase: 'down' | 'move' | 'up', point: TouchPoint): void {
    this.lastTouchAt = Date.now();
    if (this.takesTouches) this.touch![phase](point);
  }

  private checkTouch(now: number): void {
    if (this.touch?.closed) this.touch = null;
    if (this.touch?.isDown && now - this.lastTouchAt > TOUCH_SILENCE_MS) this.touch.up();
    if (this.touch || this.touchPort === null || now < this.openTouchAt) return;
    const run = this.running.video;
    this.openTouchAt = Infinity; // until this attempt has ended
    PhoneTouch.open(this.tunnel.net, this.touchPort, this.touchScreen!).then(
      (touch) => {
        // Touches belong to one start of the video: the iPhone forgets them with it.
        if (run && this.running.video === run) {
          this.touch = touch;
          this.openTouchAt = 0;
        }
        else void touch.close();
      },
      (err: unknown) => {
        this.openTouchAt = Date.now() + TOUCH_RETRY_MS;
        this.events.noTouch(err);
      },
    );
  }

  async startAudio(): Promise<void> {
    const decoder = new EldDecoder();
    let piece: Buffer[] = [];
    await this.start('audio', null, undefined, (_run, _sequence, _marker, payload) => {
      const samples = Buffer.alloc(FRAME_SAMPLES * 4);
      try {
        const [left, right] = decoder.decode(payload);
        for (let i = 0; i < FRAME_SAMPLES; i += 1) {
          samples.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(left[i]! * 32767))), i * 4);
          samples.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(right[i]! * 32767))), i * 4 + 2);
        }
      } catch {
        // A damaged frame is a gap of 10 ms.
      }
      piece.push(samples);
      if (piece.length < FRAMES_PER_PIECE) return;
      this.events.sound(Buffer.concat(piece));
      piece = [];
    });
  }

  private async start(kind: 'video' | 'audio', pictures: HevcAssembler | null, displayId: number | undefined, onMedia: (run: Running, sequence: number, marker: boolean, payload: Buffer) => void): Promise<void> {
    let run: Running | null = null;
    const early: Buffer[] = [];
    const receive = (packet: Buffer) => {
      if (!run) {
        if (early.length < 500) early.push(Buffer.from(packet));
        return;
      }
      if (packet.length < 12 || packet[0]! >> 6 !== 2) return;
      run.lastPacketAt = Date.now();
      const type = packet[1]! & 127;
      if (type >= 72 && type <= 79) return;
      const sequence = packet.readUInt16BE(2);
      run.highest = sequence;
      let at = 12 + (packet[0]! & 15) * 4;
      if (packet[0]! & 16 && at + 4 <= packet.length) at += 4 + packet.readUInt16BE(at + 2) * 4;
      if (at < packet.length) onMedia(run, sequence, (packet[1]! & 128) !== 0, packet.subarray(at));
    };
    const socket = this.tunnel.net.udp(receive);
    const sessionId = randomUUID();
    try {
      const stream = await startStream(this.tunnel.net, this.displayPort, kind, socket.port, sessionId, { displayId });
      const now = Date.now();
      run = { stream, sessionId, socket, pictures, highest: 0, lastPacketAt: now, lastPictureAt: now, lastKeyRequestAt: now, timer: setInterval(() => this.report(kind), CHECK_MS) };
      this.running[kind] = run;
      for (const packet of early.splice(0)) receive(packet);
    } catch (err) {
      socket.close();
      throw err;
    }
  }

  requestKeyPicture(): void {
    const run = this.running.video;
    if (!run || Date.now() - run.lastKeyRequestAt < KEY_REQUEST_GAP_MS) return;
    run.lastKeyRequestAt = Date.now();
    const packet = Buffer.alloc(12);
    packet.writeUInt32BE(0x81ce0002, 0);
    packet.writeUInt32BE(run.stream.ssrc, 4);
    packet.writeUInt32BE(run.stream.remoteSsrc, 8);
    this.sendReport(run, packet);
  }

  private report(kind: 'video' | 'audio'): void {
    const run = this.running[kind];
    if (!run) return;
    const now = Date.now();
    if (now - run.lastPacketAt > SILENCE_MS) {
      this.drop(kind);
      return;
    }
    if (run.pictures && now - run.lastPictureAt >= IDLE_PICTURE_MS && now - run.lastKeyRequestAt >= IDLE_PICTURE_MS) this.requestKeyPicture();
    if (kind === 'video') this.checkTouch(now);
    if (now - this.lastReportAt[kind] < REPORT_MS) return;
    this.lastReportAt[kind] = now;
    this.sendReport(run);
  }

  /** A receiver report (RFC 3550): nothing lost. Without them the iPhone ends the stream. */
  private sendReport(run: Running, extra: Buffer = Buffer.alloc(0)): void {
    const report = Buffer.alloc(32);
    report.writeUInt32BE(0x81c90007, 0);
    report.writeUInt32BE(run.stream.ssrc, 4);
    report.writeUInt32BE(run.stream.remoteSsrc, 8);
    report.writeUInt32BE(run.highest, 16);
    run.socket.send(Buffer.concat([report, extra]), run.stream.remotePort);
  }

  private drop(kind: 'video' | 'audio'): Running | null {
    const run = this.running[kind];
    if (!run) return null;
    if (kind === 'video' && this.touch) {
      this.touchClosing = this.touch.close();
      this.touch = null;
    }
    clearInterval(run.timer);
    run.socket.close();
    this.running[kind] = null;
    return run;
  }

  /** Only stops listening: the iPhone ends the stream itself when the reports stay away. */
  stopVideo(): void {
    this.drop('video');
  }

  /** Stops both streams at once, so that the iPhone plays its own sound again. */
  async stopAll(): Promise<void> {
    const runs = [this.drop('video'), this.drop('audio')];
    const run = runs[0] ?? runs[1];
    if (run) await stopStreams(this.tunnel.net, this.displayPort, run.sessionId).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.stopAll();
    await this.touchClosing;
    this.tunnel.close();
  }
}
