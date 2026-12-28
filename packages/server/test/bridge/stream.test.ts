// The live picture over USB (src/bridge/stream.ts), against the simulated iPhone.

import { spawn } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { streamCommand } from '../../src/bridge/command.js';
import { JpegStreamParser, jpegSize } from '../../src/bridge/mjpeg.js';
import { HelperStreamParser, type HelperMessage } from '../../src/device/live-capture.js';
import { waitFor } from '../helpers/context.js';
import { FakeCoreDevice } from './fake-coredevice.js';
import { jpeg, startFakeIPhone, type FakeIPhone } from './fake-iphone.mjs';

describe('the picture stream', () => {
  const part = (body: Buffer) => Buffer.concat([Buffer.from(`--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`), body, Buffer.from('\r\n\r\n')]);
  const head = Buffer.from('HTTP/1.0 200 OK\r\nServer: WDA MJPEG Server\r\nContent-Type: multipart/x-mixed-replace; boundary=--BoundaryString\r\n\r\n');

  it('finds every picture, however the data is cut', () => {
    const pictures = [jpeg(30, 40), jpeg(50, 60), jpeg(70, 80)];
    const data = Buffer.concat([head, ...pictures.map(part)]);
    for (const step of [1, 7, 1000, data.length]) {
      const parser = new JpegStreamParser();
      const out: Buffer[] = [];
      for (let i = 0; i < data.length; i += step) out.push(...parser.push(data.subarray(i, i + step)));
      expect(out.map(jpegSize)).toEqual([{ width: 30, height: 40 }, { width: 50, height: 60 }, { width: 70, height: 80 }]);
      expect(Buffer.concat(out).equals(Buffer.concat(pictures))).toBe(true);
    }
  });

  it('gives up on anything else', () => {
    expect(() => new JpegStreamParser().push(Buffer.alloc(5000, 0x41))).toThrow();
    expect(jpegSize(Buffer.from('not a picture'))).toBeNull();
  });

  it('reads the size of a picture that is shown turned', () => {
    expect(jpegSize(jpeg(1398, 2034, 1))).toEqual({ width: 1398, height: 2034 });
    expect(jpegSize(jpeg(1398, 2034, 6))).toEqual({ width: 2034, height: 1398 });
  });
});

// Node itself sometimes crashes here within its first second (0xC0000409; docs/TESTING.md).
const FLAKY_NODE = { retry: process.platform === 'win32' ? 2 : 0 };

