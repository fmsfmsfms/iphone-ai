export interface FakeDevice {
  id: number;
  udid: string;
  productType: string;
  connection?: 'USB' | 'Network';
  /** Its lockdown service accepts connections and never answers. */
  silent?: boolean;
}
export interface FakeState {
  devices: FakeDevice[];
  wda: boolean | 'silent';
  size: { width: number; height: number };
  orientation: 'PORTRAIT' | 'LANDSCAPE';
  source: unknown;
  frames: number[];
  screenshot: Buffer | null;
  error: string | null;
}
export interface FakeIPhone {
  state: FakeState;
  requests: string[];
  ports: number[];
  port: number;
  address: string;
  close(): Promise<void>;
}
export const SOURCE: unknown;
export function png(width: number, height: number, shade: number): Buffer;
export function startFakeIPhone(options?: Partial<FakeState> & { port?: number }): Promise<FakeIPhone>;
