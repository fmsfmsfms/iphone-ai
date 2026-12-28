// WebSocket /ws/screen: binary live frames relayed from LiveCapture. The
// integration tests drive LiveCapture with the FAKE capture helper
// (test/live-capture/fake-capture-helper.mjs) — no ScreenCaptureKit, no phone.

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';

import { silentLogger } from '../../src/core/logger.js';
import { decodeLiveFrameMessage, LiveCapture, LiveFrame, type ScreenDemand } from '../../src/device/live-capture.js';
import { REMOTE_SCREEN_MAX_FPS, SCREEN_WS_MAX_BUFFERED_BYTES, ScreenRelay, type ScreenSocket } from '../../src/http/ws-screen.js';
import { makeTempDir, sleep, waitFor } from '../helpers/context.js';
import { fakeHelper, fakeJpeg, type FakeHelper } from '../live-capture/helpers.js';
import {
  createHarness,
  LOCAL_HOST,
  LOCAL_ORIGIN,
  localHeaders,
  loginDesktop,
  loginRemote,
  REMOTE_ADDRESS,
  REMOTE_HOST,
  type Harness,
} from './harness.js';

class FakeFeed extends EventEmitter {
  current: LiveFrame | null = null;
  demand: ScreenDemand | null = null;
  keyRequests = 0;
  setDemand(demand: ScreenDemand): void {
    this.demand = demand;
  }
  requestKeyPicture(): void {
    this.keyRequests += 1;
  }
  latest(): LiveFrame | null {
    return this.current;
  }
  push(frame: LiveFrame): void {
    this.current = frame;
    this.emit('frame', frame);
  }
}

class FakeSocket implements ScreenSocket {
  readyState = 1;
  readonly OPEN = 1;
  bufferedAmount = 0;
  readonly sent: Buffer[] = [];
  terminated = false;
  send(data: Buffer, _options: { binary: boolean }, callback: (err?: Error) => void): void {
    this.sent.push(data);
    callback();
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
  seqs(): number[] {
    return this.sent.map((m) => decodeLiveFrameMessage(m).header.seq);
  }
}

/** One H.265 picture (USB). */
function video(seq: number, key = false): LiveFrame {
  const { meta } = frame(seq);
  return new LiveFrame({ ...meta, mimeType: 'video/hevc', key, codec: 'hev1.1.6.L150.B0' }, Buffer.from([0, 0, 0, 1, 2, 1]), { width: 410, height: 898 });
}

describe('ScreenRelay: video and sound over USB', () => {
  it('starts with a key picture and asks for one', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: false, video: true });
    feed.push(video(1));
    expect(socket.sent).toHaveLength(0);
    expect(feed.keyRequests).toBe(1);
    feed.push(video(2, true));
    feed.push(video(3));
    expect(socket.seqs()).toEqual([2, 3]);
    relay.close();
  });

  it('after a skipped picture waits for the next key picture', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: false, video: true });
    feed.push(video(1, true));
    socket.bufferedAmount = SCREEN_WS_MAX_BUFFERED_BYTES + 1;
    feed.push(video(2));
    socket.bufferedAmount = 0;
    feed.push(video(3));
    feed.push(video(4, true));
    feed.push(video(5));
    expect(socket.seqs()).toEqual([1, 4, 5]);
    relay.close();
  });

  it('does not leave out pictures for a remote session, which would break the video', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed, () => 1000);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: true, video: true });
    feed.push(video(1, true));
    for (let seq = 2; seq <= 30; seq += 1) feed.push(video(seq));
    expect(socket.sent).toHaveLength(30);
    relay.close();
  });

  it('asks for video only while every connection can show it', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    relay.add('a', new FakeSocket(), { remote: false, video: true });
    expect(feed.demand).toEqual({ video: true, sound: false });
    const other = new FakeSocket();
    const remove = relay.add('b', other, { remote: true });
    expect(feed.demand).toEqual({ video: false, sound: false });
    feed.push(video(1, true)); // still on its way
    expect(other.sent).toHaveLength(0);
    remove();
    expect(feed.demand).toEqual({ video: true, sound: false });
    relay.close();
  });

  it('plays the sound in one window only: the newest one on this computer', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    const [first, second, phone] = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
    relay.add('first', first, { remote: false });
    relay.add('second', second, { remote: false });
    relay.add('phone', phone, { remote: true });
    feed.emit('sound', Buffer.alloc(4));
    expect([first, second, phone].map((s) => s.sent.length)).toEqual([0, 0, 0]);
    relay.setSound('phone', true);
    expect(feed.demand).toEqual({ video: false, sound: true });
    feed.emit('sound', Buffer.alloc(4));
    relay.setSound('first', true);
    feed.emit('sound', Buffer.alloc(4));
    relay.setSound('second', true);
    feed.emit('sound', Buffer.from([1, 2, 3, 4]));
    expect([first, second, phone].map((s) => s.sent.length)).toEqual([1, 1, 1]);
    const message = second.sent[0]!;
    const headerLength = message.readUInt32BE(0);
    expect(JSON.parse(message.toString('utf8', 4, 4 + headerLength))).toEqual({ sound: true, rate: 48000, channels: 2 });
    expect([...message.subarray(4 + headerLength)]).toEqual([1, 2, 3, 4]);
    second.bufferedAmount = 1_000_000; // too late to play: left out
    feed.emit('sound', Buffer.alloc(4));
    expect(second.sent).toHaveLength(1);
    relay.close();
  });
});