describe('the live picture process', FLAKY_NODE, () => {
  let phone: FakeIPhone;
  const previous = process.env.USBMUXD_SOCKET_ADDRESS;
  beforeEach(async () => {
    phone = await startFakeIPhone();
    process.env.USBMUXD_SOCKET_ADDRESS = phone.address;
  });
  afterEach(async () => {
    process.env.USBMUXD_SOCKET_ADDRESS = previous;
    await phone.close();
  });

  function start(media?: { picture: string; sound: boolean }) {
    const { command, args } = streamCommand()!;
    const child = spawn(command, [...args, '--bundle-id', 'x', '--fps', '15', ...(media ? ['--media', JSON.stringify(media)] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
    const parser = new HelperStreamParser();
    const messages: HelperMessage[] = [];
    child.stdout.on('data', (chunk: Buffer) => messages.push(...parser.push(chunk)));
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const frames = () => messages.flatMap((m) => (m.type === 'frame' ? [m] : []));
    const events = () => messages.flatMap((m) => (m.type === 'status' ? [m.status.event] : []));
    const count = (type: HelperMessage['type']) => messages.filter((m) => m.type === type).length;
    /** Like waitFor, but says what the process did instead. */
    const until = (done: () => boolean) =>
      waitFor(done).catch(() => {
        throw new Error(`Not reached. Exit code: ${child.exitCode}; messages: ${JSON.stringify(messages.map((m) => (m.type === 'status' ? m.status : m.type)).slice(0, 8))}; log: ${errors}`);
      });
    const send = (command: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(command)}\n`);
    return { child, messages, frames, events, exited, count, send, until };
  }

  it('sends the iPhone’s own video and sound, and lets it play again at the end', async () => {
    const core = new FakeCoreDevice();
    phone.state.coredevice = core;
    const live = start({ picture: 'video', sound: true });
    await live.until(() => live.count('video') > 5 && live.count('sound') > 5);
    expect(live.events()).toEqual(['waiting', 'started', 'window']);
    expect(live.messages.find((m) => m.type === 'video')).toMatchObject({ header: { seq: 1, ptW: 402, ptH: 874, pxW: 1206, pxH: 2622, key: true, codec: 'hev1.1.6.L150.B0' } });
    expect(live.count('frame')).toBe(0);
    live.send({ cmd: 'media', picture: 'video', sound: false });
    await live.until(() => core.actions.filter((a) => a === 'start video').length === 2);
    expect(core.actions).toEqual(['start video', 'start audio', 'mediastreamstop', 'start video']);
    live.send({ cmd: 'stop' });
    expect(await live.exited).toBe(0);
    expect(core.actions.at(-1)).toBe('mediastreamstop');
    expect(phone.requests).toEqual([]);
  });

  it('puts the finger on the iPhone while the video runs, and lifts it at the end', async () => {
    const core = new FakeCoreDevice();
    phone.state.coredevice = core;
    const live = start({ picture: 'video', sound: false });
    await live.until(() => live.messages.some((m) => m.type === 'video' && m.header.touch === true));
    expect(live.messages.find((m) => m.type === 'video')).not.toMatchObject({ header: { touch: true } });
    live.send({ cmd: 'touch', phase: 'down', x: 201, y: 437 });
    live.send({ cmd: 'touch', phase: 'hover', x: 201, y: 437 });
    live.send({ cmd: 'touch', phase: 'move', x: 'a', y: 437 });
    live.send({ cmd: 'touch', phase: 'move', x: 100.5, y: 437 });
    await live.until(() => core.touches.length === 2);
    live.child.stdin.end(); // the app is gone while the finger is down
    expect(await live.exited).toBe(0);
    expect(core.touches).toEqual([[0, 0.5, 0.5, 0, 1], [1, 0.25, 0.5, 0, 1], [2, 0.25, 0.5, 0, 1]]);
  });

  it('opens apps and the App Switcher in the tunnel of the video, which goes on', async () => {
    const core = new FakeCoreDevice();
    core.apps = [{ name: 'Settings', bundleIdentifier: 'com.apple.Preferences' }, { name: 'Alinma', bundleIdentifier: 'com.example.app' }];
    phone.state.coredevice = core;
    const live = start({ picture: 'video', sound: false });
    await live.until(() => live.count('video') > 5);
    const answers = () => live.messages.flatMap((m) => (m.type === 'status' && m.status.event === 'control' ? [[m.status.id, m.status.ok, m.status.message]] : []));
    const blockedApps = ['Alinma', ...Array.from({ length: 200 }, (_, i) => `Some other blocked app number ${i}`)];
    live.send({ cmd: 'control', id: 1, request: { do: 'app_switcher' } });
    await live.until(() => answers().length === 1);
    for (const [i, name] of ['settings', 'alinma', 'Unknown'].entries()) live.send({ cmd: 'control', id: 2 + i, request: { do: 'launch_app', name, blockedApps } });
    await live.until(() => answers().length === 4);
    expect(answers().sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [1, true, 'Pressed the App Switcher key'],
      [2, true, 'Opened Settings'],
      [3, false, expect.stringContaining('blocked')],
      [4, null, undefined],
    ]);
    expect([core.buttons, core.opened, core.crashes, core.tunnels]).toEqual([[[1, 0xff01, 0x10], [2, 0xff01, 0x10]], ['com.apple.Preferences'], 0, 1]);
    const before = live.count('video');
    await live.until(() => live.count('video') > before + 5);
    live.child.stdin.end();
    expect(await live.exited).toBe(0);
    expect(core.actions).toEqual(['start video', 'mediastreamstop']);
  });

  it('says when it has no such connection', async () => {
    const live = start();
    await live.until(() => live.count('frame') > 0);
    live.send({ cmd: 'control', id: 7, request: { do: 'app_switcher' } });
    await live.until(() => live.messages.some((m) => m.type === 'status' && m.status.event === 'control' && m.status.id === 7 && m.status.ok === null));
    live.child.stdin.end();
    await live.exited;
  });

  it.each(['sideways', 'refused'])('shows WebDriverAgent’s pictures when the video is %s, and keeps the sound', async (why) => {
    const core = new FakeCoreDevice();
    if (why === 'sideways') core.orientation = 'rot90';
    else core.refuse = 'video';
    phone.state.coredevice = core;
    const live = start({ picture: 'video', sound: true });
    await live.until(() => live.count('frame') > 2 && live.count('sound') > 2);
    expect(live.count('video')).toBe(0);
    live.child.stdin.end();
    expect(await live.exited).toBe(0);
  });

  it('can play the sound without a picture', async () => {
    phone.state.coredevice = new FakeCoreDevice();
    const live = start({ picture: 'none', sound: true });
    await live.until(() => live.count('sound') > 5);
    expect(live.count('video') + live.count('frame')).toBe(0);
    live.send({ cmd: 'media', picture: 'jpeg', sound: true });
    await live.until(() => live.count('frame') > 0);
    live.child.stdin.end();
    expect(await live.exited).toBe(0);
  });

  it('delivers pictures with their size in points, only reads, and ends when told to', async () => {
    const live = start();
    await waitFor(() => live.frames().length >= 5);
    expect(live.events()).toEqual(['waiting', 'started', 'window']);
    expect(live.frames()[0]!.header).toMatchObject({ seq: 1, ptW: 402, ptH: 874, pxW: 1206, pxH: 2622 });
    expect(jpegSize(live.frames()[0]!.jpeg)).toEqual({ width: 1206, height: 2622 });
    expect(phone.requests).toEqual(['GET /wda/screens']);
    live.child.stdin.write('{"cmd":"stop"}\n');
    expect(await live.exited).toBe(0);
  });

  it('ends when the app is gone', async () => {
    const live = start();
    await waitFor(() => live.frames().length > 0);
    live.child.stdin.end();
    expect(await live.exited).toBe(0);
  });

  it('says why there is no picture', async () => {
    phone.state.wda = false;
    const live = start();
    expect(await live.exited).toBe(1);
    expect(live.messages.at(-1)).toMatchObject({ type: 'status', status: { event: 'error', code: 'no_window', message: 'WebDriverAgent is not running on the iPhone.' } });
  });
});
