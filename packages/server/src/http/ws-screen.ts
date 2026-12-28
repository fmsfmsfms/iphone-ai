// WebSocket /ws/screen: relays live ScreenCaptureKit frames (JPEG) to UIs.
//
// Each message is binary: [4-byte BE uint32 H][H bytes UTF-8 JSON
// LiveFrameHeader][JPEG bytes] (see LiveFrameHeader in packages/shared). The
// latest frame is sent on connect. Viewers that cannot keep up are skipped
// (never queued): a frame is dropped for a connection whose socket still has
// more than 1.5 MB buffered. Remote sessions are capped at 10 fps.
// H.265 pictures (USB only) build on each other: a connection that missed one
// waits for the next key picture, and they are not capped for remote sessions.
// The iPhone's sound goes to one connection, so that two windows do not echo.
// Over USB the user's finger comes in here (LiveTouchMessage), beside the picture
// it is on; device/live-touch.ts applies the rules for input to every message.
// Authentication (cookie + Origin + Host) already happened in the security
// hook; any authenticated session may view. Viewing does not drive capture —
// the /ws `viewer` messages do (ScreenStream viewer tracking).

import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { WS_SCREEN_PATH, type LiveSoundHeader, type LiveTouchRefusal } from '@iphone-ai/shared';
import { z } from 'zod';

import { newId } from '../core/ids.js';
import type { LiveFrame, ScreenDemand } from '../device/live-capture.js';
import { evaluatePolicy } from '../policy/engine.js';
import { WS_CLOSE_SESSION_ENDED, type AuthSession } from './auth.js';
import { actorFor, type RouteDeps } from './guards.js';

/** Skip a frame for a connection whose socket has more than this queued. */
export const SCREEN_WS_MAX_BUFFERED_BYTES = 1.5 * 1024 * 1024;
/** Frame-rate cap for remote sessions (bandwidth over Tailscale / LAN). */
export const REMOTE_SCREEN_MAX_FPS = 10;
const REMOTE_MIN_INTERVAL_MS = 1000 / REMOTE_SCREEN_MAX_FPS;
/** Frames arrive on the capture clock; allow this much early arrival without exceeding the cap on average. */
const RATE_TOLERANCE_MS = 10;
const HEARTBEAT_MS = 30_000;
/** Sound that waits longer than this (about a second) is too late to play. */
const SOUND_MAX_BUFFERED_BYTES = 200_000;
const SOUND_HEADER = Buffer.from(JSON.stringify({ sound: true, rate: 48000, channels: 2 } satisfies LiveSoundHeader));

const MAX_MESSAGE_BYTES = 400;

const at = { id: z.number().int().nonnegative(), x: z.number().finite(), y: z.number().finite() };
const touchSchema = z.discriminatedUnion('touch', [
  z.object({ touch: z.literal('down'), ...at, geometryId: z.string().min(1).max(100) }),
  z.object({ touch: z.literal('move'), ...at }),
  z.object({ touch: z.literal('up'), ...at }),
  z.object({ touch: z.literal('cancel'), id: at.id }),
]);

/** The parts of a WebSocket the relay uses (a fake in unit tests). */
export interface ScreenSocket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: Buffer, options: { binary: boolean }, callback: (err?: Error) => void): void;
  terminate(): void;
}

/** Source of live frames (LiveCapture). */
export interface LiveFrameFeed {
  latest(): LiveFrame | null;
  on(event: 'frame', listener: (frame: LiveFrame) => void): unknown;
  off(event: 'frame', listener: (frame: LiveFrame) => void): unknown;
  on(event: 'sound', listener: (samples: Buffer) => void): unknown;
  off(event: 'sound', listener: (samples: Buffer) => void): unknown;
  setDemand?(demand: ScreenDemand): void;
  requestKeyPicture?(): void;
}

export interface ScreenClientStats {
  sent: number;
  skippedBackpressure: number;
  skippedRate: number;
}

interface ScreenClient extends ScreenClientStats {
  id: string;
  socket: ScreenSocket;
  remote: boolean;
  /** Remote rate cap: earliest time the next frame may go out. */
  nextAllowedAt: number;
  /** Last frame sent (never send the same or an older frame twice). */
  lastSeq: number;
  /** It can show H.265, and whether it must wait for a key picture. */
  video: boolean;
  needsKey: boolean;
  /** It is ready to play the iPhone's sound. */
  sound: boolean;
}

export type DeliveryOutcome = 'sent' | 'backpressure' | 'rate' | 'closed' | 'stale' | 'needs-key';

