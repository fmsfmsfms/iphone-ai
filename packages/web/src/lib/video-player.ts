// Decodes the iPhone's H.265 pictures with the browser's own video decoder.

/** What the iPhone sends (up to 2034 pixels high, 60 pictures a second). */
const TYPICAL_CODEC = 'hev1.1.6.L150.B0';
/** More waiting pictures than this: the computer cannot keep up; go on from the next key picture. */
const MAX_WAITING = 10;

export interface VideoPlayer {
  /** False when the picture was not taken: a key picture is needed first. */
  decode(data: Uint8Array<ArrayBuffer>, options: { key: boolean; codec: string; id: number; width: number; height: number }): boolean;
  close(): void;
}

export type CreateVideoPlayer = (onPicture: (id: number, frame: VideoFrame) => void, onError: () => void) => VideoPlayer;

/** Whether this browser can show it. WebCodecs exists only on localhost and https pages. */
export async function canPlayVideo(): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined') return false;
  try {
    return (await VideoDecoder.isConfigSupported({ codec: TYPICAL_CODEC, optimizeForLatency: true })).supported === true;
  } catch {
    return false;
  }
}

/**
 * The iPhone's encoder fills its picture up to 1408 × 2048 with black on the
 * right and at the bottom, and browsers disagree about showing that.
 */
function cropped(frame: VideoFrame, { width, height }: { width: number; height: number }): VideoFrame {
  const visible = frame.visibleRect;
  if (!visible || (visible.width === width && visible.height === height) || visible.width < width || visible.height < height) return frame;
  const picture = new VideoFrame(frame, { visibleRect: { x: visible.x, y: visible.y, width, height }, displayWidth: width, displayHeight: height });
  frame.close();
  return picture;
}

export const createVideoPlayer: CreateVideoPlayer = (onPicture, onError) => {
  let format = '';
  let started = false;
  let size = { width: 0, height: 0 };
  const decoder = new VideoDecoder({ output: (frame) => onPicture(frame.timestamp, cropped(frame, size)), error: onError });
  return {
    decode(data, options) {
      if (decoder.state === 'closed') return false;
      if (decoder.decodeQueueSize > MAX_WAITING) started = false;
      if (!started && !options.key) return false;
      const { codec, width, height } = options;
      if (format !== `${codec} ${width}x${height}`) {
        if (!options.key) return false;
        format = `${codec} ${width}x${height}`;
        size = { width, height };
        // Without the size, Chromium scales every picture to 1280 × 720.
        decoder.configure({ codec, codedWidth: width, codedHeight: height, optimizeForLatency: true });
      }
      started = true;
      decoder.decode(new EncodedVideoChunk({ type: options.key ? 'key' : 'delta', timestamp: options.id, data }));
      return true;
    },
    close() {
      if (decoder.state !== 'closed') decoder.close();
    },
  };
};
