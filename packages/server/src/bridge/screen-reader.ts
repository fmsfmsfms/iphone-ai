// Reads the iPhone's screen from WebDriverAgent, the helper app that runs on
// the phone, through the USB cable.
//
// READ ONLY: this class can send nothing but GET requests to the fixed paths
// below, none of which touches the screen or needs a WebDriverAgent session.
// Input is a separate class (screen-input.ts).

import { pngDimensions } from '../device/png.js';
import type { UsbDevice, UsbMux } from './usb.js';
import { WdaError, wdaRequest } from './wda.js';

type ReadPath = '/wda/screen' | '/orientation' | '/screenshot' | '/source?format=json&excluded_attributes=frame,nativeFrame,enabled,accessible,nativeAccessibilityElement,focused,traits,minValue,maxValue';
const SOURCE_PATH: ReadPath =
  '/source?format=json&excluded_attributes=frame,nativeFrame,enabled,accessible,nativeAccessibilityElement,focused,traits,minValue,maxValue';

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
    if (!(a > 0 && b > 0)) throw new WdaError('bad_answer', 'WebDriverAgent did not report the screen size.');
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
    if (typeof image !== 'string') throw new WdaError('bad_answer', 'WebDriverAgent returned no screenshot.');
    const base64 = image.replace(/\s+/g, '');
    if (!pngDimensions(Buffer.from(base64.slice(0, 44), 'base64'))) {
      throw new WdaError('bad_answer', 'WebDriverAgent returned a screenshot that is not a PNG.');
    }
    return base64;
  }

  /** The elements of the app in front. */
  async source(device: UsbDevice, timeoutMs: number): Promise<SourceNode> {
    const root = await this.get(device, SOURCE_PATH, timeoutMs);
    if (!root || typeof root !== 'object') throw new WdaError('bad_answer', 'WebDriverAgent returned no screen elements.');
    return root as SourceNode;
  }

  private async get(device: UsbDevice, path: ReadPath, timeoutMs: number): Promise<unknown> {
    const { status, value } = await wdaRequest(this.usb, device, 'GET', path, null, timeoutMs);
    if (status !== 200) {
      const message = (value as { message?: unknown } | null)?.message;
      throw new WdaError(
        'bad_answer',
        `WebDriverAgent could not read the screen${typeof message === 'string' && message ? `: ${oneLine(message).slice(0, 200)}` : '.'}`,
      );
    }
    return value;
  }
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
