// A RemoteXPC connection: Apple's messages on two streams of a minimal HTTP/2
// connection inside the tunnel. Adapted from go-ios (ios/http/http.go,
// ios/connect.go, ios/rsd.go), Copyright (c) 2019 danielpaulus, MIT License;
// see THIRD_PARTY_NOTICES.md.

import type { NetStack, TcpConnection } from './net.js';
import { encodeMessage, FLAG, XpcReader, type XpcAnswer, type XpcDict, type XpcMessage } from './xpc.js';

const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
const FRAME = { data: 0, headers: 1, reset: 3, settings: 4, goAway: 7, windowUpdate: 8 } as const;
const END_HEADERS = 4;
const SETTINGS_ACK = 1;
const RECEIVE_WINDOW = 1048576;
const DEFAULT_WINDOW = 65535;
const FRAME_HEADER = 9;
const MAX_DATA = 16384;

/** We ask on the first stream; services answer on the second. */
const ASK = 1;
const ANSWER = 3;

function frame(type: number, flags: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(FRAME_HEADER);
  head.writeUIntBE(payload.length, 0, 3);
  head[3] = type;
  head[4] = flags;
  head.writeUInt32BE(stream, 5);
  return Buffer.concat([head, payload]);
}

const settings = (...pairs: [number, number][]) =>
  Buffer.concat(
    pairs.map(([id, value]) => {
      const b = Buffer.alloc(6);
      b.writeUInt16BE(id);
      b.writeUInt32BE(value, 2);
      return b;
    }),
  );

const increment = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

export class RemoteXpc {
  private data = Buffer.alloc(0);
  private unacknowledged = new Map<number, number>();
  private readonly readers = new Map([ASK, ANSWER].map((id) => [id, new XpcReader()]));
  private readonly queue: { stream: number; message: XpcMessage }[] = [];
  private waiting: { stream: number | null; resolve: (m: XpcMessage) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private messageId = 1;

  private constructor(private readonly tcp: TcpConnection) {
    tcp.onData((chunk) => {
      try {
        this.receive(chunk);
      } catch (err) {
        tcp.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });
    tcp.onClose((err) => {
      this.failure = err ?? new Error('The iPhone closed the connection.');
      this.waiting?.reject(this.failure);
      this.waiting = null;
    });
  }

  static async open(net: NetStack, port: number, timeoutMs = 5000): Promise<RemoteXpc> {
    const xpc = new RemoteXpc(await net.connect(port, timeoutMs));
    try {
      xpc.tcp.write(
        Buffer.concat([
          PREFACE,
          frame(FRAME.settings, 0, 0, settings([3, 100], [4, RECEIVE_WINDOW])),
          frame(FRAME.windowUpdate, 0, 0, increment(RECEIVE_WINDOW - DEFAULT_WINDOW)),
          frame(FRAME.headers, END_HEADERS, ASK),
          frame(FRAME.headers, END_HEADERS, ANSWER),
        ]),
      );
      xpc.write(ASK, encodeMessage(FLAG.always, 0, {}));
      await xpc.next(ASK, timeoutMs);
      xpc.write(ANSWER, encodeMessage(FLAG.always | FLAG.initHandshake, 0, null));
      await xpc.next(ANSWER, timeoutMs);
      xpc.write(ASK, encodeMessage(0x201, 0, null));
      await xpc.next(ASK, timeoutMs);
      return xpc;
    } catch (err) {
      xpc.close();
      throw err;
    }
  }

  get closed(): boolean {
    return this.failure !== null;
  }

  onClose(listener: () => void): void {
    this.tcp.onClose(listener);
  }

  /**
   * Sends without wanting an answer. That must be said: a service that gets a
   * message marked “answer wanted” and does not answer it is ended by iOS
   * (seen with the touch service dtuhidd on iOS 27.3.1).
   */
  send(body: XpcDict, flags = 0): void {
    this.write(ASK, encodeMessage(FLAG.always | FLAG.data | flags, this.messageId++, body));
  }

  /** Sends and waits for the next message with a body. Nothing pairs answers with questions, so one at a time. */
  async ask(body: XpcDict, timeoutMs: number): Promise<{ [key: string]: XpcAnswer }> {
    this.queue.length = 0;
    this.send(body, FLAG.wantsReply);
    return this.message(timeoutMs);
  }

  async message(timeoutMs: number): Promise<{ [key: string]: XpcAnswer }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { body } = await this.next(null, Math.max(1, deadline - Date.now()));
      if (body && Object.keys(body).length > 0) return body;
    }
  }

