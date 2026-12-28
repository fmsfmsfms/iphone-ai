// The iPhone's sound and video in the browser, with a simulated audio device and
// video decoder: nothing here plays or decodes anything.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appStore, reduceBootstrap, registerViewer, resetStoreForTests } from '../state/store';
import { makeBootstrap, makeSettings, makeStream } from '../test/fixtures';
import { LiveScreenClient, type SocketLike } from './live-screen';
import { PhoneSound } from './phone-sound';
import type { CreateVideoPlayer } from './video-player';

class FakeAudio {
  state: AudioContextState = 'suspended';
  currentTime = 10;
  destination = {};
  onstatechange: (() => void) | null = null;
  readonly starts: number[] = [];
  readonly buffers: Float32Array[][] = [];
  allowed = false;
  resume = vi.fn(async () => {
    if (this.allowed) this.change('running');
  });
  close = vi.fn(async () => undefined);
  change(state: AudioContextState): void {
    this.state = state;
    this.onstatechange?.();
  }
  createBuffer(channels: number, length: number) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    this.buffers.push(data);
    return { getChannelData: (c: number) => data[c]! };
  }
  createBufferSource() {
    return { buffer: null, connect: () => undefined, start: (at: number) => this.starts.push(at) };
  }
}

function setUsb(usb: boolean, liveSound = true): void {
  const settings = makeSettings();
  appStore.setState((s) => {
    const next = reduceBootstrap(s, makeBootstrap({ settings: { ...settings, connection: { ...settings.connection, screenshot: { ...settings.connection.screenshot, liveSound } } }, stream: makeStream({ liveAvailable: true }) }));
    return { ...next, status: { ...(next.status ?? s.status)!, server: { ...(next.status ?? s.status)!.server, usb } } };
  });
}

beforeEach(() => resetStoreForTests());
afterEach(() => resetStoreForTests());

describe('PhoneSound', () => {
  const start = () => {
    const audio = new FakeAudio();
    const create = vi.fn(() => audio as unknown as AudioContext);
    const sound = new PhoneSound(create);
    const ready: boolean[] = [];
    const stop = sound.start();
    sound.onReady((r) => ready.push(r));
    return { audio, create, sound, ready, stop };
  };

  it('is ready only after a click, so that the iPhone is not silenced before', () => {
    setUsb(true);
    const { audio, ready, stop } = start();
    expect(ready).toEqual([false]);
    audio.allowed = true;
    window.dispatchEvent(new Event('pointerdown'));
    expect(ready).toEqual([false, true]);
    setUsb(true, false); // switched off in the settings
    expect(ready).toEqual([false, true, false]);
    setUsb(true);
    expect(ready.at(-1)).toBe(true);
    stop();
    expect(ready.at(-1)).toBe(false);
    expect(audio.close).toHaveBeenCalled();
  });

  it('does nothing without a USB connection (Mac)', () => {
    setUsb(false);
    const { create, ready, stop } = start();
    window.dispatchEvent(new Event('pointerdown'));
    expect(create).not.toHaveBeenCalled();
    expect(ready).toEqual([false]);
    stop();
  });

  it('plays the pieces one after the other and leaves out what is too much', () => {
    setUsb(true);
    const { audio, sound, stop } = start();
    const piece = new Int16Array(960 * 2).fill(16384);
    sound.play(piece, 48000, 2);
    expect(audio.starts).toEqual([]);
    audio.change('running');
    for (let i = 0; i < 20; i += 1) sound.play(piece, 48000, 2);
    expect(audio.starts[0]).toBeCloseTo(10.06);
    expect(audio.starts[1]! - audio.starts[0]!).toBeCloseTo(0.02);
    expect(audio.starts.length).toBeLessThan(13); // not more than a quarter of a second waits
    expect(audio.buffers[0]![1]![5]).toBe(0.5);
    audio.currentTime = 20; // a gap
    sound.play(piece, 48000, 2);
    expect(audio.starts.at(-1)).toBeCloseTo(20.06);
    stop();
  });
});

