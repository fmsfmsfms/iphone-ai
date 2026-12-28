// The video and sound service of a simulated iPhone (iOS 27), for
// src/bridge/coredevice: the tunnel, a bare TCP over IPv6 in it, RemoteXPC, and
// the two streams. The pictures and the sound are made up. Without TLS, which
// needs certificates: the simulated iPhone does not ask for it.

import type { Socket } from 'node:net';

import { parseIpv6 } from '../../src/bridge/coredevice/net.js';
import { encodeMessage, FLAG, XpcReader, type XpcAnswer, type XpcDict } from '../../src/bridge/coredevice/xpc.js';

const HOST = 'fd00:1::2';
const PHONE = 'fd00:1::1';
const TUNNEL_PORT = 50100;
const PORTS = { directory: 58783, display: 50001, info: 50002, touch: 50003, apps: 50004 };
/** VPS, SPS and PPS as far as anything reads them: main profile, level 5.0. */
const HEADERS = ['4001ffff', '420101016000000300b00000030000030096a0', '4401c0'].map((h) => Buffer.from(h, 'hex'));
/** What the iPhone adds to the end of every slice. */
const TRAILER = Buffer.from('00000300000300057607f202', 'hex');
const SILENCE = Buffer.from('00683400', 'hex');

type Dict = { [key: string]: XpcAnswer };
interface Stream {
  link: Socket;
  type: 'video' | 'audio';
  hostPort: number;
  port: number;
  sequence: number;
  time: number;
  timer: NodeJS.Timeout;
  key: boolean;
}

export class FakeCoreDevice {
  readonly tunnelPort = TUNNEL_PORT;
  /** What was asked of the services: action names, in order. */
  readonly actions: string[] = [];
  reports = 0;
  badChecksums = 0;
  orientation = 'rot0';
  /** The service refuses to start this stream. */
  refuse: 'video' | 'audio' | null = null;
  withDisplay = true;
  withTouch = true;
  /** The touches that counted: phase, x, y, edge, display. Without the video the iPhone drops them. */
  readonly touches: number[][] = [];
  droppedTouches = 0;
  /** Times the touch service was ended by iOS: it got a message that wanted an answer. */
  crashes = 0;
  /** Buttons pressed: state, usage page, usage code. */
  readonly buttons: number[][] = [];
  /** Installed apps; null: the iPhone has no service for them. */
  apps: { name: string; bundleIdentifier: string }[] | null = null;
  readonly opened: string[] = [];
  /** Loses the next packets from the host. */
  lose = 0;
  readonly streams = new Map<number, Stream>();
  private link: Socket | null = null;
  private nextPort = 40000;

  pairingRecord(): Record<string, string | Buffer> {
    return { HostID: 'HOST', SystemBUID: 'SYSTEM', HostCertificate: Buffer.from('certificate'), HostPrivateKey: Buffer.from('key') };
  }

  /** Lockdown's answer to anything but GetValue. */
  lockdown(request: string): string | null {
    if (request.includes('StartSession')) return '<key>SessionID</key><string>1</string><key>EnableSessionSSL</key><false/>';
    if (request.includes('StartService')) return `<key>Port</key><integer>${TUNNEL_PORT}</integer><key>Service</key><string>x</string>`;
    return null;
  }

