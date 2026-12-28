// Plays the iPhone's sound (USB connection, Windows). It arrives over
// /ws/screen in pieces of 20 ms; lib/live-screen.ts hands them over.
//
// The iPhone goes silent only once this window can really play: browsers allow
// sound after the first click or key press in the page, and until then the
// iPhone keeps its own.

import { appStore, type StoreState } from '../state/store';

/** Sound waits this long before it plays, to even out small delays. */
const LEAD_SECONDS = 0.06;
/** More than this in the queue: the iPhone's clock runs faster than ours, or a piece came late. */
const MAX_QUEUED_SECONDS = 0.25;

/** The iPhone's sound should play here: a USB connection, and the setting is on. */
export function wantsPhoneSound(state: StoreState): boolean {
  const screenshot = state.settings?.connection.screenshot;
  return state.boot === 'ready' && state.status?.server.usb === true && screenshot?.liveCapture !== false && screenshot?.liveSound !== false && screenshot !== undefined;
}

export class PhoneSound {
  private context: AudioContext | null = null;
  private nextAt = 0;
  private wanted = false;
  private ready = false;
  private readonly listeners = new Set<(ready: boolean) => void>();

  constructor(private readonly createContext: (() => AudioContext) | null = typeof AudioContext === 'undefined' ? null : () => new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })) {}

  /** Follows the store; returns a stop function. */
  start(): () => void {
    const wake = () => this.resume();
    const stopStore = appStore.subscribe(() => this.evaluate());
    window.addEventListener('pointerdown', wake, true);
    window.addEventListener('keydown', wake, true);
    this.evaluate();
    return () => {
      stopStore();
      window.removeEventListener('pointerdown', wake, true);
      window.removeEventListener('keydown', wake, true);
      this.wanted = false;
      void this.context?.close().catch(() => undefined);
      this.context = null;
      this.update();
    };
  }

  /** Called with every change, and with the current state right away. */
  onReady(listener: (ready: boolean) => void): () => void {
    this.listeners.add(listener);
    listener(this.ready);
    return () => this.listeners.delete(listener);
  }

  /** One piece of interleaved 16-bit samples. */
  play(samples: Int16Array, rate: number, channels: number): void {
    const context = this.context;
    if (!context || !this.ready || samples.length < channels) return;
    const now = context.currentTime;
    if (this.nextAt - now > MAX_QUEUED_SECONDS) return;
    if (this.nextAt < now) this.nextAt = now + LEAD_SECONDS;
    const length = Math.floor(samples.length / channels);
    const buffer = context.createBuffer(channels, length, rate);
    for (let c = 0; c < channels; c += 1) {
      const out = buffer.getChannelData(c);
      for (let i = 0; i < length; i += 1) out[i] = samples[i * channels + c]! / 32768;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(this.nextAt);
    this.nextAt += length / rate;
  }

  private evaluate(): void {
    const wanted = wantsPhoneSound(appStore.getState());
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    if (wanted && !this.context && this.createContext) {
      this.context = this.createContext();
      this.context.onstatechange = () => this.update();
    }
    this.resume();
    this.update();
  }

  private resume(): void {
    if (this.wanted && this.context?.state !== 'running') void this.context?.resume().catch(() => undefined);
  }

  private update(): void {
    const ready = this.wanted && this.context?.state === 'running';
    if (ready === this.ready) return;
    this.ready = ready;
    this.nextAt = 0;
    for (const listener of [...this.listeners]) listener(ready);
  }
}

export const phoneSound = new PhoneSound();
