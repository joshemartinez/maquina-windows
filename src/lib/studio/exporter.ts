import { CameraTrack } from "./camera.ts";
import { outputSize, renderFrame, resolveHeight, type Scene } from "./compose.ts";
import { CursorTrack } from "./cursor.ts";
import { GifEncoder, buildPalette } from "./gif.ts";
import { Mp4Muxer } from "./mp4.ts";
import { buildSegments, outToSrc, outputDuration, type Segment } from "./timeline.ts";
import type { ExportSettings, Project, Telemetry } from "./types.ts";
import { studio, joinPath } from "./bridge.ts";

/**
 * Turns the project into a file. The same renderFrame the preview uses draws every picture; the source video is read
 * frame by frame (so the speed of the export does not depend on the length of the clip) and the browser's own
 * hardware encoders do the compression.
 */

export interface ExportRequest {
  project: Project;
  telemetry: Telemetry;
  settings: ExportSettings;
  bgImage: CanvasImageSource | null;
  onProgress: (fraction: number, text: string) => void;
  signal: AbortSignal;
}

export interface ExportResult {
  path: string;
  bytes: number;
  seconds: number;
  width: number;
  height: number;
}

const cancelled = () => new DOMException("Exportación cancelada", "AbortError");

function safeName(name: string): string {
  return (name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/\s+/g, " ").trim() || "Grabación").slice(0, 60);
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Reads a video one picture at a time, at the exact moments asked for */
export class FrameReader {
  readonly video: HTMLVideoElement;
  private constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  static async open(url: string): Promise<FrameReader> {
    const v = document.createElement("video");
    // CORS mode keeps the canvas clean: a tainted one cannot be encoded or read back
    v.crossOrigin = "anonymous";
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    v.src = url;
    await new Promise<void>((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error("No se pudo leer el video grabado"));
    });
    return new FrameReader(v);
  }

  async at(t: number): Promise<void> {
    const v = this.video;
    const target = Math.min(Math.max(0, t), Math.max(0, (v.duration || t) - 0.001));
    if (Math.abs(v.currentTime - target) < 1e-3 && v.readyState >= 2) return;
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("El video tardó demasiado en responder")), 8000);
      v.onseeked = () => {
        clearTimeout(timer);
        res();
      };
      v.currentTime = target;
    });
  }

  close() {
    this.video.removeAttribute("src");
    this.video.load();
  }
}

/** The camera video, read in step with the screen (only when the project has one and it is shown) */
async function openWebcam(project: Project): Promise<{ at(t: number): Promise<{ source: CanvasImageSource; w: number; h: number } | null>; close(): void } | null> {
  if (!project.webcam || !project.webcamLook.enabled) return null;
  try {
    const r = await FrameReader.open(studio.url(project.webcam));
    return {
      async at(t) {
        // the camera may be a hair shorter than the screen: hold its last picture
        await r.at(Math.min(t, Math.max(0, (r.video.duration || t) - 0.05)));
        return { source: r.video, w: r.video.videoWidth, h: r.video.videoHeight };
      },
      close: () => r.close(),
    };
  } catch {
    return null;
  }
}

export function makeScene(project: Project, telemetry: Telemetry, bgImage: CanvasImageSource | null): Scene {
  const cursor = telemetry.cursor.length ? new CursorTrack(telemetry, project.cursor.smoothing) : null;
  return { project, cursor, camera: new CameraTrack(project, cursor, project.duration), bgImage };
}

/* ---------- audio ---------- */

async function decodeAudio(project: Project): Promise<AudioBuffer | null> {
  try {
    const size = await studio.size(project.video);
    const bytes = await studio.readRange(project.video, 0, size);
    const ctx = new OfflineAudioContext(2, 1, 48000);
    return await ctx.decodeAudioData(bytes.slice(0));
  } catch {
    return null;
  }
}

/** The audio after the cuts and speed changes, resampled and with the volume applied */
function editAudio(src: AudioBuffer, segs: Segment[], volume: number): Float32Array[] {
  const sr = src.sampleRate;
  const total = Math.ceil(outputDuration(segs) * sr);
  const out = [new Float32Array(total), new Float32Array(total)];
  const inCh = [src.getChannelData(0), src.getChannelData(Math.min(1, src.numberOfChannels - 1))];
  for (const s of segs) {
    const start = Math.floor(s.out0 * sr);
    const n = Math.min(total - start, Math.floor(((s.src1 - s.src0) / s.speed) * sr));
    for (let j = 0; j < n; j++) {
      const pos = (s.src0 + (j / sr) * s.speed) * sr;
      const i = Math.floor(pos);
      const f = pos - i;
      for (let c = 0; c < 2; c++) {
        const a = inCh[c][i] ?? 0;
        const b = inCh[c][i + 1] ?? a;
        out[c][start + j] = (a + (b - a) * f) * volume;
      }
    }
  }
  return out;
}