  close(): void {
    this.tcp.destroy();
  }

  private write(stream: number, data: Buffer): void {
    for (let i = 0; i < data.length; i += MAX_DATA) this.tcp.write(frame(FRAME.data, 0, stream, data.subarray(i, i + MAX_DATA)));
  }

  private next(stream: number | null, timeoutMs: number): Promise<XpcMessage> {
    const index = this.queue.findIndex((q) => stream === null || q.stream === stream);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0]!.message);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error('The iPhone did not answer in time.'));
      }, timeoutMs);
      const settle =
        <A>(done: (a: A) => void) =>
        (a: A) => {
          clearTimeout(timer);
          done(a);
        };
      this.waiting = { stream, resolve: settle(resolve), reject: settle(reject) };
    });
  }

  private receive(chunk: Buffer): void {
    this.data = Buffer.concat([this.data, chunk]);
    while (this.data.length >= FRAME_HEADER) {
      const length = this.data.readUIntBE(0, 3);
      if (this.data.length < FRAME_HEADER + length) return;
      const [type, flags, stream] = [this.data[3]!, this.data[4]!, this.data.readUInt32BE(5) & 0x7fffffff];
      const payload = this.data.subarray(FRAME_HEADER, FRAME_HEADER + length);
      this.data = this.data.subarray(FRAME_HEADER + length);
      if (type === FRAME.settings && !(flags & SETTINGS_ACK)) this.tcp.write(frame(FRAME.settings, SETTINGS_ACK, 0));
      else if (type === FRAME.goAway || type === FRAME.reset) throw new Error('The iPhone ended the connection.');
      else if (type === FRAME.data) {
        this.acknowledge(0, length);
        this.acknowledge(stream, length);
        for (const message of this.readers.get(stream)?.push(payload) ?? []) this.deliver(stream, message);
      }
    }
  }

  private deliver(stream: number, message: XpcMessage): void {
    const waiting = this.waiting;
    if (waiting && (waiting.stream === null || waiting.stream === stream)) {
      this.waiting = null;
      waiting.resolve(message);
    } else {
      this.queue.push({ stream, message });
      if (this.queue.length > 100) this.queue.shift();
    }
  }

  private acknowledge(stream: number, bytes: number): void {
    const total = (this.unacknowledged.get(stream) ?? 0) + bytes;
    if (total >= RECEIVE_WINDOW / 2) this.tcp.write(frame(FRAME.windowUpdate, 0, stream, increment(total)));
    this.unacknowledged.set(stream, total >= RECEIVE_WINDOW / 2 ? 0 : total);
  }
}

/** The ports of the iPhone's services, from its service directory (RSD). */
export async function listServices(net: NetStack, port: number, timeoutMs = 5000): Promise<Map<string, number>> {
  const xpc = await RemoteXpc.open(net, port, timeoutMs);
  try {
    const { Services } = await xpc.message(timeoutMs);
    const out = new Map<string, number>();
    if (Services && typeof Services === 'object' && !Array.isArray(Services) && !Buffer.isBuffer(Services)) {
      for (const [name, entry] of Object.entries(Services)) {
        const value = Number((entry as { Port?: unknown } | null)?.Port);
        if (value > 0 && value < 65536) out.set(name, value);
      }
    }
    return out;
  } finally {
    xpc.close();
  }
}