function frame(seq: number): LiveFrame {
  return new LiveFrame(
    {
      seq,
      capturedAt: 1000 + seq,
      latencyMs: 3,
      widthPx: 730,
      heightPx: 1600,
      mimeType: 'image/jpeg',
      pxPerPt: 1.7805,
      geometry: null,
      source: 'screencapturekit',
      receivedAt: 1003 + seq,
    },
    fakeJpeg(seq),
    { width: 410, height: 898 },
  );
}

describe('ScreenRelay', () => {
  it('sends the latest frame on connect, then every new frame to local sessions', () => {
    const feed = new FakeFeed();
    feed.push(frame(1));
    const relay = new ScreenRelay(feed);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: false });
    expect(socket.seqs()).toEqual([1]);
    for (let seq = 2; seq <= 40; seq += 1) feed.push(frame(seq));
    expect(socket.seqs()).toHaveLength(40);
    expect(decodeLiveFrameMessage(socket.sent[0]!).jpeg.equals(fakeJpeg(1))).toBe(true);
  });

  it('skips frames (never queues) while a socket has more than 1.5 MB buffered, and keeps the connection', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    const slow = new FakeSocket();
    const fast = new FakeSocket();
    relay.add('slow', slow, { remote: false });
    relay.add('fast', fast, { remote: false });
    feed.push(frame(1));
    slow.bufferedAmount = SCREEN_WS_MAX_BUFFERED_BYTES + 1;
    feed.push(frame(2));
    feed.push(frame(3));
    slow.bufferedAmount = SCREEN_WS_MAX_BUFFERED_BYTES; // at the limit: sends again
    feed.push(frame(4));
    expect(slow.seqs()).toEqual([1, 4]);
    expect(fast.seqs()).toEqual([1, 2, 3, 4]);
    expect(slow.terminated).toBe(false);
    expect(relay.clientStats('slow')).toEqual({ sent: 2, skippedBackpressure: 2, skippedRate: 0 });
  });

  it(`caps remote sessions at ${REMOTE_SCREEN_MAX_FPS} fps`, () => {
    let now = 0;
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed, () => now);
    const remote = new FakeSocket();
    const local = new FakeSocket();
    relay.add('remote', remote, { remote: true });
    relay.add('local', local, { remote: false });
    // 30 fps for 3 seconds.
    for (let i = 1; i <= 90; i += 1) {
      now = Math.round(i * (1000 / 30));
      feed.push(frame(i));
    }
    expect(local.sent).toHaveLength(90);
    expect(remote.sent.length).toBeGreaterThanOrEqual(28);
    expect(remote.sent.length).toBeLessThanOrEqual(31);
    // Never two frames closer than the cap allows (minus the arrival tolerance).
    const times = remote.seqs().map((seq) => Math.round(seq * (1000 / 30)));
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(90);
  });

  it('does not write to closed sockets or resend a frame', () => {
    const feed = new FakeFeed();
    feed.push(frame(5));
    const relay = new ScreenRelay(feed);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: false });
    feed.push(frame(5));
    feed.push(frame(4));
    socket.readyState = 3;
    feed.push(frame(6));
    expect(socket.seqs()).toEqual([5]);
  });

  it('stops relaying after close and drops the feed subscription', () => {
    const feed = new FakeFeed();
    const relay = new ScreenRelay(feed);
    const socket = new FakeSocket();
    relay.add('a', socket, { remote: false });
    relay.close();
    expect(socket.terminated).toBe(true);
    expect(feed.listenerCount('frame')).toBe(0);
  });
});

function nextBinary(ws: WebSocket): Promise<Buffer> {
  return new Promise((resolve) => {
    ws.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
  });
}

