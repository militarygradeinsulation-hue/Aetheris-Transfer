// Lossless PCM audio codec (FLAC-style fixed prediction + Rice coding).
//
// Works per transfer chunk and is byte-exact: bytes outside the PCM data region
// (headers, metadata, partial frames at chunk edges) are stored raw, and the
// whole sample frames are predicted and Rice-coded. Decoding rebuilds the exact
// original chunk, so SHA-256 verification, resume and delta sync are unaffected.
//
// Supported: WAV / Broadcast WAV (PCM or WAVE_FORMAT_EXTENSIBLE PCM), RF64,
// AIFF and AIFC (NONE / sowt). 16- and 24-bit integer, 1 to 16 channels.

export interface PcmLayout {
  dataStart: number;
  dataEnd: number;
  channels: number;
  bytesPerSample: 2 | 3;
  bigEndian: boolean;
  sampleRate: number;
  container: 'wav' | 'rf64' | 'aiff';
}

const AUDIO_EXT = /\.(wav|wave|bwf|rf64|aif|aiff|aifc)$/i;

export function looksLikePcmFile(fileName: string, mimeType: string): boolean {
  return AUDIO_EXT.test(fileName) || /audio\/(wav|wave|x-wav|vnd\.wave|aiff|x-aiff)/i.test(mimeType);
}

// --- Header detection (walks container chunks with small ranged reads) ---

async function readBytes(file: Blob, off: number, len: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(off, Math.min(file.size, off + len)).arrayBuffer());
}

const tag = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function validLayout(channels: number, bits: number): bits is 16 | 24 {
  return channels >= 1 && channels <= 16 && (bits === 16 || bits === 24);
}

export async function detectPcmLayout(file: Blob): Promise<PcmLayout | null> {
  const size = file.size;
  if (size < 44) return null;
  const head = await readBytes(file, 0, 12);
  const dv = new DataView(head.buffer);
  const kind = tag(head, 0);

  if ((kind === 'RIFF' || kind === 'RF64') && tag(head, 8) === 'WAVE') {
    let off = 12;
    let fmt: { pcm: boolean; channels: number; rate: number; blockAlign: number; bits: number } | null = null;
    let ds64Data: number | null = null;
    for (let guard = 0; off + 8 <= size && guard < 4096; guard++) {
      const h = await readBytes(file, off, 8);
      const hv = new DataView(h.buffer);
      const id = tag(h, 0);
      const chunkSize = hv.getUint32(4, true);
      const body = off + 8;
      if (id === 'ds64') {
        const b = await readBytes(file, body, 28);
        const bv = new DataView(b.buffer);
        ds64Data = bv.getUint32(8, true) + bv.getUint32(12, true) * 2 ** 32;
      } else if (id === 'fmt ') {
        const b = await readBytes(file, body, Math.min(chunkSize, 40));
        const bv = new DataView(b.buffer);
        const format = bv.getUint16(0, true);
        let pcm = format === 1;
        if (format === 0xfffe && b.length >= 26) pcm = bv.getUint16(24, true) === 1;
        fmt = {
          pcm,
          channels: bv.getUint16(2, true),
          rate: bv.getUint32(4, true),
          blockAlign: bv.getUint16(12, true),
          bits: bv.getUint16(14, true),
        };
      } else if (id === 'data') {
        if (!fmt || !fmt.pcm || !validLayout(fmt.channels, fmt.bits)) return null;
        if (fmt.blockAlign !== (fmt.channels * fmt.bits) / 8) return null;
        let dataSize = chunkSize === 0xffffffff && ds64Data !== null ? ds64Data : chunkSize;
        if (dataSize === 0 || dataSize === 0xffffffff) dataSize = size - body; // streamed header
        return {
          dataStart: body,
          dataEnd: Math.min(size, body + dataSize),
          channels: fmt.channels,
          bytesPerSample: (fmt.bits / 8) as 2 | 3,
          bigEndian: false,
          sampleRate: fmt.rate,
          container: kind === 'RF64' ? 'rf64' : 'wav',
        };
      }
      if (chunkSize === 0xffffffff) return null;
      off = body + chunkSize + (chunkSize & 1);
    }
    return null;
  }

  if (kind === 'FORM' && (tag(head, 8) === 'AIFF' || tag(head, 8) === 'AIFC')) {
    const isAifc = tag(head, 8) === 'AIFC';
    let off = 12;
    let comm: { channels: number; bits: number; rate: number; bigEndian: boolean } | null = null;
    let ssnd: { start: number; end: number } | null = null;
    for (let guard = 0; off + 8 <= size && guard < 4096; guard++) {
      const h = await readBytes(file, off, 8);
      const id = tag(h, 0);
      const chunkSize = new DataView(h.buffer).getUint32(4, false);
      const body = off + 8;
      if (id === 'COMM') {
        const b = await readBytes(file, body, Math.min(chunkSize, 26));
        const bv = new DataView(b.buffer);
        const channels = bv.getInt16(0, false);
        const bits = bv.getInt16(6, false);
        // 80-bit extended sample rate: exponent + 64-bit mantissa
        const exp = bv.getUint16(8, false) & 0x7fff;
        const mant = bv.getUint32(10, false) * 2 ** 32 + bv.getUint32(14, false);
        const rate = Math.round(mant * 2 ** (exp - 16383 - 63));
        let bigEndian = true;
        if (isAifc && b.length >= 22) {
          const comp = tag(b, 18);
          if (comp === 'sowt') bigEndian = false;
          else if (comp !== 'NONE' && comp !== 'twos') return null;
        }
        comm = { channels, bits, rate, bigEndian };
      } else if (id === 'SSND') {
        const b = await readBytes(file, body, 8);
        const dataOffset = new DataView(b.buffer).getUint32(0, false);
        ssnd = { start: body + 8 + dataOffset, end: Math.min(size, body + chunkSize) };
      }
      off = body + chunkSize + (chunkSize & 1);
    }
    if (!comm || !ssnd || !validLayout(comm.channels, comm.bits)) return null;
    return {
      dataStart: ssnd.start,
      dataEnd: ssnd.end,
      channels: comm.channels,
      bytesPerSample: (comm.bits / 8) as 2 | 3,
      bigEndian: comm.bigEndian,
      sampleRate: comm.rate,
      container: 'aiff',
    };
  }
  return null;
}