/** Fans live frames out to /ws/screen connections with per-connection backpressure. */
export class ScreenRelay {
  private readonly clients = new Map<string, ScreenClient>();
  private readonly onFrame = (frame: LiveFrame) => this.broadcast(frame);
  private readonly onSound = (samples: Buffer) => this.play(samples);
  private closed = false;

  constructor(
    private readonly feed: LiveFrameFeed,
    private readonly now: () => number = Date.now,
  ) {
    feed.on('frame', this.onFrame);
    feed.on('sound', this.onSound);
  }

  get size(): number {
    return this.clients.size;
  }

  /** Adds a connection and sends it the latest frame right away. Returns the remover. */
  add(id: string, socket: ScreenSocket, options: { remote: boolean; video?: boolean }): () => void {
    const client: ScreenClient = {
      id,
      socket,
      remote: options.remote,
      nextAllowedAt: 0,
      lastSeq: 0,
      video: options.video ?? false,
      needsKey: true,
      sound: false,
      sent: 0,
      skippedBackpressure: 0,
      skippedRate: 0,
    };
    this.clients.set(id, client);
    const latest = this.feed.latest();
    if (latest) this.deliver(client, latest, this.now());
    this.updateDemand();
    return () => {
      this.clients.delete(id);
      this.updateDemand();
    };
  }

  setSound(id: string, sound: boolean): void {
    const client = this.clients.get(id);
    if (!client || client.sound === sound) return;
    client.sound = sound;
    this.updateDemand();
  }

  private updateDemand(): void {
    if (this.closed) return;
    const clients = [...this.clients.values()];
    this.feed.setDemand?.({ video: clients.length > 0 && clients.every((c) => c.video), sound: clients.some((c) => c.sound) });
  }

  /** The newest window on this computer that can play it, else the newest remote one. */
  private play(samples: Buffer): void {
    const ready = [...this.clients.values()].filter((c) => c.sound && c.socket.readyState === c.socket.OPEN);
    const client = ready.findLast((c) => !c.remote) ?? ready.at(-1);
    if (!client || client.socket.bufferedAmount > SOUND_MAX_BUFFERED_BYTES) return;
    const length = Buffer.alloc(4);
    length.writeUInt32BE(SOUND_HEADER.length);
    client.socket.send(Buffer.concat([length, SOUND_HEADER, samples]), { binary: true }, () => undefined);
  }

  clientStats(id: string): ScreenClientStats | null {
    const client = this.clients.get(id);
    return client ? { sent: client.sent, skippedBackpressure: client.skippedBackpressure, skippedRate: client.skippedRate } : null;
  }

  broadcast(frame: LiveFrame): void {
    if (this.closed || this.clients.size === 0) return;
    const now = this.now();
    for (const client of this.clients.values()) this.deliver(client, frame, now);
  }

  private deliver(client: ScreenClient, frame: LiveFrame, now: number): DeliveryOutcome {
    const socket = client.socket;
    if (socket.readyState !== socket.OPEN) return 'closed';
    if (frame.meta.seq <= client.lastSeq) return 'stale';
    const video = frame.meta.mimeType === 'video/hevc';
    if (video && (!client.video || (client.needsKey && !frame.meta.key))) {
      if (client.video) this.feed.requestKeyPicture?.();
      return 'needs-key';
    }
    if (socket.bufferedAmount > SCREEN_WS_MAX_BUFFERED_BYTES) {
      client.skippedBackpressure += 1;
      client.needsKey = true;
      return 'backpressure';
    }
    client.needsKey = !video;
    if (client.remote && !video) {
      if (now < client.nextAllowedAt - RATE_TOLERANCE_MS) {
        client.skippedRate += 1;
        return 'rate';
      }
      client.nextAllowedAt = Math.max(now, client.nextAllowedAt) + REMOTE_MIN_INTERVAL_MS;
    }
    client.lastSeq = frame.meta.seq;
    client.sent += 1;
    socket.send(frame.message(), { binary: true }, (err) => {
      if (err) socket.terminate();
    });
    return 'sent';
  }

  close(): void {
    this.closed = true;
    this.feed.off('frame', this.onFrame);
    this.feed.off('sound', this.onSound);
    for (const client of this.clients.values()) client.socket.terminate();
    this.clients.clear();
  }
}

interface Connection {
  id: string;
  sessionId: string;
  socket: WebSocket;
  /** The touch that is going on, by the client's number. */
  touchId: number | null;
  alive: boolean;
}

