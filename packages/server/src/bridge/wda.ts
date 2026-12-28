// HTTP to WebDriverAgent, the helper app that runs on the iPhone, through the
// USB cable. Used by screen-reader.ts (GET only) and screen-input.ts (POST).

import http from 'node:http';
import type { Socket } from 'node:net';

import { UsbError, type UsbDevice, type UsbMux } from './usb.js';

const WDA_PORT = 8100;
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;

export class WdaError extends Error {
  constructor(
    /** 'not_running' means that nothing was sent; after 'no_answer' the phone may still act on the request. */
    readonly code: 'not_running' | 'no_answer' | 'bad_answer',
    message: string,
  ) {
    super(message);
    this.name = 'WdaError';
  }
}

export interface WdaAnswer {
  status: number;
  value: unknown;
}

const noAnswer = () => new WdaError('no_answer', 'WebDriverAgent on the iPhone did not answer in time.');

/** One request on its own connection. Never repeated here: a repeated tap would be a second tap. */
export async function wdaRequest(usb: UsbMux, device: UsbDevice, method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<WdaAnswer> {
  const deadline = Date.now() + timeoutMs;
  let socket: Socket;
  try {
    socket = await usb.connect(device, WDA_PORT, timeoutMs);
  } catch (err) {
    if (err instanceof UsbError && err.code === 'refused') throw new WdaError('not_running', 'WebDriverAgent is not running on the iPhone.');
    if (err instanceof UsbError && err.code === 'timeout') throw noAnswer();
    throw err;
  }
  try {
    const { status, text } = await exchange(socket, method, path, body, Math.max(1, deadline - Date.now()));
    try {
      return { status, value: (JSON.parse(text) as { value?: unknown } | null)?.value };
    } catch {
      throw new WdaError('bad_answer', 'WebDriverAgent gave an answer that could not be read.');
    }
  } finally {
    socket.destroy();
  }
}

function exchange(socket: Socket, method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(noAnswer());
      socket.destroy();
    }, timeoutMs);
    const fail = () => {
      clearTimeout(timer);
      reject(new WdaError('no_answer', 'WebDriverAgent on the iPhone closed the connection.'));
    };
    const payload = method === 'POST' ? Buffer.from(JSON.stringify(body ?? {})) : null;
    const request = http.request(
      {
        method,
        path,
        host: 'localhost',
        port: WDA_PORT,
        ...(payload ? { headers: { 'content-type': 'application/json', 'content-length': payload.length } } : {}),
        // No `agent` option: with one (even `false`) Node ignores createConnection
        // and would dial port 8100 of this computer.
        createConnection: () => socket,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', fail);
        response.on('close', () => {
          if (!response.complete) {
            fail();
            return;
          }
          clearTimeout(timer);
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    request.on('error', fail);
    request.end(payload ?? undefined);
  });
}
