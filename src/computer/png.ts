import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function encodePng(image: RgbaImage): Buffer {
  const raw = Buffer.alloc((image.width * 4 + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    const dest = y * (image.width * 4 + 1);
    raw[dest] = 0;
    raw.set(image.data.subarray(y * image.width * 4, (y + 1) * image.width * 4), dest + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error("Not a PNG image.");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      if ((data[12] ?? 0) !== 0) throw new Error("Interlaced PNG is not supported.");
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (width < 1 || height < 1 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error("Unsupported PNG format.");
  }
  const inflated = inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let src = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[src] ?? 0;
    src += 1;
    const row = Buffer.from(inflated.subarray(src, src + stride));
    src += stride;
    unfilter(filter, row, prev, bpp);
    for (let x = 0; x < width; x += 1) {
      const di = (y * width + x) * 4;
      const si = x * bpp;
      rgba[di] = row[si] ?? 0;
      rgba[di + 1] = row[si + 1] ?? 0;
      rgba[di + 2] = row[si + 2] ?? 0;
      rgba[di + 3] = bpp === 4 ? (row[si + 3] ?? 255) : 255;
    }
    prev = row;
  }
  return { width, height, data: rgba };
}

function unfilter(filter: number, row: Buffer, prev: Buffer, bpp: number): void {
  for (let i = 0; i < row.length; i += 1) {
    const left = i >= bpp ? (row[i - bpp] ?? 0) : 0;
    const up = prev[i] ?? 0;
    const upLeft = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
    const value = row[i] ?? 0;
    if (filter === 1) row[i] = (value + left) & 255;
    else if (filter === 2) row[i] = (value + up) & 255;
    else if (filter === 3) row[i] = (value + Math.floor((left + up) / 2)) & 255;
    else if (filter === 4) row[i] = (value + paeth(left, up, upLeft)) & 255;
    else if (filter !== 0) throw new Error("Unsupported PNG filter.");
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function createSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  return encodePng({ width, height, data });
}

function setPixel(image: RgbaImage, x: number, y: number, color: [number, number, number, number]): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const i = (y * image.width + x) * 4;
  image.data[i] = color[0];
  image.data[i + 1] = color[1];
  image.data[i + 2] = color[2];
  image.data[i + 3] = color[3];
}

export function drawCircle(image: RgbaImage, cx: number, cy: number, radius: number, color: [number, number, number, number] = [220, 38, 38, 255]): void {
  const r = Math.max(6, Math.round(radius));
  for (let angle = 0; angle < 360; angle += 1) {
    const rad = (angle * Math.PI) / 180;
    for (let t = 0; t < 3; t += 1) {
      setPixel(image, Math.round(cx + Math.cos(rad) * (r - t)), Math.round(cy + Math.sin(rad) * (r - t)), color);
    }
  }
}

export function drawArrow(image: RgbaImage, x: number, y: number, color: [number, number, number, number] = [220, 38, 38, 255]): void {
  const length = 28;
  for (let i = 0; i < length; i += 1) {
    setPixel(image, x - length + i, y - length + i, color);
    setPixel(image, x - length + i, y - length + i + 1, color);
  }
  for (let i = 0; i < 10; i += 1) {
    setPixel(image, x - i, y, color);
    setPixel(image, x, y - i, color);
  }
}

export function annotatePng(
  png: Uint8Array,
  marks: Array<{ x: number; y: number; kind?: "circle" | "arrow"; radius?: number }>,
): Buffer {
  const image = decodePng(png);
  for (const mark of marks) {
    if (mark.kind === "arrow") drawArrow(image, Math.round(mark.x), Math.round(mark.y));
    else drawCircle(image, Math.round(mark.x), Math.round(mark.y), mark.radius ?? 22);
  }
  return encodePng(image);
}

export function downscaleRgba(image: RgbaImage, maxWidth: number): RgbaImage {
  if (image.width <= maxWidth) return image;
  const scale = maxWidth / image.width;
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcY = Math.min(image.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const srcX = Math.min(image.width - 1, Math.floor(x / scale));
      const si = (srcY * image.width + srcX) * 4;
      const di = (y * width + x) * 4;
      data[di] = image.data[si] ?? 0;
      data[di + 1] = image.data[si + 1] ?? 0;
      data[di + 2] = image.data[si + 2] ?? 0;
      data[di + 3] = image.data[si + 3] ?? 255;
    }
  }
  return { width, height, data };
}
