import { inflateSync } from 'node:zlib';

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

export function crc32(buf, start = 0, end = buf.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(buf) {
  let a = 1;
  let b = 0;
  const len = buf.length;
  for (let i = 0; i < len; ) {
    const end = Math.min(len, i + 5552);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function decodeRgbaPng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts = [];
  let pos = 8;

  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      colorType = bytes[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  let totalIdat = 0;
  for (const p of idatParts) totalIdat += p.length;
  const idat = new Uint8Array(totalIdat);
  let off = 0;
  for (const p of idatParts) {
    idat.set(p, off);
    off += p.length;
  }

  const raw = inflateSync(idat);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    if (f === 0) {
      pixels.set(raw.subarray(srcOff, srcOff + stride), dstOff);
    } else {
      const prevOff = dstOff - stride;
      for (let x = 0; x < stride; x++) {
        const v = raw[srcOff + x];
        const a = x >= bpp ? pixels[dstOff + x - bpp] : 0;
        const b = y > 0 ? pixels[prevOff + x] : 0;
        const c = x >= bpp && y > 0 ? pixels[prevOff + x - bpp] : 0;
        let recon = v;
        if (f === 1) recon = (v + a) & 0xff;
        else if (f === 2) recon = (v + b) & 0xff;
        else if (f === 3) recon = (v + ((a + b) >> 1)) & 0xff;
        else if (f === 4) recon = (v + paeth(a, b, c)) & 0xff;
        pixels[dstOff + x] = recon;
      }
    }
  }

  return { width, height, rgba: pixels };
}

export function encodePng({ width, height, colorType, plte, trns, idat }) {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colorType;

  const chunks = [['IHDR', ihdr]];
  if (plte) chunks.push(['PLTE', plte]);
  if (trns) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);

  let total = 8;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);

  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