describe('LiveScreenClient with video and sound', () => {
  class Socket implements SocketLike {
    binaryType: BinaryType = 'blob';
    onopen: SocketLike['onopen'] = null;
    onmessage: SocketLike['onmessage'] = null;
    onclose: SocketLike['onclose'] = null;
    onerror: SocketLike['onerror'] = null;
    closed = false;
    readonly sent: unknown[] = [];
    constructor(readonly url: string) {}
    close(): void {
      this.closed = true;
    }
    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }
    deliver(header: object, body: number[]): void {
      const head = new TextEncoder().encode(JSON.stringify(header));
      const data = new Uint8Array(4 + head.length + body.length);
      new DataView(data.buffer).setUint32(0, head.length);
      data.set(head, 4);
      data.set(body, 4 + head.length);
      this.onmessage?.(new MessageEvent('message', { data: data.buffer }));
    }
  }
  const picture = (seq: number, key: boolean) => ({ seq, capturedAt: seq, latencyMs: 0, widthPx: 1398, heightPx: 2034, mimeType: 'video/hevc', key, codec: 'hev1.1.6.L150.B0', pxPerPt: 3, geometry: null, source: 'screencapturekit', receivedAt: seq });

  function setup(canPlay = true) {
    setUsb(true);
    const sockets: Socket[] = [];
    let visible = true;
    let setReady: (ready: boolean) => void = () => undefined;
    const play = vi.fn();
    const decode = vi.fn((_data: Uint8Array, _options: { key: boolean; id: number; width: number; height: number }) => true);
    const closed = vi.fn();
    let callbacks: Parameters<CreateVideoPlayer> | null = null;
    const client = new LiveScreenClient({
      createSocket: (url) => {
        sockets.push(new Socket(url));
        return sockets.at(-1)!;
      },
      isPageVisible: () => visible,
      url: () => 'ws://x/ws/screen',
      canPlayVideo: async () => canPlay,
      createVideoPlayer: (...args) => {
        callbacks = args;
        return { decode, close: closed };
      },
      sound: {
        onReady: (listener) => {
          setReady = listener;
          listener(false);
          return () => undefined;
        },
        play,
      },
    });
    return { client, sockets, play, decode, closed, callbacks: () => callbacks!, ready: (r: boolean) => setReady(r), hide: () => { visible = false; document.dispatchEvent(new Event('visibilitychange')); } };
  }
  const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

  beforeEach(() => vi.stubGlobal('VideoDecoder', class {}));
  afterEach(() => vi.unstubAllGlobals());

  it('says what the browser can do before it connects', async () => {
    for (const canPlay of [true, false]) {
      const { client, sockets } = setup(canPlay);
      client.start();
      const unregister = registerViewer();
      expect(sockets).toHaveLength(0);
      await flush();
      expect(sockets.map((s) => s.url)).toEqual([`ws://x/ws/screen${canPlay ? '?video=1' : ''}`]);
      unregister();
      client.stop();
    }
  });

  it('shows the decoded pictures and asks for a key picture when one is missing', async () => {
    const { client, sockets, decode, callbacks } = setup();
    client.start();
    const unregister = registerViewer();
    await flush();
    const socket = sockets[0]!;
    socket.onopen?.(new Event('open'));
    decode.mockReturnValueOnce(false);
    socket.deliver(picture(1, false), [1]);
    expect(socket.sent).toEqual([{ key: true }]);
    socket.deliver(picture(2, true), [1]);
    expect(decode.mock.calls.at(-1)![1]).toMatchObject({ key: true, id: 2, width: 1398, height: 2034 });
    const shown: number[] = [];
    client.subscribeFrames(() => shown.push(1));
    const frame = { displayWidth: 1398, displayHeight: 2034, close: vi.fn() };
    callbacks()[0](2, frame as unknown as VideoFrame);
    expect(shown).toHaveLength(1);
    unregister();
    client.stop();
  });

  it('goes back to single pictures when the decoder keeps failing', async () => {
    const { client, sockets, callbacks } = setup();
    client.start();
    const unregister = registerViewer();
    await flush();
    sockets[0]!.onopen?.(new Event('open'));
    for (let i = 1; i <= 3; i += 1) {
      sockets[0]!.deliver(picture(i, true), [1]);
      callbacks()[1]();
    }
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets.at(-1)!.url).toBe('ws://x/ws/screen');
    unregister();
    client.stop();
  });

  it('keeps the sound playing in the background', async () => {
    const { client, sockets, play, ready, hide } = setup();
    client.start();
    const unregister = registerViewer();
    await flush();
    const socket = sockets[0]!;
    socket.onopen?.(new Event('open'));
    ready(true);
    expect(socket.sent).toEqual([{ sound: true }]);
    socket.deliver({ sound: true, rate: 48000, channels: 2 }, [1, 0, 2, 0]);
    expect(play).toHaveBeenCalledWith(new Int16Array([1, 2]), 48000, 2);
    hide();
    expect(socket.closed).toBe(false);
    ready(false);
    expect(socket.closed).toBe(true);
    unregister();
    client.stop();
  });
});
