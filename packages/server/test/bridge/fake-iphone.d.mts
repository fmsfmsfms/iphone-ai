export interface FakeDevice {
  id: number;
  udid: string;
  productType: string;
  connection?: 'USB' | 'Network';
  /** Its lockdown service accepts connections and never answers. */
  silent?: boolean;
}
export interface FakeCoreDeviceLike {
  tunnelPort: number;
  pairingRecord(): Record<string, string | Buffer>;
  lockdown(request: string): string | null;
  attach(socket: import('node:net').Socket): void;
}
export interface FakeState {
  coredevice: FakeCoreDeviceLike | null;
  devices: FakeDevice[];
  wda: boolean | 'silent';
  size: { width: number; height: number };
  orientation: 'PORTRAIT' | 'LANDSCAPE';
  source: unknown;
  depth: number;
  frames: number[];
  screenshot: Buffer | null;
  error: string | null;
  inputAnswer: 'normal' | 'silent' | 'refuse';
}
export type FakeInput =
  | { kind: 'touch'; path: { x: number; y: number; t: number }[]; ms: number }
  | { kind: 'type'; text: string }
  | { kind: 'key'; key: string; modifierFlags: number }
  | { kind: 'home' }
  | { kind: 'app'; opened: string };
export interface FakeIPhone {
  state: FakeState;
  requests: string[];
  input: FakeInput[];
  session: { id: string | null; count: number; settings: Record<string, unknown> };
  ports: number[];
  port: number;
  address: string;
  close(): Promise<void>;
}
export const SOURCE: unknown;
export function jpeg(width: number, height: number, exif?: number): Buffer;
export function png(width: number, height: number, shade: number): Buffer;
export function startFakeIPhone(options?: Partial<FakeState> & { port?: number }): Promise<FakeIPhone>;
