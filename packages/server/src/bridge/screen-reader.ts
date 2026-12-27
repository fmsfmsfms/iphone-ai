// Reads the iPhone's screen from WebDriverAgent, the helper app that runs on
// the phone, through the USB cable.
//
// VIEW ONLY: this class can send nothing but GET requests to the fixed paths
// below, none of which touches the screen or needs a WebDriverAgent session.
// Taps, swipes and typing are all POST requests, so there is no way to make
// one from here.

import http from 'node:http';
import type { Socket } from 'node:net';

import { pngDimensions } from '../device/png.js';
import { UsbError, type UsbDevice, type UsbMux } from './usb.js';

const WDA_PORT = 8100;
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;

type ReadPath = '/wda/screen' | '/orientation' | '/screenshot' | '/source?format=json&excluded_attributes=frame,nativeFrame,enabled,accessible,nativeAccessibilityElement,focused,traits,minValue,maxValue';
const SOURCE_PATH: ReadPath =
  '/source?format=json&excluded_attributes=frame,nativeFrame,enabled,accessible,nativeAccessibilityElement,focused,traits,minValue,maxValue';

export class ScreenReaderError extends Error {
  constructor(
    readonly code: 'not_running' | 'no_answer' | 'bad_answer',
    message: string,
  ) {
    super(message);
    this.name = 'ScreenReaderError';
  }
}

export interface ScreenSize {
  width: number;
  height: number;
  orientation: 'portrait' | 'landscape';
}

/** One node of WebDriverAgent's JSON element tree (the fields we read). */
export interface SourceNode {
  type?: unknown;
  label?: unknown;
  value?: unknown;
  placeholderValue?: unknown;
  isVisible?: unknown;
  rect?: unknown;
  children?: unknown;
}

export class ScreenReader {
  constructor(private readonly usb: UsbMux) {}

  /** Screen size in points, as it is held now. */
  async size(device: UsbDevice, timeoutMs: number): Promise<ScreenSize> {
    const deadline = Date.now() + timeoutMs;
    const screen = (await this.get(device, '/wda/screen', timeoutMs)) as { screenSize?: { width?: unknown; height?: unknown } } | null;
    const a = Math.round(Number(screen?.screenSize?.width));
    const b = Math.round(Number(screen?.screenSize?.height));
    if (!(a > 0 && b > 0)) throw new ScreenReaderError('bad_answer', 'WebDriverAgent did not report the screen size.');
    const landscape = (await this.get(device, '/orientation', Math.max(500, deadline - Date.now()))) === 'LANDSCAPE';
    return {
      width: landscape ? Math.max(a, b) : Math.min(a, b),
      height: landscape ? Math.min(a, b) : Math.max(a, b),
      orientation: landscape ? 'landscape' : 'portrait',
    };
  }

  /** The screen as a base64 PNG. */
  async screenshot(device: UsbDevice, timeoutMs: number): Promise<string> {
    const image = await this.get(device, '/screenshot', timeoutMs);
    if (typeof image !== 'string') throw new ScreenReaderError('bad_answer', 'WebDriverAgent returned no screenshot.');
    const base64 = image.replace(/\s+/g, '');
    if (!pngDimensions(Buffer.from(base64.slice(0, 44), 'base64'))) {
      throw new ScreenReaderError('bad_answer', 'WebDriverAgent returned a screenshot that is not a PNG.');
    }
    return base64;
  }

  /** The elements of the app in front. */
  async source(device: UsbDevice, timeoutMs: number): Promise<SourceNode> {
    const root = await this.get(device, SOURCE_PATH, timeoutMs);
    if (!root || typeof root !== 'object') throw new ScreenReaderError('bad_answer', 'WebDriverAgent returned no screen elements.');
    return root as SourceNode;
  }

  private async get(device: UsbDevice, path: ReadPath, timeoutMs: number): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    let socket: Socket;
    try {
      socket = await this.usb.connect(device, WDA_PORT, timeoutMs);
    } catch (err) {
      if (err instanceof UsbError && err.code === 'refused') {
        throw new ScreenReaderError('not_running', 'WebDriverAgent is not running on the iPhone.');
      }
      if (err instanceof UsbError && err.code === 'timeout') throw noAnswer();
      throw err;
    }
    try {
      const { status, body } = await httpGet(socket, path, Math.max(1, deadline - Date.now()));
      let value: unknown;
      try {
        value = (JSON.parse(body) as { value?: unknown } | null)?.value;
      } catch {
        throw new ScreenReaderError('bad_answer', 'WebDriverAgent gave an answer that could not be read.');
      }
      if (status !== 200) {
        const message = (value as { message?: unknown } | null)?.message;
        throw new ScreenReaderError(
          'bad_answer',
          `WebDriverAgent could not read the screen${typeof message === 'string' && message ? `: ${oneLine(message).slice(0, 200)}` : '.'}`,
        );
      }
      return value;
    } finally {
      socket.destroy();
    }
  }
}

const noAnswer = () => new ScreenReaderError('no_answer', 'WebDriverAgent on the iPhone did not answer in time.');

/** The only HTTP request in the bridge. The method is fixed. */
function httpGet(socket: Socket, path: ReadPath, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(noAnswer());
      socket.destroy();
    }, timeoutMs);
    const fail = () => {
      clearTimeout(timer);
      reject(new ScreenReaderError('no_answer', 'WebDriverAgent on the iPhone closed the connection.'));
    };
    const request = http.request(
      // No `agent` option: with one (even `false`) Node ignores createConnection
      // and would dial port 8100 of this computer.
      { method: 'GET', path, host: 'localhost', port: WDA_PORT, createConnection: () => socket },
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
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    request.on('error', fail);
    request.end();
  });
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
