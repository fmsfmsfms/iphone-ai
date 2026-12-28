// TCP and UDP over IPv6 inside the tunnel to the iPhone (tunnel.ts), without a
// network interface on this PC and so without administrator rights. Only what
// that one link needs: a peer that is a cable away, packets that arrive in
// order, small amounts to send. Nothing here can reach any other host.

import { randomInt } from 'node:crypto';

const TCP = 6;
const UDP = 17;
const FIN = 1;
const SYN = 2;
const RST = 4;
const PSH = 8;
const ACK = 16;
const WINDOW = 65535;
const RESEND_MS = 1000;
const MAX_RESENDS = 5;
const IP_HEADER = 40;
const TCP_HEADER = 20;

export function parseIpv6(text: string): Buffer {
  const [head, tail] = text.split('::') as [string, string?];
  const words = (part: string | undefined) => (part ? part.split(':').map((w) => Number.parseInt(w, 16)) : []);
  const a = words(head);
  const b = words(tail);
  const all = tail === undefined ? a : [...a, ...Array<number>(Math.max(0, 8 - a.length - b.length)).fill(0), ...b];
  if (all.length !== 8 || all.some((w) => !(w >= 0 && w <= 0xffff))) throw new Error('not an IPv6 address');
  const out = Buffer.alloc(16);
  all.forEach((w, i) => out.writeUInt16BE(w, i * 2));
  return out;
}

const u32 = (n: number) => n >>> 0;
/** a − b in sequence number arithmetic. */
const distance = (a: number, b: number) => (a - b) | 0;

export class NetStack {
  private readonly sockets = new Map<string, (segment: Buffer) => void>();
  private readonly source: Buffer;
  private readonly target: Buffer;
  private nextPort = randomInt(49152, 60000);
  readonly connections = new Set<TcpConnection>();

  constructor(
    readonly localAddress: string,
    readonly remoteAddress: string,
    readonly mtu: number,
    private readonly transmit: (packet: Buffer) => void,
  ) {
    this.source = parseIpv6(localAddress);
    this.target = parseIpv6(remoteAddress);
  }

  /** One whole IPv6 packet from the iPhone. */
  receive(packet: Buffer): void {
    if (packet.length < IP_HEADER + 8 || !packet.subarray(8, 24).equals(this.target) || !packet.subarray(24, 40).equals(this.source)) return;
    const segment = packet.subarray(IP_HEADER);
    this.sockets.get(`${packet[6]}:${segment.readUInt16BE(2)}`)?.(segment);
  }

  send(protocol: number, segment: Buffer, checksumAt: number): void {
    const packet = Buffer.alloc(IP_HEADER + segment.length);
    packet[0] = 0x60;
    packet.writeUInt16BE(segment.length, 4);
    packet[6] = protocol;
    packet[7] = 64;
    this.source.copy(packet, 8);
    this.target.copy(packet, 24);
    segment.copy(packet, IP_HEADER);
    let sum = protocol + segment.length;
    for (let i = 8; i < packet.length; i += 2) sum += (packet[i]! << 8) | (packet[i + 1] ?? 0);
    while (sum > 0xffff) sum = (sum & 0xffff) + Math.floor(sum / 0x10000);
    packet.writeUInt16BE(~sum & 0xffff || 0xffff, IP_HEADER + checksumAt);
    this.transmit(packet);
  }

  private bind(protocol: number, handler: (segment: Buffer) => void): { port: number; release: () => void } {
    let port: number;
    do {
      port = this.nextPort;
      this.nextPort = port >= 65535 ? 49152 : port + 1;
    } while (this.sockets.has(`${protocol}:${port}`));
    this.sockets.set(`${protocol}:${port}`, handler);
    return { port, release: () => this.sockets.delete(`${protocol}:${port}`) };
  }

  udp(onPacket: (payload: Buffer, fromPort: number) => void): UdpSocket {
    const { port, release } = this.bind(UDP, (d) => onPacket(d.subarray(8, Math.min(d.length, d.readUInt16BE(4))), d.readUInt16BE(0)));
    return {
      port,
      close: release,
      send: (payload, toPort) => {
        const datagram = Buffer.alloc(8 + payload.length);
        datagram.writeUInt16BE(port, 0);
        datagram.writeUInt16BE(toPort, 2);
        datagram.writeUInt16BE(datagram.length, 4);
        payload.copy(datagram, 8);
        this.send(UDP, datagram, 6);
      },
    };
  }

  connect(port: number, timeoutMs: number): Promise<TcpConnection> {
    return new Promise((resolve, reject) => {
      let receive: (segment: Buffer) => void = () => undefined;
      const { port: local, release } = this.bind(TCP, (segment) => receive(segment));
      const connection = new TcpConnection(this, local, port, release);
      receive = (segment) => connection.receive(segment);
      this.connections.add(connection);
      const timer = setTimeout(() => connection.destroy(new Error('The iPhone did not answer in time.')), timeoutMs);
      connection.onClose((err) => {
        clearTimeout(timer);
        reject(err ?? new Error('The connection to the iPhone closed.'));
      });
      connection.open(() => {
        clearTimeout(timer);
        resolve(connection);
      });
    });
  }

  /** The tunnel is gone. */
  close(error: Error): void {
    for (const connection of [...this.connections]) connection.destroy(error);
    this.sockets.clear();
  }
}

export interface UdpSocket {
  port: number;
  send(payload: Buffer, toPort: number): void;
  close(): void;
}