/* ---------- MP4 ---------- */

/** H.264 profile/level that covers the size and frame rate */
async function pickH264(w: number, h: number, fps: number, bitrate: number): Promise<VideoEncoderConfig> {
  const mbps = Math.ceil(w / 16) * Math.ceil(h / 16) * fps;
  const level = mbps <= 245760 ? 0x28 : mbps <= 522240 ? 0x2a : mbps <= 983040 ? 0x33 : 0x34;
  const hex = level.toString(16).padStart(2, "0");
  const base = { width: w, height: h, bitrate, framerate: fps, latencyMode: "quality" as const, avc: { format: "avc" as const } };
  for (const codec of [`avc1.6400${hex}`, `avc1.4d00${hex}`, `avc1.4200${hex}`]) {
    for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
      const cfg: VideoEncoderConfig = { ...base, codec, hardwareAcceleration };
      try {
        if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg;
      } catch {
        // try the next one
      }
    }
  }
  throw new Error("Este equipo no puede codificar H.264");
}

async function exportMp4(req: ExportRequest, path: string, writeAt: (b: Uint8Array, o: number) => Promise<void>): Promise<ExportResult> {
  const { project, settings, signal } = req;
  const started = performance.now();
  const segs = buildSegments(project.duration, project.cuts, project.speeds);
  const outDur = outputDuration(segs);
  if (outDur <= 0) throw new Error("No queda nada que exportar: los cortes quitan todo el video");
  const fps = settings.fps;
  const total = Math.max(1, Math.round(outDur * fps));
  const { w, h } = outputSize(project, resolveHeight(project, settings.height));
  // screen content is mostly sharp text and edges: far more bits per pixel than camera video needs
  const bpp = [0.07, 0.11, 0.17][settings.quality];
  const bitrate = Math.round(Math.max(4e6, Math.min(150e6, w * h * fps * bpp)));
  const config = await pickH264(w, h, fps, bitrate);

  const scene = makeScene(project, req.telemetry, req.bgImage);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { alpha: false }) as OffscreenCanvasRenderingContext2D;
  const reader = await FrameReader.open(studio.url(project.video));
  const cam = await openWebcam(project);

  // sound first: it is small, and the picture then goes out with the right sound next to it
  const wantsAudio = project.hasAudio && !project.audio.muted;
  const audioChunks: { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[] = [];
  let audioOk = false;
  if (wantsAudio && typeof AudioEncoder !== "undefined") {
    req.onProgress(0, "Preparando el audio…");
    const decoded = await decodeAudio(project);
    if (decoded) {
      const pcm = editAudio(decoded, segs, project.audio.volume);
      const aconf: AudioEncoderConfig = { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 2, bitrate: 192000, aac: { format: "aac" } } as AudioEncoderConfig;
      if ((await AudioEncoder.isConfigSupported(aconf)).supported) {
        let aerr: unknown = null;
        const aenc = new AudioEncoder({ output: (chunk, meta) => audioChunks.push({ chunk, meta }), error: (e) => (aerr = e) });
        aenc.configure(aconf);
        const step = 4096;
        for (let i = 0; i < pcm[0].length; i += step) {
          const n = Math.min(step, pcm[0].length - i);
          const planar = new Float32Array(n * 2);
          planar.set(pcm[0].subarray(i, i + n), 0);
          planar.set(pcm[1].subarray(i, i + n), n);
          const data = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((i / 48000) * 1e6), data: planar });
          aenc.encode(data);
          data.close();
          if (signal.aborted) throw cancelled();
        }
        await aenc.flush();
        aenc.close();
        if (aerr) throw aerr;
        audioOk = audioChunks.length > 0;
      }
    }
  }

  const muxer = new Mp4Muxer({ write: writeAt }, { width: w, height: h, audio: audioOk ? { sampleRate: 48000, channels: 2 } : null });
  let nextAudio = 0;
  const pushAudioUpTo = (us: number) => {
    while (nextAudio < audioChunks.length && audioChunks[nextAudio].chunk.timestamp <= us) {
      const a = audioChunks[nextAudio++];
      muxer.addAudio(a.chunk, a.meta);
    }
  };

  let encoderError: unknown = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      pushAudioUpTo(chunk.timestamp);
      muxer.addVideo(chunk, meta);
    },
    error: (e) => (encoderError = e),
  });
  encoder.configure(config);
  const keyEvery = fps * 2;

  try {
    for (let i = 0; i < total; i++) {
      if (signal.aborted) throw cancelled();
      if (encoderError) throw encoderError;
      const tSrc = outToSrc(segs, i / fps);
      await reader.at(tSrc);
      const webcam = await cam?.at(tSrc);
      renderFrame(ctx, w, h, scene, reader.video, tSrc, webcam ?? null);
      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: i % keyEvery === 0 });
      frame.close();
      while (encoder.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 2));
      if (i % 30 === 0) {
        await muxer.drain();
        const elapsed = (performance.now() - started) / 1000;
        const eta = i > 0 ? (elapsed / i) * (total - i) : 0;
        req.onProgress((i / total) * 0.96, eta > 1 ? `Exportando… faltan ${Math.ceil(eta)} s` : "Exportando…");
      }
    }
    await encoder.flush();
    if (encoderError) throw encoderError;
    pushAudioUpTo(Infinity);
    req.onProgress(0.97, "Cerrando el archivo…");
    const bytes = await muxer.finalize();
    return { path, bytes, seconds: (performance.now() - started) / 1000, width: w, height: h };
  } finally {
    try {
      encoder.close();
    } catch {
      // already closed
    }
    reader.close();
    cam?.close();
  }
}

