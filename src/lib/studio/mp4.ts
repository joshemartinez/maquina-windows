/**
 * A small MP4 writer for what the browser's encoders produce: one H.264 track and, optionally, one AAC track.
 * The picture and sound data is streamed to disk as it arrives and the index (moov) is written at the end, so a long
 * export never needs the whole file in memory.
 */

export interface Mp4Sink {
  /** Writes the bytes at that offset of the file */
  write(bytes: Uint8Array, offset: number): Promise<void> | void;
}

export interface Mp4Options {
  width: number;
  height: number;
  audio?: { sampleRate: number; channels: number } | null;
}

interface Track {
  sizes: number[];
  offsets: number[];
  /** Presentation time of each sample, in microseconds */
  times: number[];
  durations: number[];
  keys: number[];
  /** Bytes describing how to decode (avcC / AudioSpecificConfig) */
  config: Uint8Array | null;
}

const newTrack = (): Track => ({ sizes: [], offsets: [], times: [], durations: [], keys: [], config: null });

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const u8 = (...v: number[]) => Uint8Array.from(v);
const u16 = (v: number) => u8((v >>> 8) & 255, v & 255);
const u32 = (v: number) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const u64 = (v: number) => concat([u32(Math.floor(v / 2 ** 32)), u32(v >>> 0)]);
const fourcc = (s: string) => u8(s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3));
const zeros = (n: number) => new Uint8Array(n);

export function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  return concat([u32(8 + body.length), fourcc(type), body]);
}
const fullBox = (type: string, version: number, flags: number, ...payload: Uint8Array[]) => box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...payload);

const MATRIX = concat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);
const VIDEO_TIMESCALE = 1_000_000;
const MOVIE_TIMESCALE = 1000;
const HEADER = 48; // ftyp (32) + mdat header with a 64-bit size (16)

/** Length of an MPEG-4 descriptor, in the 4-byte form that every reader accepts */
function descriptor(tag: number, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  const n = body.length;
  return concat([u8(tag, 0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f), 0x80 | ((n >> 7) & 0x7f), n & 0x7f), body]);
}

export class Mp4Muxer {
  private video = newTrack();
  private audio = newTrack();
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private pendingStart = HEADER;
  private position = HEADER;
  private started = false;
  private failed: unknown = null;
  private flushing: Promise<void> = Promise.resolve();

  private sink: Mp4Sink;
  private opts: Mp4Options;

  constructor(sink: Mp4Sink, opts: Mp4Options) {
    this.sink = sink;
    this.opts = opts;
  }

  private queue(bytes: Uint8Array) {
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    this.position += bytes.length;
    if (this.pendingBytes >= 4 * 1024 * 1024) this.flush();
  }

  private flush() {
    if (!this.pendingBytes) return;
    const data = concat(this.pending);
    const at = this.pendingStart;
    this.pending = [];
    this.pendingBytes = 0;
    this.pendingStart = this.position;
    // writes go out one after another and in order
    this.flushing = this.flushing.then(() => this.sink.write(data, at)).catch((e) => {
      this.failed = e;
    });
  }

  /** Resolves when everything queued so far is on disk (use it as back-pressure) */
  async drain() {
    this.flush();
    await this.flushing;
    if (this.failed) throw this.failed;
  }

  private copy(chunk: { byteLength: number; copyTo(dest: AllowSharedBufferSource): void }): Uint8Array {
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    return bytes;
  }

  addVideo(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) {
    const desc = meta?.decoderConfig?.description;
    if (desc && !this.video.config) this.video.config = new Uint8Array(desc instanceof ArrayBuffer ? desc : (desc as ArrayBufferView).buffer.slice((desc as ArrayBufferView).byteOffset, (desc as ArrayBufferView).byteOffset + (desc as ArrayBufferView).byteLength));
    if (!this.video.config) throw new Error("El codificador de video no entregó su configuración");
    this.started = true;
    const bytes = this.copy(chunk);
    const t = this.video;
    if (chunk.type === "key") t.keys.push(t.sizes.length + 1);
    t.offsets.push(this.position);
    t.sizes.push(bytes.length);
    t.times.push(chunk.timestamp);
    this.queue(bytes);
  }

  addAudio(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) {
    const desc = meta?.decoderConfig?.description;
    if (desc && !this.audio.config) this.audio.config = new Uint8Array(desc instanceof ArrayBuffer ? desc : (desc as ArrayBufferView).buffer.slice((desc as ArrayBufferView).byteOffset, (desc as ArrayBufferView).byteOffset + (desc as ArrayBufferView).byteLength));
    if (!this.audio.config) throw new Error("El codificador de audio no entregó su configuración");
    this.started = true;
    const bytes = this.copy(chunk);
    const t = this.audio;
    t.offsets.push(this.position);
    t.sizes.push(bytes.length);
    t.times.push(chunk.timestamp);
    this.queue(bytes);
  }

  /** Writes the index and returns the size of the file */
  async finalize(): Promise<number> {
    if (!this.started) throw new Error("No hay nada que guardar");
    // durations from the gaps between samples; the last one repeats the one before
    for (const t of [this.video, this.audio]) {
      t.durations = t.times.map((time, i) => (i + 1 < t.times.length ? t.times[i + 1] - time : i > 0 ? t.times[i] - t.times[i - 1] : 33_333));
    }
    const dataSize = this.position - HEADER;
    const moov = this.moov();
    this.queue(moov);
    await this.drain();
    const head = concat([
      box("ftyp", fourcc("isom"), u32(512), fourcc("isom"), fourcc("iso2"), fourcc("avc1"), fourcc("mp41")),
      u32(1),
      fourcc("mdat"),
      u64(16 + dataSize),
    ]);
    await this.sink.write(head, 0);
    return this.position;
  }