// --- Bit I/O ---

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  private acc = 0;
  private n = 0;
  constructor(initial: number) {
    this.buf = new Uint8Array(Math.max(1024, initial));
  }
  ensure(extra: number) {
    if (this.pos + extra <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  /** bits <= 24, value < 2^bits */
  write(value: number, bits: number) {
    this.acc = (this.acc << bits) | value;
    this.n += bits;
    while (this.n >= 8) {
      this.n -= 8;
      this.buf[this.pos++] = (this.acc >>> this.n) & 255;
    }
    this.acc &= (1 << this.n) - 1;
  }
  writeLong(value: number, bits: number) {
    if (bits > 24) {
      this.write(Math.floor(value / 16777216) & ((1 << (bits - 24)) - 1), bits - 24);
      this.write(value % 16777216, 24);
    } else if (bits > 0) {
      this.write(value, bits);
    }
  }
  /** u < 2^31, k <= 30 */
  rice(u: number, k: number) {
    let q = u >>> k;
    const low = k > 0 ? u & ((1 << k) - 1) : 0;
    if (q + 1 + k <= 24) {
      // q zeros, a one, then k low bits, in a single write
      this.write((1 << k) | low, q + 1 + k);
      return;
    }
    while (q >= 24) {
      this.write(0, 24);
      q -= 24;
    }
    this.write(1, q + 1);
    if (k > 0) this.writeLong(low, k);
  }
  flush() {
    if (this.n > 0) this.write(0, 8 - this.n);
  }
}

class BitReader {
  private acc = 0;
  private n = 0;
  constructor(private buf: Uint8Array, public pos: number) {}
  read(bits: number): number {
    while (this.n < bits) {
      this.acc = ((this.acc << 8) | (this.buf[this.pos++] ?? 0)) >>> 0;
      this.n += 8;
    }
    this.n -= bits;
    const v = this.acc >>> this.n;
    this.acc &= (1 << this.n) - 1;
    return v;
  }
  unary(): number {
    let q = 0;
    for (;;) {
      if (this.n === 0) {
        if (this.pos >= this.buf.length) throw new Error('PCM stream overrun');
        this.acc = this.buf[this.pos++];
        this.n = 8;
      }
      if (this.acc === 0) {
        q += this.n;
        this.n = 0;
        continue;
      }
      // acc < 2^n <= 2^31: position of the highest set bit ends the run of zeros.
      const hb = 31 - Math.clz32(this.acc);
      q += this.n - 1 - hb;
      this.n = hb;
      this.acc &= (1 << hb) - 1;
      return q;
    }
  }
  rice(k: number): number {
    const q = this.unary();
    if (k === 0) return q;
    const low = k > 24 ? this.read(k - 24) * 16777216 + this.read(24) : this.read(k);
    return q * 2 ** k + low;
  }
}

// --- Prediction ---

const BLOCK_FRAMES = 4096;
const PART_SIZE = 256;
const MAGIC = 0x314d4350; // 'PCM1'

function residualAt(x: Int32Array, i: number, order: number): number {
  const o = i < order ? i : order;
  switch (o) {
    case 0:
      return x[i];
    case 1:
      return x[i] - x[i - 1];
    case 2:
      return x[i] - 2 * x[i - 1] + x[i - 2];
    case 3:
      return x[i] - 3 * x[i - 1] + 3 * x[i - 2] - x[i - 3];
    default:
      return x[i] - 4 * x[i - 1] + 6 * x[i - 2] - 4 * x[i - 3] + x[i - 4];
  }
}

function predictAt(x: Int32Array, i: number, order: number): number {
  const o = i < order ? i : order;
  switch (o) {
    case 0:
      return 0;
    case 1:
      return x[i - 1];
    case 2:
      return 2 * x[i - 1] - x[i - 2];
    case 3:
      return 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3];
    default:
      return 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4];
  }
}