/* ---------- GIF ---------- */

async function exportGif(req: ExportRequest, path: string, writeAt: (b: Uint8Array, o: number) => Promise<void>): Promise<ExportResult> {
  const { project, settings, signal } = req;
  const started = performance.now();
  const segs = buildSegments(project.duration, project.cuts, project.speeds);
  const outDur = outputDuration(segs);
  if (outDur <= 0) throw new Error("No queda nada que exportar: los cortes quitan todo el video");
  const fps = Math.min(settings.fps, 20);
  const total = Math.max(1, Math.round(outDur * fps));
  const { w, h } = outputSize(project, resolveHeight(project, settings.height));
  const scene = makeScene(project, req.telemetry, req.bgImage);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  const reader = await FrameReader.open(studio.url(project.video));
  const cam = await openWebcam(project);
  try {
    // the palette comes from a handful of pictures spread over the clip
    const samples: Uint8ClampedArray[] = [];
    const nSamples = Math.min(8, total);
    for (let k = 0; k < nSamples; k++) {
      const i = Math.floor((k / nSamples) * total);
      const tSrc = outToSrc(segs, i / fps);
      await reader.at(tSrc);
      renderFrame(ctx, w, h, scene, reader.video, tSrc, (await cam?.at(tSrc)) ?? null);
      samples.push(ctx.getImageData(0, 0, w, h).data);
      if (signal.aborted) throw cancelled();
    }
    const enc = new GifEncoder(w, h, buildPalette(samples), 0);
    let offset = 0;
    const head = enc.header();
    await writeAt(head, offset);
    offset += head.length;
    const delay = Math.max(2, Math.round(100 / fps));
    for (let i = 0; i < total; i++) {
      if (signal.aborted) throw cancelled();
      const tSrc = outToSrc(segs, i / fps);
      await reader.at(tSrc);
      renderFrame(ctx, w, h, scene, reader.video, tSrc, (await cam?.at(tSrc)) ?? null);
      const bytes = enc.frame(ctx.getImageData(0, 0, w, h).data, delay);
      await writeAt(bytes, offset);
      offset += bytes.length;
      if (i % 5 === 0) {
        const elapsed = (performance.now() - started) / 1000;
        const eta = i > 0 ? (elapsed / i) * (total - i) : 0;
        req.onProgress((i / total) * 0.98, eta > 1 ? `Creando el GIF… faltan ${Math.ceil(eta)} s` : "Creando el GIF…");
      }
    }
    const tail = enc.trailer();
    await writeAt(tail, offset);
    offset += tail.length;
    return { path, bytes: offset, seconds: (performance.now() - started) / 1000, width: w, height: h };
  } finally {
    reader.close();
    cam?.close();
  }
}

export async function exportProject(req: ExportRequest): Promise<ExportResult> {
  const root = await studio.root();
  const path = joinPath(joinPath(root, "Exports"), `${safeName(req.project.name)} ${stamp()}.${req.settings.format}`);
  // start from an empty file; the writers then place their bytes where they belong
  await studio.writeAt(path, 0, new Uint8Array(0), true);
  const writeAt = (bytes: Uint8Array, offset: number) => studio.writeAt(path, offset, bytes);
  return req.settings.format === "gif" ? exportGif(req, path, writeAt) : exportMp4(req, path, writeAt);
}
