/**
 * Dependency-free PNG encoder (8-bit RGBA) used to honour the `pngCompression`
 * input. The HTML canvas encoder ignores `quality` for `image/png` (it only
 * applies to JPEG/WebP), so PNG effort levels 0–9 are implemented here:
 *
 *   - level 0: stored (uncompressed) zlib stream — fastest, largest output
 *   - levels 1–8: PNG row filters of increasing sophistication + zlib via
 *     the built-in `CompressionStream` (no library needed)
 *   - level 9: adaptive — all five filters are tried per row and the one with
 *     the smallest absolute sum wins (the classic libpng heuristic)
 *
 * Returns `null` when the environment cannot encode (missing `CompressionStream`
 * for levels > 0, empty canvas), so callers fall back to the browser encoder.
 */

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY = new Uint8Array(0);

/** Filter type per level (index 0–9); `-1` = adaptive (try all five per row). */
const FILTER_BY_LEVEL = [0, 0, 0, 1, 1, 2, 2, 4, 4, -1];

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a += bytes[i];
    b += a;
    if ((i & 0xfff) === 0xfff) {
      a %= 65521;
      b %= 65521;
    }
  }
  a %= 65521;
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) {
    return left;
  }
  if (pb <= pc) {
    return up;
  }
  return upLeft;
}

/**
 * Applies PNG filter `type` to one scanline and writes the result at
 * `outOffset`. Returns the sum of absolute signed bytes (the heuristic used
 * by the adaptive level to pick the best filter per row).
 */
function filterRow(
  out: Uint8Array,
  outOffset: number,
  raw: Uint8Array,
  rawOffset: number,
  prevOffset: number,
  rowBytes: number,
  bpp: number,
  type: number
): number {
  let sum = 0;
  for (let i = 0; i < rowBytes; i++) {
    const x = raw[rawOffset + i];
    const a = i >= bpp ? raw[rawOffset + i - bpp] : 0;
    const b = prevOffset >= 0 ? raw[prevOffset + i] : 0;
    const c = prevOffset >= 0 && i >= bpp ? raw[prevOffset + i - bpp] : 0;
    let v: number;
    switch (type) {
      case 0:
        v = x;
        break;
      case 1:
        v = x - a;
        break;
      case 2:
        v = x - b;
        break;
      case 3:
        v = x - ((a + b) >> 1);
        break;
      default:
        v = x - paeth(a, b, c);
        break;
    }
    v &= 0xff;
    out[outOffset + i] = v;
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

/** RFC 1950 zlib stream with stored (uncompressed) deflate blocks — level 0. */
function zlibStored(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(2 + blocks * 5 + data.length + 4);
  out[0] = 0x78; // CM=8 (deflate), CINFO=7 (32K window)
  out[1] = 0x01; // FCHECK so that (CMF<<8|FLG) % 31 === 0, no dictionary
  let pos = 2;
  let src = 0;
  for (let block = 0; block < blocks; block++) {
    const len = Math.min(65535, data.length - src);
    out[pos++] = block === blocks - 1 ? 1 : 0; // BFINAL + BTYPE=00, byte-aligned
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(data.subarray(src, src + len), pos);
    pos += len;
    src += len;
  }
  const adler = adler32(data);
  out[pos++] = (adler >>> 24) & 0xff;
  out[pos++] = (adler >>> 16) & 0xff;
  out[pos++] = (adler >>> 8) & 0xff;
  out[pos++] = adler & 0xff;
  return out.subarray(0, pos);
}

/** RFC 1950 zlib stream via the built-in CompressionStream (levels 1–9). */
async function deflateZlib(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  } catch {
    return null;
  }
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * Encodes RGBA pixel data as a PNG at the given effort level (0–9).
 *
 * @param level 0 = stored (no compression), 1–8 = fixed row filter, 9 = adaptive.
 * @returns The PNG blob, or `null` when it cannot be produced in this environment.
 */
export async function encodePng(imageData: ImageData, level: number): Promise<Blob | null> {
  const { width, height, data } = imageData;
  if (!width || !height) {
    return null;
  }
  const clamped = Number.isFinite(level) ? Math.min(9, Math.max(0, Math.floor(level))) : 9;
  if (clamped > 0 && typeof CompressionStream === 'undefined') {
    return null;
  }

  const bpp = 4;
  const rowBytes = width * bpp;
  const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const filtered = new Uint8Array((rowBytes + 1) * height);
  const type = FILTER_BY_LEVEL[clamped];
  const candidate = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y++) {
    const outOffset = y * (rowBytes + 1);
    const rawOffset = y * rowBytes;
    const prevOffset = y > 0 ? rawOffset - rowBytes : -1;
    if (type >= 0) {
      filtered[outOffset] = type;
      filterRow(filtered, outOffset + 1, raw, rawOffset, prevOffset, rowBytes, bpp, type);
    } else {
      // Adaptive: try every filter on this row and keep the most compressible.
      let bestType = 0;
      let bestSum = Infinity;
      for (let t = 0; t < 5; t++) {
        const sum = filterRow(candidate, 0, raw, rawOffset, prevOffset, rowBytes, bpp, t);
        if (sum < bestSum) {
          bestSum = sum;
          bestType = t;
        }
      }
      filterRow(filtered, outOffset + 1, raw, rawOffset, prevOffset, rowBytes, bpp, bestType);
      filtered[outOffset] = bestType;
    }
  }

  const idat = clamped === 0 ? zlibStored(filtered) : await deflateZlib(filtered);
  if (!idat) {
    return null;
  }

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: truecolour with alpha
  // ihdr[10..12] stay 0: deflate, adaptive scanlines, no interlace

  return new Blob([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', EMPTY)], {
    type: 'image/png'
  });
}
