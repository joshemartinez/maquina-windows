/** GIF writer: colour quantisation (median cut), ordered dithering and LZW compression. */

/** 256 colours (r, g, b triplets) that best represent the pixels of a few sample pictures */
export function buildPalette(pictures: Uint8ClampedArray[], maxColors = 255): Uint8Array {
  // a few tens of thousands of pixels are plenty to find the colours of a screen recording
  const px: number[] = [];
  const budget = 60000;
  const perPicture = Math.max(1, Math.floor(budget / Math.max(1, pictures.length)));
  for (const pic of pictures) {
    const total = pic.length / 4;
    const step = Math.max(1, Math.floor(total / perPicture));
    for (let i = 0; i < total; i += step) px.push(pic[i * 4], pic[i * 4 + 1], pic[i * 4 + 2]);
  }
  const count = px.length / 3;
  if (!count) return new Uint8Array(256 * 3);
  const idx = new Uint32Array(count);
  for (let i = 0; i < count; i++) idx[i] = i;

  interface Box {
    from: number;
    to: number;
  }
  const rangeOf = (b: Box) => {
    let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
    for (let i = b.from; i < b.to; i++) {
      const p = idx[i] * 3;
      const r = px[p], g = px[p + 1], bl = px[p + 2];
      if (r < rMin) rMin = r;
      if (r > rMax) rMax = r;
      if (g < gMin) gMin = g;
      if (g > gMax) gMax = g;
      if (bl < bMin) bMin = bl;
      if (bl > bMax) bMax = bl;
    }
    const ranges = [rMax - rMin, gMax - gMin, bMax - bMin];
    const channel = ranges[0] >= ranges[1] && ranges[0] >= ranges[2] ? 0 : ranges[1] >= ranges[2] ? 1 : 2;
    return { channel, span: ranges[channel] };
  };
  const boxes: Box[] = [{ from: 0, to: count }];
  while (boxes.length < maxColors) {
    // split the box with the widest spread (weighted by how many pixels it holds)
    let best = -1;
    let bestScore = 0;
    let bestChannel = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.to - b.from < 2) continue;
      const { channel, span } = rangeOf(b);
      const score = span * Math.sqrt(b.to - b.from);
      if (span > 0 && score > bestScore) {
        best = i;
        bestScore = score;
        bestChannel = channel;
      }
    }
    if (best < 0) break;
    const b = boxes[best];
    const slice = Array.from(idx.subarray(b.from, b.to)).sort((x, y) => px[x * 3 + bestChannel] - px[y * 3 + bestChannel]);
    idx.set(slice, b.from);
    const mid = (b.from + b.to) >> 1;
    boxes.splice(best, 1, { from: b.from, to: mid }, { from: mid, to: b.to });
  }
  // 256 entries are written; the last one is kept free as the "transparent" colour of the delta frames
  const palette = new Uint8Array(256 * 3);
  boxes.forEach((b, i) => {
    let r = 0, g = 0, bl = 0;
    for (let k = b.from; k < b.to; k++) {
      const p = idx[k] * 3;
      r += px[p];
      g += px[p + 1];
      bl += px[p + 2];
    }
    const n = Math.max(1, b.to - b.from);
    palette[i * 3] = Math.round(r / n);
    palette[i * 3 + 1] = Math.round(g / n);
    palette[i * 3 + 2] = Math.round(bl / n);
  });
  return palette;
}

/** Palette entry reserved for "same as the previous picture" */
const TRANSPARENT = 255;

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

export class GifEncoder {
  private width: number;
  private height: number;
  private palette: Uint8Array;
  private loop: number;
  /** nearest palette entry for every 5-5-5 bit colour, filled as colours show up */
  private cube = new Int16Array(32768).fill(-1);
  private keys = new Int32Array(8209);
  private codes = new Int32Array(8209);

  constructor(width: number, height: number, palette: Uint8Array, loop = 0) {
    this.width = width;
    this.height = height;
    this.palette = palette;
    this.loop = loop;
  }

  header(): Uint8Array {
    const out: number[] = [];
    const w16 = (v: number) => out.push(v & 255, (v >> 8) & 255);
    out.push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
    w16(this.width);
    w16(this.height);
    out.push(0xf7, 0, 0); // global colour table of 256 entries
    for (let i = 0; i < 768; i++) out.push(this.palette[i] ?? 0);
    // loop forever (0) or `loop` times
    out.push(0x21, 0xff, 0x0b, ...Array.from("NETSCAPE2.0", (c) => c.charCodeAt(0)), 3, 1);
    w16(this.loop);
    out.push(0);
    return Uint8Array.from(out);
  }

  trailer(): Uint8Array {
    return Uint8Array.of(0x3b);
  }