describe('WebSocket /ws/screen (fake capture helper)', () => {
  let h: Harness;
  let helper: FakeHelper;
  let cookie: string;

  beforeEach(async () => {
    const dir = makeTempDir();
    helper = fakeHelper(dir, { jpegBytes: 2048 });
    h = await createHarness({
      live: ({ device, settings, hub }) =>
        new LiveCapture({
          device,
          settings,
          hub,
          log: silentLogger,
          helper: helper.command,
          timings: { tickMs: 50, stopDelayMs: 300 },
        }),
    });
    cookie = await loginDesktop(h);
  });

  afterEach(async () => {
    await h.close();
  });

  function startLive(): void {
    h.ctx.live.setViewerSource(() => 1);
    h.ctx.live.start();
  }

  it('requires a session and a matching Origin', async () => {
    await expect(h.local.app.injectWS('/ws/screen', { headers: { origin: LOCAL_ORIGIN, host: LOCAL_HOST } })).rejects.toThrow(/401/);
    await expect(
      h.local.app.injectWS('/ws/screen', { headers: { cookie, origin: 'http://evil.example', host: LOCAL_HOST } }),
    ).rejects.toThrow(/403/);
    await expect(h.local.app.injectWS('/ws/screen', { headers: { cookie, host: LOCAL_HOST } })).rejects.toThrow(/403/);
    // Percent-encoded spellings of the path get the same checks.
    await expect(h.local.app.injectWS('/ws%2Fscreen', { headers: { cookie, host: LOCAL_HOST } })).rejects.toThrow(/40[34]/);
  });

  describe('the user’s finger', () => {
    const connect = async (how: { cookie: string; origin: string; host: string }, server = h.local) => {
      const ws = await server.app.injectWS('/ws/screen', { headers: how });
      const refusals: Record<string, unknown>[] = [];
      ws.on('message', (data) => {
        const header = decodeLiveFrameMessage(data as Buffer).header as unknown as Record<string, unknown>;
        if ('touchRefused' in header) refusals.push(header);
      });
      return { ws, refusals, send: (message: unknown) => ws.send(JSON.stringify(message)) };
    };
    const local = () => connect({ cookie, origin: LOCAL_ORIGIN, host: LOCAL_HOST });
    const down = { touch: 'down', id: 1, x: 10, y: 20, geometryId: '402x874' };

    it('is passed on as it moves, and lifted when the window goes away', async () => {
      h.ctx.settings.mutate((draft) => {
        draft.permissions.manualControlEnabled = true;
      });
      const { ws, send } = await local();
      const { touch } = h.fakes;
      send({ ...down, x: 'a' }); // malformed
      send({ touch: 'down', id: 1, x: 10, y: 20 });
      send(down);
      send({ touch: 'move', id: 1, x: 11, y: 21 });
      send({ touch: 'move', id: 7, x: 0, y: 0 }); // not this touch
      send({ touch: 'up', id: 1, x: 12, y: 22 });
      send({ touch: 'move', id: 1, x: 0, y: 0 }); // it is over
      send({ ...down, id: 2 });
      await waitFor(() => touch.down.mock.calls.length === 2);
      const owner = touch.down.mock.calls[0]![0];
      expect(touch.down.mock.calls[0]).toEqual([owner, { x: 10, y: 20 }, expect.objectContaining({ actor: 'user', geometryId: '402x874', decision: expect.objectContaining({ verdict: 'allow' }) })]);
      expect(touch.move.mock.calls).toEqual([[owner, { x: 11, y: 21 }]]);
      expect(touch.up.mock.calls).toEqual([[owner, { x: 12, y: 22 }]]);
      expect(touch.cancel).not.toHaveBeenCalled();
      ws.terminate();
      await waitFor(() => touch.cancel.mock.calls.length === 1);
      expect(touch.cancel).toHaveBeenCalledWith(owner);
    });

    it('says so when it is not allowed, and then takes no more of it', async () => {
      const { ws, send, refusals } = await local();
      const { touch } = h.fakes;
      touch.move.mockImplementation(() => {
        throw Object.assign(new Error('Emergency stop is engaged.'), { code: 'stop_latched' });
      });
      send(down);
      send({ touch: 'move', id: 1, x: 11, y: 21 });
      send({ touch: 'move', id: 1, x: 12, y: 22 });
      send({ touch: 'up', id: 1, x: 12, y: 22 });
      await waitFor(() => refusals.length > 0);
      await sleep(50);
      expect(refusals).toEqual([{ touchRefused: 1, code: 'stop_latched', message: 'Emergency stop is engaged.' }]);
      expect(touch.move).toHaveBeenCalledTimes(1);
      expect(touch.up).not.toHaveBeenCalled();
      expect(touch.cancel).toHaveBeenCalledTimes(1);
      ws.terminate();
    });

    it('comes from a remote device only while remote control is on', async () => {
      await h.setPasscode();
      h.ctx.settings.mutate((draft) => {
        draft.remote.enabled = true;
        draft.remote.bindAddress = REMOTE_ADDRESS;
        draft.remote.allowRemoteControl = false;
      });
      const server = h.remoteServer();
      const login = await loginRemote(h, server);
      const { ws, send, refusals } = await connect({ cookie: login, origin: `http://${REMOTE_HOST}`, host: REMOTE_HOST }, server);
      send(down);
      await waitFor(() => refusals.length === 1);
      expect(refusals[0]).toMatchObject({ touchRefused: 1, code: 'view_only' });
      expect(h.fakes.touch.down).not.toHaveBeenCalled();
      ws.terminate();
    });
  });

  it('sends the latest frame immediately on connect, then streams new frames', async () => {
    startLive();
    await waitFor(() => h.ctx.live.latest() !== null, { message: 'no live frame from the fake helper' });
    let first: Promise<Buffer> | null = null;
    const ws = await h.local.app.injectWS(
      '/ws/screen',
      { headers: { cookie, origin: LOCAL_ORIGIN, host: LOCAL_HOST } },
      {
        onInit: (socket) => {
          first = nextBinary(socket);
        },
      },
    );
    const { header, jpeg } = decodeLiveFrameMessage(await first!);
    expect(header).toMatchObject({
      mimeType: 'image/jpeg',
      source: 'screencapturekit',
      widthPx: 730,
      heightPx: 1600,
      pxPerPt: 1.7805,
      // The harness device has no Mirroir geometry, so none is attached.
      geometry: null,
    });
    expect(header.receivedAt).toBeGreaterThanOrEqual(header.capturedAt);
    expect(jpeg.length).toBe(2048);
    expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);

    const seqs: number[] = [header.seq];
    ws.on('message', (data) => seqs.push(decodeLiveFrameMessage(data as Buffer).header.seq));
    await waitFor(() => seqs.length >= 6, { message: 'frames were not streamed' });
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    ws.terminate();
  });

  it('streams to remote sessions too (view-only sessions may watch)', async () => {
    await h.setPasscode();
    h.ctx.settings.mutate((draft) => {
      draft.remote.enabled = true;
      draft.remote.bindAddress = REMOTE_ADDRESS;
    });
    const remote = h.remoteServer();
    const remoteCookie = await loginRemote(h, remote);
    startLive();
    const ws = await remote.app.injectWS('/ws/screen', { headers: { cookie: remoteCookie, origin: `http://${REMOTE_HOST}`, host: REMOTE_HOST } });
    const received: number[] = [];
    const started = Date.now();
    ws.on('message', (data) => received.push(decodeLiveFrameMessage(data as Buffer).header.seq));
    await waitFor(() => received.length >= 3, { message: 'no frames on the remote listener' });
    await sleep(1000);
    const elapsed = (Date.now() - started) / 1000;
    // The fake helper produces 30 fps; remote viewers get at most 10.
    expect(received.length / elapsed).toBeLessThanOrEqual(REMOTE_SCREEN_MAX_FPS + 1);
    ws.terminate();
  });

  it('GET /api/screen/frame/latest serves the newer of the live JPEG and the polled PNG', async () => {
    const none = await h.local.app.inject({ method: 'GET', url: '/api/screen/frame/latest', headers: localHeaders(cookie) });
    expect(none.statusCode).toBe(404);

    startLive();
    await waitFor(() => h.ctx.live.latest() !== null);
    const liveRes = await h.local.app.inject({ method: 'GET', url: '/api/screen/frame/latest', headers: localHeaders(cookie) });
    expect(liveRes.statusCode).toBe(200);
    expect(liveRes.headers['content-type']).toBe('image/jpeg');
    expect(liveRes.headers['x-frame-source']).toBe('screencapturekit');
    expect(Number(liveRes.headers['x-frame-seq'])).toBeGreaterThan(0);

    const png = Buffer.from('polled png');
    h.fakes.device.getLatestFrame.mockReturnValue({ meta: { seq: 1_000_000, mimeType: 'image/png', source: 'mirroir-screenshot' }, data: png });
    const polledRes = await h.local.app.inject({ method: 'GET', url: '/api/screen/frame/latest', headers: localHeaders(cookie) });
    expect(polledRes.headers['content-type']).toBe('image/png');
    expect(polledRes.headers['x-frame-source']).toBe('mirroir-screenshot');
    expect(polledRes.headers['x-frame-seq']).toBe('1000000');
    expect(polledRes.rawPayload.equals(png)).toBe(true);
  });
});