/** Best fixed order and an estimated bit cost for a signal block. */
function analyze(x: Int32Array): { order: number; cost: number } {
  const sums = [0, 0, 0, 0, 0];
  const n = x.length;
  for (let i = 4; i < n; i++) {
    const a = x[i], b = x[i - 1], c = x[i - 2], d = x[i - 3], e = x[i - 4];
    sums[0] += Math.abs(a);
    sums[1] += Math.abs(a - b);
    sums[2] += Math.abs(a - 2 * b + c);
    sums[3] += Math.abs(a - 3 * b + 3 * c - d);
    sums[4] += Math.abs(a - 4 * b + 6 * c - 4 * d + e);
  }
  let order = 0;
  for (let o = 1; o < 5; o++) if (sums[o] < sums[order]) order = o;
  const mean = sums[order] / Math.max(1, n - 4);
  const cost = n * (mean > 1 ? Math.log2(mean) + 2 : 2);
  return { order, cost };
}

const zig = (r: number) => (r >= 0 ? 2 * r : -2 * r - 1);

/** Exact Rice cost for k-1, k, k+1 in one pass. */
function riceCosts(u: Uint32Array, from: number, to: number, k: number): [number, number, number] {
  let a = 0, b = 0, c = 0;
  const k0 = k > 0 ? k - 1 : 0;
  for (let i = from; i < to; i++) {
    const v = u[i];
    a += v >>> k0;
    b += v >>> k;
    c += v >>> (k + 1);
  }
  const n = to - from;
  return [a + n * (1 + k0), b + n * (1 + k), c + n * (2 + k)];
}

function encodeSignal(w: BitWriter, x: Int32Array, order: number) {
  const n = x.length;
  w.write(order, 3);
  const u = new Uint32Array(n);
  for (let i = 0; i < n; i++) u[i] = zig(residualAt(x, i, order));
  for (let p = 0; p < n; p += PART_SIZE) {
    const end = Math.min(n, p + PART_SIZE);
    let sum = 0;
    for (let i = p; i < end; i++) sum += u[i];
    const mean = sum / (end - p);
    let k = mean >= 1 ? Math.min(29, Math.floor(Math.log2(mean))) : 0;
    const [cLo, cMid, cHi] = riceCosts(u, p, end, k);
    let best = cMid;
    if (k > 0 && cLo < best) {
      best = cLo;
      k -= 1;
    } else if (cHi < best) {
      best = cHi;
      k += 1;
    }
    w.write(k, 5);
    w.ensure((best >> 3) + 16);
    for (let i = p; i < end; i++) w.rice(u[i], k);
  }
}