  private moov(): Uint8Array {
    const traks: Uint8Array[] = [];
    const v = this.video;
    const videoEnd = v.times.length ? v.times[v.times.length - 1] + v.durations[v.durations.length - 1] : 0;
    let end = videoEnd;
    traks.push(this.videoTrak(1));
    if (this.opts.audio && this.audio.sizes.length) {
      const a = this.audio;
      end = Math.max(end, a.times[a.times.length - 1] + a.durations[a.durations.length - 1]);
      traks.push(this.audioTrak(2));
    }
    const movieDuration = Math.round((end / 1e6) * MOVIE_TIMESCALE);
    return box(
      "moov",
      fullBox("mvhd", 0, 0, u32(0), u32(0), u32(MOVIE_TIMESCALE), u32(movieDuration), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(traks.length + 1)),
      ...traks
    );
  }

  private tkhd(id: number, durationMs: number, w: number, h: number, audio: boolean) {
    return fullBox("tkhd", 0, 3, u32(0), u32(0), u32(id), u32(0), u32(durationMs), zeros(8), u16(0), u16(0), u16(audio ? 0x100 : 0), u16(0), MATRIX, u32(w * 0x10000), u32(h * 0x10000));
  }

  private sampleTables(t: Track, timescale: number, entry: Uint8Array, sync: boolean): Uint8Array {
    const n = t.sizes.length;
    const stts: Uint8Array[] = [];
    // run-length encoded durations
    let runs: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const d = Math.max(1, Math.round((t.durations[i] / 1e6) * timescale));
      const last = runs[runs.length - 1];
      if (last && last[1] === d) last[0]++;
      else runs.push([1, d]);
    }
    for (const [count, d] of runs) stts.push(u32(count), u32(d));
    const big = (t.offsets[n - 1] ?? 0) > 0xffffffff;
    const offsets = big ? concat(t.offsets.map(u64)) : concat(t.offsets.map(u32));
    return box(
      "stbl",
      fullBox("stsd", 0, 0, u32(1), entry),
      fullBox("stts", 0, 0, u32(runs.length), ...stts),
      ...(sync ? [fullBox("stss", 0, 0, u32(t.keys.length), ...t.keys.map(u32))] : []),
      fullBox("stsc", 0, 0, u32(1), u32(1), u32(1), u32(1)),
      fullBox("stsz", 0, 0, u32(0), u32(n), ...t.sizes.map(u32)),
      fullBox(big ? "co64" : "stco", 0, 0, u32(n), offsets)
    );
  }

  private videoTrak(id: number): Uint8Array {
    const t = this.video;
    const { width, height } = this.opts;
    const dur = t.times.length ? t.times[t.times.length - 1] + t.durations[t.durations.length - 1] : 0;
    const entry = box(
      "avc1",
      zeros(6),
      u16(1),
      zeros(16),
      u16(width),
      u16(height),
      u32(0x480000),
      u32(0x480000),
      u32(0),
      u16(1),
      zeros(32),
      u16(0x18),
      u16(0xffff),
      box("avcC", t.config!)
    );
    return box(
      "trak",
      this.tkhd(id, Math.round((dur / 1e6) * MOVIE_TIMESCALE), width, height, false),
      box(
        "mdia",
        fullBox("mdhd", 0, 0, u32(0), u32(0), u32(VIDEO_TIMESCALE), u32(Math.round(dur)), u16(0x55c4), u16(0)),
        fullBox("hdlr", 0, 0, u32(0), fourcc("vide"), zeros(12), new TextEncoder().encode("VideoHandler\0")),
        box("minf", fullBox("vmhd", 0, 1, zeros(8)), box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))), this.sampleTables(t, VIDEO_TIMESCALE, entry, true))
      )
    );
  }

  private audioTrak(id: number): Uint8Array {
    const t = this.audio;
    const { sampleRate, channels } = this.opts.audio!;
    const dur = t.times[t.times.length - 1] + t.durations[t.durations.length - 1];
    const esds = fullBox(
      "esds",
      0,
      0,
      descriptor(0x03, u16(id), u8(0), descriptor(0x04, u8(0x40, 0x15), zeros(3), u32(0), u32(0), descriptor(0x05, t.config!)), descriptor(0x06, u8(2)))
    );
    const entry = box("mp4a", zeros(6), u16(1), zeros(8), u16(channels), u16(16), u16(0), u16(0), u32(sampleRate * 0x10000), esds);
    return box(
      "trak",
      this.tkhd(id, Math.round((dur / 1e6) * MOVIE_TIMESCALE), 0, 0, true),
      box(
        "mdia",
        fullBox("mdhd", 0, 0, u32(0), u32(0), u32(sampleRate), u32(Math.round((dur / 1e6) * sampleRate)), u16(0x55c4), u16(0)),
        fullBox("hdlr", 0, 0, u32(0), fourcc("soun"), zeros(12), new TextEncoder().encode("SoundHandler\0")),
        box("minf", fullBox("smhd", 0, 0, u16(0), u16(0)), box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))), this.sampleTables(t, sampleRate, entry, false))
      )
    );
  }
}