export class TcpConnection {
  private state: 'opening' | 'open' | 'closed' = 'opening';
  private sent = randomInt(0, 0xffffffff);
  private acknowledged = this.sent;
  private received = 0;
  private peerWindow = 0;
  /** Everything from `acknowledged` on: sent and waiting for its ACK, then not sent yet. */
  private outgoing = Buffer.alloc(0);
  private resendTimer: NodeJS.Timeout | null = null;
  private resends = 0;
  private opened: () => void = () => undefined;
  private dataListener: (data: Buffer) => void = () => undefined;
  private readonly closeListeners: ((error: Error | null) => void)[] = [];

  constructor(
    private readonly stack: NetStack,
    private readonly localPort: number,
    private readonly remotePort: number,
    private readonly release: () => void,
  ) {}

  open(done: () => void): void {
    this.opened = done;
    this.segment(SYN, this.acknowledged);
    this.sent = u32(this.acknowledged + 1);
    this.arm();
  }

  onData(listener: (data: Buffer) => void): void {
    this.dataListener = listener;
  }

  onClose(listener: (error: Error | null) => void): void {
    this.closeListeners.push(listener);
  }

  write(data: Buffer): void {
    if (this.state !== 'open') throw new Error('The connection to the iPhone is closed.');
    this.outgoing = Buffer.concat([this.outgoing, data]);
    this.flush();
  }

  destroy(error: Error | null = null): void {
    if (this.state === 'closed') return;
    if (this.state === 'open') this.segment(RST | ACK, this.sent);
    this.state = 'closed';
    if (this.resendTimer) clearTimeout(this.resendTimer);
    this.release();
    this.stack.connections.delete(this);
    for (const listener of this.closeListeners) listener(error);
  }

  receive(s: Buffer): void {
    if (this.state === 'closed' || s.length < TCP_HEADER || s.readUInt16BE(0) !== this.remotePort) return;
    const flags = s[13]!;
    const sequence = s.readUInt32BE(4);
    const ack = s.readUInt32BE(8);
    if (flags & RST) return this.destroy(new Error(this.state === 'opening' ? 'The iPhone refused the connection.' : 'The iPhone closed the connection.'));
    if (this.state === 'opening') {
      if ((flags & (SYN | ACK)) !== (SYN | ACK) || ack !== this.sent) return;
      this.state = 'open';
      this.received = u32(sequence + 1);
      this.acknowledged = ack;
      this.peerWindow = s.readUInt16BE(14);
      this.arm();
      this.segment(ACK, this.sent);
      this.opened();
      return;
    }
    if (flags & ACK) {
      this.peerWindow = s.readUInt16BE(14);
      const progress = distance(ack, this.acknowledged);
      if (progress > 0 && distance(ack, this.sent) <= 0) {
        this.outgoing = this.outgoing.subarray(progress);
        this.acknowledged = ack;
        this.resends = 0;
        this.arm();
      }
      this.flush();
    }
    const data = s.subarray((s[12]! >> 4) * 4);
    if (data.length === 0 && !(flags & FIN)) return;
    // Anything already seen is skipped; after a gap the iPhone sends again from the ACK.
    const seen = distance(this.received, sequence);
    if (seen >= 0 && seen <= data.length) {
      const fresh = data.subarray(seen);
      this.received = u32(this.received + fresh.length + (flags & FIN ? 1 : 0));
      this.segment(ACK, this.sent);
      if (fresh.length) this.dataListener(fresh);
      if (flags & FIN) this.destroy();
    } else {
      this.segment(ACK, this.sent);
    }
  }

  private flush(): void {
    const mss = this.stack.mtu - IP_HEADER - TCP_HEADER;
    for (;;) {
      const inFlight = distance(this.sent, this.acknowledged);
      const size = Math.min(mss, this.outgoing.length - inFlight, this.peerWindow - inFlight);
      if (size <= 0) break;
      this.segment(ACK | PSH, this.sent, this.outgoing.subarray(inFlight, inFlight + size));
      this.sent = u32(this.sent + size);
      if (!this.resendTimer) this.arm();
    }
  }

  private arm(): void {
    if (this.resendTimer) clearTimeout(this.resendTimer);
    this.resendTimer = null;
    if (this.state === 'closed' || (this.sent === this.acknowledged && this.outgoing.length === 0)) return;
    this.resendTimer = setTimeout(() => {
      this.resendTimer = null;
      if (++this.resends > MAX_RESENDS) return this.destroy(new Error('The iPhone stopped answering.'));
      if (this.state === 'opening') this.segment(SYN, this.acknowledged);
      else {
        this.sent = this.acknowledged;
        this.peerWindow = Math.max(1, this.peerWindow);
        this.flush();
      }
      this.arm();
    }, RESEND_MS);
  }

  private segment(flags: number, sequence: number, data: Buffer = Buffer.alloc(0)): void {
    const options = flags & SYN ? 4 : 0;
    const s = Buffer.alloc(TCP_HEADER + options + data.length);
    s.writeUInt16BE(this.localPort, 0);
    s.writeUInt16BE(this.remotePort, 2);
    s.writeUInt32BE(sequence, 4);
    if (flags & ACK) s.writeUInt32BE(this.received, 8);
    s[12] = ((TCP_HEADER + options) / 4) << 4;
    s[13] = flags;
    s.writeUInt16BE(WINDOW, 14);
    if (options) s.writeUInt32BE(0x02040000 | (this.stack.mtu - IP_HEADER - TCP_HEADER), 20);
    data.copy(s, TCP_HEADER + options);
    this.stack.send(TCP, s, 16);
  }
}