  tunnels = 0;
  attach(socket: Socket): void {
    this.tunnels += 1;
    this.link = socket;
    const connections = new Map<number, Connection>();
    let data = Buffer.alloc(0);
    let greeted = false;
    socket.on('close', () => {
      // Other tunnels to the same iPhone, and their streams, go on.
      for (const [port, stream] of this.streams) {
        if (stream.link !== socket) continue;
        clearInterval(stream.timer);
        this.streams.delete(port);
      }
    });
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      if (!greeted) {
        const end = 10 + data.readUInt16BE(8);
        if (data.length < end) return;
        data = data.subarray(end);
        greeted = true;
        const answer = Buffer.from(JSON.stringify({ clientParameters: { address: HOST, mtu: 1280 }, serverAddress: PHONE, serverRSDPort: PORTS.directory, type: 'serverHandshakeResponse' }));
        const head = Buffer.from('CDTunnel\0\0');
        head.writeUInt16BE(answer.length, 8);
        socket.write(Buffer.concat([head, answer]));
      }
      while (data.length >= 40 && data.length >= 40 + data.readUInt16BE(4)) {
        const packet = data.subarray(0, 40 + data.readUInt16BE(4));
        data = data.subarray(packet.length);
        if (this.lose > 0) {
          this.lose -= 1;
          continue;
        }
        if (checksum(packet) !== 0xffff) this.badChecksums += 1;
        const segment = packet.subarray(40);
        if (packet[6] === 17) this.onReport(segment);
        else {
          const port = segment.readUInt16BE(0);
          if (segment[13]! & 2) connections.set(port, new Connection(this, port, segment.readUInt16BE(2), socket));
          connections.get(port)?.receive(segment);
        }
      }
    });
  }

  private onReport(datagram: Buffer): void {
    this.reports += 1;
    const stream = this.streams.get(datagram.readUInt16BE(2));
    // A picture loss indication follows the receiver report.
    if (stream && datagram.length >= 8 + 32 + 12 && datagram[8 + 32 + 1] === 206) stream.key = true;
  }

  send(link: Socket, protocol: number, segment: Buffer, checksumAt: number): void {
    const packet = Buffer.alloc(40 + segment.length);
    packet[0] = 0x60;
    packet.writeUInt16BE(segment.length, 4);
    packet[6] = protocol;
    parseIpv6(PHONE).copy(packet, 8);
    parseIpv6(HOST).copy(packet, 24);
    segment.copy(packet, 40);
    packet.writeUInt16BE(~checksum(packet) & 0xffff, 40 + checksumAt);
    if (link.writable) link.write(packet);
  }

  /** The services' answers. */
  handle(port: number, body: Dict, link: Socket = this.link!): XpcDict | null {
    if (port === PORTS.info) {
      const display = (displayId: number, size: number[], active: boolean, currentOrientation: string) => ({ displayId, active, external: false, pointScale: 3, currentMode: { size }, currentOrientation });
      return { 'CoreDevice.output': { displays: [display(2, [1878, 2670], false, 'rot0'), display(1, [1206, 2622], true, this.orientation)] } };
    }
    if (port === PORTS.touch && body.messageType === 'IndigoButtonEvent') {
      const { state, usagePage, usageCode } = body.payload as { state: number; usagePage: number; usageCode: number };
      if (body.featureIdentifier === 'com.apple.coredevice.feature.remote.hid.button') this.buttons.push([state, usagePage, usageCode]);
      return null;
    }
    if (port === PORTS.apps) {
      const asked = body['CoreDevice.input'] as { includeContainerPaths?: boolean; applicationSpecifier?: { bundleIdentifier: { _0: string } }; options?: { terminateExisting: boolean } };
      if (body['CoreDevice.featureIdentifier'] === 'com.apple.coredevice.feature.listapps') return asked.includeContainerPaths === false ? { 'CoreDevice.output': this.apps } : { 'CoreDevice.error': { code: 4865 } };
      const id = asked.applicationSpecifier!.bundleIdentifier._0;
      if (asked.options?.terminateExisting !== false || !this.apps!.some((app) => app.bundleIdentifier === id)) return { 'CoreDevice.error': { code: 10002 } };
      this.opened.push(id);
      return { 'CoreDevice.output': { processToken: { processIdentifier: 77 } } };
    }
    if (port === PORTS.touch) {
      const { pointOne, eventType, edge, target } = body.payload as { pointOne: { x: number; y: number }; eventType: number; edge: number; target: number };
      const known = body.messageType === 'IndigoDigitizerEvent' && body.featureIdentifier === 'com.apple.coredevice.feature.remote.hid.digitizer';
      if (known && [...this.streams.values()].some((s) => s.type === 'video')) this.touches.push([eventType, pointOne.x, pointOne.y, edge, target]);
      else this.droppedTouches += 1;
      return null;
    }
    const action = String(body['CoreDevice.actionIdentifier']).replace('com.apple.coredevice.action.', '');
    const input = body['CoreDevice.input'] as Dict;
    this.actions.push(action === 'mediastreamstart' ? `start ${String(input.type)}` : action);
    if (action === 'mediastreamstop') {
      for (const stream of this.streams.values()) clearInterval(stream.timer);
      this.streams.clear();
      return { 'CoreDevice.output': {} };
    }
    const type = input.type as 'video' | 'audio';
    if (this.refuse === type) return { 'CoreDevice.error': { code: 32016 } };
    const stream: Stream = { link, type, hostPort: Number(input.receiverPort), port: this.nextPort++, sequence: 65530, time: 0, key: true, timer: setInterval(() => this.tick(stream), 20) };
    this.streams.set(stream.port, stream);
    return { 'CoreDevice.output': { connection: { streamConfig: { LocalSSRC: 7 }, sender: { port: stream.port } } } };
  }

  private tick(stream: Stream): void {
    if (stream.type === 'audio') {
      this.packet(stream, SILENCE, false);
      this.packet(stream, SILENCE, false);
      return;
    }
    if (!stream.key) {
      this.packet(stream, Buffer.concat([Buffer.from([0x02, 0x01]), Buffer.alloc(200, 0x55), Buffer.from([0x80]), TRAILER]), true);
      return;
    }
    stream.key = false;
    const parts = HEADERS.flatMap((nal) => [Buffer.from([0, nal.length]), nal]);
    this.packet(stream, Buffer.concat([Buffer.from([0x60, 0x01]), ...parts]), false);
    const slice = Buffer.concat([Buffer.alloc(3000, 0x66), Buffer.from([0x80]), TRAILER]);
    for (let at = 0; at < slice.length; at += 1100) {
      const last = at + 1100 >= slice.length;
      this.packet(stream, Buffer.concat([Buffer.from([0x62, 0x01, 20 | (at === 0 ? 0x80 : 0) | (last ? 0x40 : 0)]), slice.subarray(at, at + 1100)]), last);
    }
  }

  private packet(stream: Stream, payload: Buffer, marker: boolean): void {
    // With a header extension, as the iPhone sends its video.
    const head = Buffer.from('900000000000000000000007900100010000abcd', 'hex');
    head[1] = (marker ? 128 : 0) | 100;
    head.writeUInt16BE((stream.sequence = (stream.sequence + 1) & 0xffff), 2);
    head.writeUInt32BE((stream.time += 480), 4);
    const datagram = Buffer.concat([Buffer.alloc(8), head, payload]);
    datagram.writeUInt16BE(stream.port, 0);
    datagram.writeUInt16BE(stream.hostPort, 2);
    datagram.writeUInt16BE(datagram.length, 4);
    this.send(stream.link, 17, datagram, 6);
  }

  directory(): XpcDict {
    const services = { 'com.apple.coredevice.deviceinfo': PORTS.info, ...(this.withDisplay ? { 'com.apple.coredevice.displayservice': PORTS.display } : {}), ...(this.withTouch ? { 'com.apple.coredevice.hid.indigo': PORTS.touch } : {}), ...(this.apps ? { 'com.apple.coredevice.appservice': PORTS.apps } : {}) };
    return { MessageType: 'Handshake', Properties: { UniqueDeviceID: 'x' }, Services: Object.fromEntries(Object.entries(services).map(([name, port]) => [name, { Port: String(port) }])) };
  }
}

