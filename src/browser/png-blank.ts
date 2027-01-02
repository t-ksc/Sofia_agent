import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface DecodedPng {
  width: number;
  height: number;
  channels: number;
  pixels: Buffer;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Minimal PNG decoder for 8-bit, non-interlaced grayscale/RGB/palette/alpha images. */
export function decodePng(bytes: Buffer): DecodedPng | undefined {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === "PLTE") palette = Buffer.from(data);
    else if (type === "IDAT") idat.push(Buffer.from(data));
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0) return undefined;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) return undefined;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return undefined;
  }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return undefined;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const rowStart = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[rowStart + x] ?? 0;
      const left = x >= channels ? pixels[y * stride + x - channels]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels]! : 0;
      let restored: number;
      switch (filter) {
        case 0: restored = value; break;
        case 1: restored = value + left; break;
        case 2: restored = value + up; break;
        case 3: restored = value + Math.floor((left + up) / 2); break;
        case 4: restored = value + paeth(left, up, upLeft); break;
        default: return undefined;
      }
      pixels[y * stride + x] = restored & 0xff;
    }
  }
  if (colorType === 3) {
    if (!palette) return undefined;
    const rgb = Buffer.alloc(width * height * 3);
    for (let index = 0; index < width * height; index += 1) {
      const entry = pixels[index]! * 3;
      rgb[index * 3] = palette[entry] ?? 0;
      rgb[index * 3 + 1] = palette[entry + 1] ?? 0;
      rgb[index * 3 + 2] = palette[entry + 2] ?? 0;
    }
    return { width, height, channels: 3, pixels: rgb };
  }
  return { width, height, channels, pixels };
}

/**
 * True when a PNG is (almost) a single flat colour, e.g. an all-white capture of
 * about:blank or a page that had not rendered. Undecodable images are not blank.
 */
export function isBlankPng(bytes: Buffer): boolean {
  const decoded = decodePng(bytes);
  if (!decoded) return false;
  const { width, height, channels, pixels } = decoded;
  const total = width * height;
  if (total === 0) return true;
  const colorChannels = channels === 2 || channels === 4 ? channels - 1 : channels;
  const means = new Array<number>(colorChannels).fill(0);
  let opaque = 0;
  for (let index = 0; index < total; index += 1) {
    const base = index * channels;
    const alpha = channels === 2 || channels === 4 ? pixels[base + channels - 1]! : 255;
    if (alpha < 8) continue;
    opaque += 1;
    for (let c = 0; c < colorChannels; c += 1) means[c]! += pixels[base + c]!;
  }
  if (opaque / total < 0.01) return true; // fully transparent
  for (let c = 0; c < colorChannels; c += 1) means[c]! /= opaque;
  let different = 0;
  for (let index = 0; index < total; index += 1) {
    const base = index * channels;
    const alpha = channels === 2 || channels === 4 ? pixels[base + channels - 1]! : 255;
    if (alpha < 8) continue;
    for (let c = 0; c < colorChannels; c += 1) {
      if (Math.abs(pixels[base + c]! - means[c]!) > 12) {
        different += 1;
        break;
      }
    }
  }
  // Text or UI covers well above 0.05% of pixels; tolerate tiny rendering noise.
  return different / opaque < 0.0005;
}