  private nearest(r: number, g: number, b: number): number {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let hit = this.cube[key];
    if (hit >= 0) return hit;
    const cr = (r & 0xf8) | 4;
    const cg = (g & 0xf8) | 4;
    const cb = (b & 0xf8) | 4;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < TRANSPARENT; i++) {
      const dr = this.palette[i * 3] - cr;
      const dg = this.palette[i * 3 + 1] - cg;
      const db = this.palette[i * 3 + 2] - cb;
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    hit = best;
    this.cube[key] = hit;
    return hit;
  }

  /** Palette indices of a picture (with a light ordered dither so gradients do not band) */
  indices(rgba: Uint8ClampedArray | Uint8Array, dither = true): Uint8Array {
    const out = new Uint8Array(this.width * this.height);
    let o = 0;
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++, o++) {
        const p = o * 4;
        const d = dither ? (BAYER[(y & 3) * 4 + (x & 3)] - 7.5) * 2.4 : 0;
        const r = Math.min(255, Math.max(0, rgba[p] + d));
        const g = Math.min(255, Math.max(0, rgba[p + 1] + d));
        const b = Math.min(255, Math.max(0, rgba[p + 2] + d));
        out[o] = this.nearest(r, g, b);
      }
    }
    return out;
  }

  private previous: Uint8Array | null = null;

  /**
   * One picture, ready to append after the header. `delayCs` is its duration in hundredths of a second. Only the
   * rectangle that changed since the previous picture is stored (the rest is transparent), which makes recordings of
   * a mostly still screen many times smaller.
   */
  frame(rgba: Uint8ClampedArray | Uint8Array, delayCs: number, dither = true): Uint8Array {
    const idx = this.indices(rgba, dither);
    const prev = this.previous;
    this.previous = idx;
    if (!prev) return this.encodeIndices(idx, delayCs);
    const w = this.width;
    const h = this.height;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (idx[row + x] !== prev[row + x]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) {
      // nothing moved: a single transparent pixel keeps the timing
      return this.encodeRegion(Uint8Array.of(TRANSPARENT), 0, 0, 1, 1, delayCs, true);
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const region = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const i = (y0 + y) * w + x0 + x;
        region[y * bw + x] = idx[i] === prev[i] ? TRANSPARENT : idx[i];
      }
    }
    return this.encodeRegion(region, x0, y0, bw, bh, delayCs, true);
  }

  encodeIndices(indices: Uint8Array, delayCs: number): Uint8Array {
    return this.encodeRegion(indices, 0, 0, this.width, this.height, delayCs, false);
  }

  private encodeRegion(indices: Uint8Array, x: number, y: number, w: number, h: number, delayCs: number, transparent: boolean): Uint8Array {
    // graphic control: leave the previous picture in place (disposal 1), with or without a transparent colour
    const flags = transparent ? 0x05 : 0x04;
    const head = [0x21, 0xf9, 4, flags, delayCs & 255, (delayCs >> 8) & 255, transparent ? TRANSPARENT : 0, 0, 0x2c, x & 255, x >> 8, y & 255, y >> 8, w & 255, w >> 8, h & 255, h >> 8, 0, 8];
    const lzw = this.lzw(indices);
    const blocks: number[] = [];
    for (let i = 0; i < lzw.length; i += 255) {
      const n = Math.min(255, lzw.length - i);
      blocks.push(n);
      for (let k = 0; k < n; k++) blocks.push(lzw[i + k]);
    }
    blocks.push(0);
    const out = new Uint8Array(head.length + blocks.length);
    out.set(head, 0);
    out.set(blocks, head.length);
    return out;
  }

  private lzw(data: Uint8Array): Uint8Array {
    const CLEAR = 256;
    const EOI = 257;
    const out: number[] = [];
    let cur = 0;
    let bits = 0;
    let size = 9;
    let next = 258;
    const emit = (code: number) => {
      cur |= code << bits;
      bits += size;
      while (bits >= 8) {
        out.push(cur & 255);
        cur >>>= 8;
        bits -= 8;
      }
    };
    const keys = this.keys;
    const codes = this.codes;
    const H = keys.length;
    keys.fill(-1);
    emit(CLEAR);
    let prefix = data[0];
    for (let i = 1; i < data.length; i++) {
      const c = data[i];
      const key = (prefix << 8) | c;
      let h = (key * 2654435761) >>> 0;
      h %= H;
      let found = -1;
      while (keys[h] !== -1) {
        if (keys[h] === key) {
          found = codes[h];
          break;
        }
        h = h + 1 === H ? 0 : h + 1;
      }
      if (found >= 0) {
        prefix = found;
        continue;
      }
      emit(prefix);
      if (next < 4096) {
        keys[h] = key;
        codes[h] = next++;
        if (next - 1 === 1 << size && size < 12) size++;
      } else {
        emit(CLEAR);
        keys.fill(-1);
        next = 258;
        size = 9;
      }
      prefix = c;
    }
    emit(prefix);
    emit(EOI);
    if (bits > 0) out.push(cur & 255);
    return Uint8Array.from(out);
  }
}