function checksum(packet: Buffer): number {
  let sum = packet[6]! + packet.length - 40;
  for (let i = 8; i < packet.length; i += 2) sum += (packet[i]! << 8) | (packet[i + 1] ?? 0);
  while (sum > 0xffff) sum = (sum & 0xffff) + Math.floor(sum / 0x10000);
  return sum;
}

/** One accepted TCP connection with RemoteXPC on it. The link loses nothing on the way to the host. */
class Connection {
  private sent = 1000;
  private received = 0;
  private data = Buffer.alloc(0);
  private prefaced = false;
  private readonly readers = new Map([1, 3].map((id) => [id, new XpcReader()]));
  private greetings = 0;

  constructor(
    private readonly phone: FakeCoreDevice,
    private readonly hostPort: number,
    private readonly port: number,
    private readonly link: Socket,
  ) {}

  receive(segment: Buffer): void {
    const flags = segment[13]!;
    if (flags & 2) {
      this.received = (segment.readUInt32BE(4) + 1) >>> 0;
      this.segment(18);
      this.sent += 1;
      return;
    }
    const payload = segment.subarray((segment[12]! >> 4) * 4);
    if (payload.length === 0) return;
    if (segment.readUInt32BE(4) === this.received) {
      this.received = (this.received + payload.length) >>> 0;
      this.onData(payload);
    }
    this.segment(16);
  }