export function registerScreenWebSocket(app: FastifyInstance, deps: RouteDeps): void {
  const { ctx, auth } = deps;
  const relay = new ScreenRelay(ctx.live);
  const connections = new Map<string, Connection>();
  const log = ctx.log.child('ws-screen');

  const heartbeat = setInterval(() => {
    for (const conn of connections.values()) {
      if (!auth.isActive(conn.sessionId)) {
        conn.socket.close(WS_CLOSE_SESSION_ENDED, 'Session ended');
        continue;
      }
      if (!conn.alive) {
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      try {
        conn.socket.ping();
      } catch {
        conn.socket.terminate();
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    relay.close();
    for (const conn of connections.values()) conn.socket.terminate();
    connections.clear();
  });

  const onTouch = (conn: Connection, session: AuthSession, message: z.infer<typeof touchSchema>): void => {
    if (message.touch !== 'down' && message.id !== conn.touchId) return; // it was refused before
    try {
      if (message.touch === 'cancel') {
        conn.touchId = null;
        ctx.touch.cancel(conn.id);
        return;
      }
      const point = { x: message.x, y: message.y };
      if (message.touch === 'up') {
        conn.touchId = null;
        ctx.touch.up(conn.id, point);
        return;
      }
      if (!auth.isActive(session.id) || !auth.canControl(session)) throw Object.assign(new Error('This session may only watch.'), { code: 'view_only' });
      if (message.touch === 'move') {
        ctx.touch.move(conn.id, point);
        return;
      }
      const { permissions } = ctx.settings.get();
      const actor = actorFor(session);
      const remoteControlAllowed = session.kind === 'remote' ? true : undefined;
      const decision = evaluatePolicy({ actor, action: { kind: 'tap', ...point }, mode: permissions.controlMode, permissions, stopLatched: ctx.device.isStopLatched, remoteControlAllowed });
      ctx.touch.down(conn.id, point, { actor, geometryId: message.geometryId, decision, remoteControlAllowed });
      conn.touchId = message.id;
    } catch (err) {
      conn.touchId = null;
      ctx.touch.cancel(conn.id);
      const code = (err as { code?: unknown }).code;
      const refusal: LiveTouchRefusal = { touchRefused: message.id, code: typeof code === 'string' ? code : 'tool_failed', message: err instanceof Error ? err.message : String(err) };
      const header = Buffer.from(JSON.stringify(refusal));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      if (conn.socket.readyState === conn.socket.OPEN) conn.socket.send(Buffer.concat([length, header, Buffer.alloc(1)]), { binary: true }, () => undefined);
    }
  };

  app.get(WS_SCREEN_PATH, { websocket: true }, (socket, request) => {
    const session = request.authSession;
    if (!session) {
      socket.close(WS_CLOSE_SESSION_ENDED, 'Unauthenticated');
      return;
    }
    const conn: Connection = { id: newId('wss'), sessionId: session.id, socket, touchId: null, alive: true };
    connections.set(conn.id, conn);
    const untrack = auth.trackSocket(session.id, (code, reason) => socket.close(code, reason));
    socket.on('pong', () => {
      conn.alive = true;
    });
    // {"sound":bool} says whether it can play sound now; {"key":true} asks for a key picture;
    // {"touch":…} is the user's finger.
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      conn.alive = true;
      if (isBinary || data.length > MAX_MESSAGE_BYTES) return;
      try {
        const message = JSON.parse(data.toString('utf8')) as { sound?: unknown; key?: unknown; touch?: unknown };
        if (message.touch !== undefined) {
          const touch = touchSchema.safeParse(message);
          if (touch.success) onTouch(conn, session, touch.data);
          return;
        }
        const { sound, key } = message;
        if (typeof sound === 'boolean') relay.setSound(conn.id, sound);
        if (key === true) ctx.live.requestKeyPicture();
      } catch {
        // not for us
      }
    });
    let remove: (() => void) | null = null;
    socket.on('close', () => {
      const stats = relay.clientStats(conn.id);
      connections.delete(conn.id);
      ctx.touch.cancel(conn.id);
      untrack();
      remove?.();
      if (stats) log.debug('Live screen viewer disconnected', { connection: conn.id, ...stats });
    });
    socket.on('error', (err) => {
      log.debug('Live screen WebSocket error', { connection: conn.id, error: err.message });
    });
    remove = relay.add(conn.id, socket, { remote: session.kind === 'remote', video: (request.query as { video?: unknown }).video === '1' });
  });
}