function decodeSignal(r: BitReader, x: Int32Array) {
  const n = x.length;
  const order = r.read(3);
  if (order > 4) throw new Error('Bad PCM predictor order');
  for (let p = 0; p < n; p += PART_SIZE) {
    const end = Math.min(n, p + PART_SIZE);
    const k = r.read(5);
    let i = p;
    // Warm-up samples (fewer than `order` predecessors) use the generic path.
    for (; i < end && i < order; i++) x[i] = unzigFast(r.rice(k)) + predictAt(x, i, order);
    // Order-specialised hot loops.
    switch (order) {
      case 0:
        for (; i < end; i++) x[i] = unzigFast(r.rice(k));
        break;
      case 1:
        for (; i < end; i++) x[i] = unzigFast(r.rice(k)) + x[i - 1];
        break;
      case 2:
        for (; i < end; i++) x[i] = unzigFast(r.rice(k)) + 2 * x[i - 1] - x[i - 2];
        break;
      case 3:
        for (; i < end; i++) x[i] = unzigFast(r.rice(k)) + 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3];
        break;
      default:
        for (; i < end; i++)
          x[i] = unzigFast(r.rice(k)) + 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4];
    }
  }
}

/** Zigzag decode for u < 2^31. */
function unzigFast(u: number): number {
  return (u >>> 1) ^ -(u & 1);
}

// --- Sample I/O ---

function readSample(b: Uint8Array, o: number, bps: number, be: boolean): number {
  if (bps === 2) return be ? ((b[o] << 24) | (b[o + 1] << 16)) >> 16 : ((b[o + 1] << 24) | (b[o] << 16)) >> 16;
  return be
    ? ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8)) >> 8
    : ((b[o + 2] << 24) | (b[o + 1] << 16) | (b[o] << 8)) >> 8;
}

function writeSample(b: Uint8Array, o: number, v: number, bps: number, be: boolean) {
  if (bps === 2) {
    if (be) {
      b[o] = (v >> 8) & 255;
      b[o + 1] = v & 255;
    } else {
      b[o] = v & 255;
      b[o + 1] = (v >> 8) & 255;
    }
  } else if (be) {
    b[o] = (v >> 16) & 255;
    b[o + 1] = (v >> 8) & 255;
    b[o + 2] = v & 255;
  } else {
    b[o] = v & 255;
    b[o + 1] = (v >> 8) & 255;
    b[o + 2] = (v >> 16) & 255;
  }
}

// --- Chunk encode / decode ---

/**
 * Encode one transfer chunk. Returns null when the chunk holds no whole PCM
 * frames or compression would not save at least 5%.
 */