  private segment(flags: number, payload: Buffer = Buffer.alloc(0)): void {
    const head = Buffer.alloc(20);
    head.writeUInt16BE(this.port, 0);
    head.writeUInt16BE(this.hostPort, 2);
    head.writeUInt32BE(this.sent, 4);
    head.writeUInt32BE(this.received, 8);
    head[12] = 0x50;
    head[13] = flags;
    head.writeUInt16BE(4000, 14); // a small window: long requests must wait for it
    this.phone.send(this.link, 6, Buffer.concat([head, payload]), 16);
    this.sent += payload.length;
  }

  private onData(chunk: Buffer): void {
    this.data = Buffer.concat([this.data, chunk]);
    if (!this.prefaced) {
      if (this.data.length < 24) return;
      this.data = this.data.subarray(24);
      this.prefaced = true;
      this.frame(4, 0, Buffer.alloc(0));
    }
    while (this.data.length >= 9 && this.data.length >= 9 + this.data.readUIntBE(0, 3)) {
      const length = this.data.readUIntBE(0, 3);
      const [type, stream] = [this.data[3]!, this.data.readUInt32BE(5)];
      const payload = this.data.subarray(9, 9 + length);
      this.data = this.data.subarray(9 + length);
      if (type !== 0) continue;
      for (const message of this.readers.get(stream)?.push(payload) ?? []) {
        if (message.flags & FLAG.data && message.flags & FLAG.wantsReply && this.port === PORTS.touch) {
          this.phone.handle(this.port, message.body ?? {}, this.link);
          this.phone.crashes += 1;
          this.segment(20);
          return;
        }
        if (message.flags & FLAG.data) {
          const answer = this.phone.handle(this.port, message.body ?? {}, this.link);
          if (answer) this.frame(0, 3, encodeMessage(FLAG.always | FLAG.data, message.id, answer));
        } else {
          this.frame(0, stream, encodeMessage(FLAG.always, 0, message.body ? {} : null));
          if (++this.greetings === 3 && this.port === PORTS.directory) this.frame(0, 1, encodeMessage(FLAG.always | FLAG.data, 0, this.phone.directory()));
        }
      }
    }
  }

  private frame(type: number, stream: number, payload: Buffer): void {
    const head = Buffer.alloc(9);
    head.writeUIntBE(payload.length, 0, 3);
    head[3] = type;
    head.writeUInt32BE(stream, 5);
    const data = Buffer.concat([head, payload]);
    for (let at = 0; at < data.length; at += 1200) this.segment(24, data.subarray(at, at + 1200));
  }
}
