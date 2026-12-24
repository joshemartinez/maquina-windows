import { Mp4Muxer } from "./mp4.ts";
import { studio } from "./bridge.ts";

/**
 * Records the camera into its own MP4 next to the screen recording, with the same clock: both start together and both
 * leave out the pauses, so the editor can lay one over the other without any manual alignment.
 */

export interface CameraDevice {
  id: string;
  label: string;
}

export async function listCameras(): Promise<CameraDevice[]> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "videoinput").map((d, i) => ({ id: d.deviceId, label: d.label || `Cámara ${i + 1}` }));
  } catch {
    return [];
  }
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The camera needs WebCodecs and MediaStreamTrackProcessor; WebKitGTK (Linux) has neither. */
export const webcamSupported =
  typeof VideoEncoder !== "undefined" && typeof MediaStreamTrackProcessor !== "undefined";

export class WebcamRecorder {
  private stream: MediaStream;
  private encoder: VideoEncoder | null = null;
  private muxer: Mp4Muxer | null = null;
  private running = false;
  private paused = false;
  private pausedMs = 0;
  private pausedAt = 0;
  private t0 = 0;
  private loop: Promise<void> | null = null;
  private failure: unknown = null;
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  width = 0;
  height = 0;

  private constructor(stream: MediaStream) {
    this.stream = stream;
  }

  /** Asks for the camera (the system may show its permission prompt the first time) */
  static async open(deviceId: string | null): Promise<WebcamRecorder> {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    return new WebcamRecorder(stream);
  }

  /** Starts writing to `path`; `t0` is the performance.now() at which the screen recording began */
  async start(path: string, t0: number): Promise<void> {
    // The camera needs WebCodecs AND frame-by-frame track reading (MediaStreamTrackProcessor):
    // WebKitGTK has neither, so the option is refused up front instead of exploding mid-recording.
    if (typeof VideoEncoder === "undefined" || typeof MediaStreamTrackProcessor === "undefined") {
      throw new Error("Este navegador no puede grabar la cámara (falta WebCodecs)");
    }
    const track = this.stream.getVideoTracks()[0];
    const s = track.getSettings();
    this.width = even(s.width ?? 1280);
    this.height = even(s.height ?? 720);
    await studio.writeAt(path, 0, new Uint8Array(0), true);
    this.muxer = new Mp4Muxer({ write: (bytes, offset) => studio.writeAt(path, offset, bytes) }, { width: this.width, height: this.height });
    const muxer = this.muxer;
    const config: VideoEncoderConfig = { codec: "avc1.64001f", width: this.width, height: this.height, bitrate: 3_000_000, framerate: 30, latencyMode: "realtime", avc: { format: "avc" } };
    const support = await VideoEncoder.isConfigSupported(config);
    if (!support.supported) throw new Error("Este equipo no puede codificar la cámara");
    this.encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideo(chunk, meta), error: (e) => (this.failure = e) });
    this.encoder.configure(config);
    this.t0 = t0;
    this.running = true;
    const processor = new MediaStreamTrackProcessor({ track });
    this.reader = processor.readable.getReader() as ReadableStreamDefaultReader<VideoFrame>;
    const reader = this.reader;
    let n = 0;
    this.loop = (async () => {
      while (this.running) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (this.paused || !this.encoder) {
          frame.close();
          continue;
        }
        const ts = Math.max(0, Math.round((performance.now() - this.t0 - this.pausedMs) * 1000));
        const out = new VideoFrame(frame, { timestamp: ts });
        frame.close();
        try {
          this.encoder.encode(out, { keyFrame: n++ % 30 === 0 });
        } finally {
          out.close();
        }
        if (this.encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 4));
      }
    })().catch((e) => (this.failure = e));
  }

  setPaused(paused: boolean) {
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) this.pausedAt = performance.now();
    else this.pausedMs += performance.now() - this.pausedAt;
  }

  /** Closes the file; returns its size in pixels */
  async stop(): Promise<{ width: number; height: number } | null> {
    this.running = false;
    try {
      await this.reader?.cancel();
    } catch {
      // already closed
    }
    await this.loop;
    this.stream.getTracks().forEach((t) => t.stop());
    if (!this.encoder || !this.muxer) return null;
    try {
      await this.encoder.flush();
      this.encoder.close();
      if (this.failure) throw this.failure;
      await this.muxer.finalize();
      return { width: this.width, height: this.height };
    } catch {
      return null;
    }
  }

  /** Gives the camera back without keeping anything (recording cancelled) */
  discard() {
    this.running = false;
    this.stream.getTracks().forEach((t) => t.stop());
  }
}