export function encodePcmChunk(chunk: Uint8Array, chunkStart: number, L: PcmLayout): Uint8Array | null {
  const ch = L.channels;
  const bps = L.bytesPerSample;
  const frameBytes = ch * bps;
  const chunkEnd = chunkStart + chunk.length;
  const regionStart = Math.max(chunkStart, L.dataStart);
  const regionEnd = Math.min(chunkEnd, L.dataEnd);
  if (regionEnd <= regionStart) return null;
  const alignedStart = L.dataStart + Math.ceil((regionStart - L.dataStart) / frameBytes) * frameBytes;
  const alignedEnd = L.dataStart + Math.floor((regionEnd - L.dataStart) / frameBytes) * frameBytes;
  const frames = (alignedEnd - alignedStart) / frameBytes;
  if (frames < 16) return null;

  const prefixLen = alignedStart - chunkStart;
  const trailingLen = chunkEnd - alignedEnd;

  // Deinterleave
  const chans: Int32Array[] = [];
  for (let c = 0; c < ch; c++) chans.push(new Int32Array(frames));
  for (let f = 0, o = prefixLen; f < frames; f++) {
    for (let c = 0; c < ch; c++, o += bps) chans[c][f] = readSample(chunk, o, bps, L.bigEndian);
  }

  const w = new BitWriter(chunk.length >> 1);
  for (let b = 0; b < frames; b += BLOCK_FRAMES) {
    const end = Math.min(frames, b + BLOCK_FRAMES);
    w.ensure((end - b) * frameBytes * 2 + 64);
    if (ch === 2) {
      const left = chans[0].subarray(b, end);
      const right = chans[1].subarray(b, end);
      const n = end - b;
      const side = new Int32Array(n);
      const mid = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        side[i] = left[i] - right[i];
        mid[i] = (left[i] + right[i]) >> 1;
      }
      const aL = analyze(left), aR = analyze(right), aS = analyze(side), aM = analyze(mid);
      const modes = [aL.cost + aR.cost, aL.cost + aS.cost, aS.cost + aR.cost, aM.cost + aS.cost];
      let mode = 0;
      for (let m = 1; m < 4; m++) if (modes[m] < modes[mode]) mode = m;
      w.write(mode, 2);
      if (mode === 0) {
        encodeSignal(w, left, aL.order);
        encodeSignal(w, right, aR.order);
      } else if (mode === 1) {
        encodeSignal(w, left, aL.order);
        encodeSignal(w, side, aS.order);
      } else if (mode === 2) {
        encodeSignal(w, side, aS.order);
        encodeSignal(w, right, aR.order);
      } else {
        encodeSignal(w, mid, aM.order);
        encodeSignal(w, side, aS.order);
      }
    } else {
      for (let c = 0; c < ch; c++) {
        const sig = chans[c].subarray(b, end);
        encodeSignal(w, sig, analyze(sig).order);
      }
    }
  }
  w.flush();

  const headerLen = 24;
  const total = headerLen + prefixLen + trailingLen + w.pos;
  if (total >= chunk.length * 0.95) return null;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  out[4] = ch;
  out[5] = bps;
  out[6] = L.bigEndian ? 1 : 0;
  dv.setUint32(8, prefixLen, true);
  dv.setUint32(12, frames, true);
  dv.setUint32(16, trailingLen, true);
  dv.setUint32(20, chunk.length, true);
  out.set(chunk.subarray(0, prefixLen), headerLen);
  out.set(chunk.subarray(chunk.length - trailingLen), headerLen + prefixLen);
  out.set(w.buf.subarray(0, w.pos), headerLen + prefixLen + trailingLen);
  return out;
}

export function decodePcmChunk(packed: Uint8Array): Uint8Array {
  const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('Not a PCM-coded chunk');
  const ch = packed[4];
  const bps = packed[5];
  const be = packed[6] === 1;
  const prefixLen = dv.getUint32(8, true);
  const frames = dv.getUint32(12, true);
  const trailingLen = dv.getUint32(16, true);
  const totalLen = dv.getUint32(20, true);
  const frameBytes = ch * bps;
  if (prefixLen + frames * frameBytes + trailingLen !== totalLen) throw new Error('PCM chunk size mismatch');

  const out = new Uint8Array(totalLen);
  out.set(packed.subarray(24, 24 + prefixLen), 0);
  out.set(packed.subarray(24 + prefixLen, 24 + prefixLen + trailingLen), totalLen - trailingLen);

  const r = new BitReader(packed, 24 + prefixLen + trailingLen);
  for (let b = 0; b < frames; b += BLOCK_FRAMES) {
    const n = Math.min(frames, b + BLOCK_FRAMES) - b;
    const sigs: Int32Array[] = [];
    if (ch === 2) {
      const mode = r.read(2);
      const s0 = new Int32Array(n);
      const s1 = new Int32Array(n);
      decodeSignal(r, s0);
      decodeSignal(r, s1);
      const left = new Int32Array(n);
      const right = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        if (mode === 0) {
          left[i] = s0[i];
          right[i] = s1[i];
        } else if (mode === 1) {
          left[i] = s0[i];
          right[i] = s0[i] - s1[i];
        } else if (mode === 2) {
          right[i] = s1[i];
          left[i] = s0[i] + s1[i];
        } else {
          const side = s1[i];
          const m = s0[i] * 2 + (side & 1);
          left[i] = (m + side) >> 1;
          right[i] = (m - side) >> 1;
        }
      }
      sigs.push(left, right);
    } else {
      for (let c = 0; c < ch; c++) {
        const s = new Int32Array(n);
        decodeSignal(r, s);
        sigs.push(s);
      }
    }
    let o = prefixLen + b * frameBytes;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++, o += bps) writeSample(out, o, sigs[c][i], bps, be);
    }
  }
  return out;
}
