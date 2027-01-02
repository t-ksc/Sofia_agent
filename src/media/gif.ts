import { encodePngRgba, type RgbaImage } from "./png.js";

function readSubBlocks(bytes: Buffer, offset: number): { data: Buffer; next: number } {
  const parts: Buffer[] = [];
  let cursor = offset;
  while (cursor < bytes.length) {
    const size = bytes[cursor] ?? 0;
    cursor += 1;
    if (size === 0) break;
    parts.push(bytes.subarray(cursor, cursor + size));
    cursor += size;
  }
  return { data: Buffer.concat(parts), next: cursor };
}

function lzwDecode(minCodeSize: number, input: Buffer, expected: number): Buffer | undefined {
  if (minCodeSize < 2 || minCodeSize > 8) return undefined;
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = end + 1;
  const dictionary: number[][] = [];
  const reset = () => {
    dictionary.length = 0;
    for (let i = 0; i < clear; i += 1) dictionary[i] = [i];
    dictionary[clear] = [];
    dictionary[end] = [];
    codeSize = minCodeSize + 1;
    nextCode = end + 1;
  };
  reset();
  const output: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;
  let index = 0;
  let previous: number[] | undefined;
  const readCode = (): number | undefined => {
    while (bitCount < codeSize) {
      if (index >= input.length) return undefined;
      bitBuffer |= input[index]! << bitCount;
      bitCount += 8;
      index += 1;
    }
    const code = bitBuffer & ((1 << codeSize) - 1);
    bitBuffer >>= codeSize;
    bitCount -= codeSize;
    return code;
  };
  while (output.length < expected) {
    const code = readCode();
    if (code === undefined) break;
    if (code === clear) {
      reset();
      previous = undefined;
      continue;
    }
    if (code === end) break;
    let entry = dictionary[code];
    if (!entry) {
      if (!previous || code !== nextCode) return undefined;
      entry = [...previous, previous[0]!];
    }
    output.push(...entry);
    if (previous) {
      dictionary[nextCode] = [...previous, entry[0]!];
      nextCode += 1;
      if (nextCode === (1 << codeSize) && codeSize < 12) codeSize += 1;
    }
    previous = entry;
  }
  if (output.length < expected) return undefined;
  return Buffer.from(output.slice(0, expected));
}

function deinterlace(indices: Buffer, width: number, height: number): Buffer {
  const output = Buffer.alloc(indices.length);
  const starts = [0, 4, 2, 1];
  const steps = [8, 8, 4, 2];
  let src = 0;
  for (let pass = 0; pass < 4; pass += 1) {
    for (let y = starts[pass]!; y < height; y += steps[pass]!) {
      indices.copy(output, y * width, src, src + width);
      src += width;
    }
  }
  return output;
}

/** Decode the first GIF frame to RGBA. Later animation frames are ignored. */
export function decodeGifFirstFrame(bytes: Buffer): RgbaImage | undefined {
  if (bytes.length < 13) return undefined;
  const header = bytes.subarray(0, 6).toString("latin1");
  if (header !== "GIF87a" && header !== "GIF89a") return undefined;
  const packed = bytes[10] ?? 0;
  const gctFlag = (packed & 0x80) !== 0;
  const gctSize = 1 << ((packed & 0x07) + 1);
  let offset = 13;
  let globalPalette: Buffer | undefined;
  if (gctFlag) {
    globalPalette = bytes.subarray(offset, offset + gctSize * 3);
    offset += gctSize * 3;
  }
  let transparentIndex: number | undefined;
  while (offset < bytes.length) {
    const marker = bytes[offset];
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = bytes[offset + 1];
      offset += 2;
      if (label === 0xf9 && (bytes[offset] ?? 0) >= 4) {
        const blockPacked = bytes[offset + 1] ?? 0;
        if (blockPacked & 0x01) transparentIndex = bytes[offset + 4];
      }
      const skipped = readSubBlocks(bytes, offset);
      offset = skipped.next;
      continue;
    }
    if (marker !== 0x2c) return undefined;
    const left = bytes.readUInt16LE(offset + 1);
    const top = bytes.readUInt16LE(offset + 3);
    const width = bytes.readUInt16LE(offset + 5);
    const height = bytes.readUInt16LE(offset + 7);
    const imagePacked = bytes[offset + 9] ?? 0;
    offset += 10;
    if (!width || !height || width > 4_096 || height > 4_096) return undefined;
    let palette = globalPalette;
    if (imagePacked & 0x80) {
      const lctSize = 1 << ((imagePacked & 0x07) + 1);
      palette = bytes.subarray(offset, offset + lctSize * 3);
      offset += lctSize * 3;
    }
    if (!palette || palette.length < 3) return undefined;
    const minCodeSize = bytes[offset] ?? 0;
    offset += 1;
    const blocks = readSubBlocks(bytes, offset);
    const decoded = lzwDecode(minCodeSize, blocks.data, width * height);
    if (!decoded) return undefined;
    const indices = (imagePacked & 0x40) ? deinterlace(decoded, width, height) : decoded;
    const canvasWidth = Math.max(bytes.readUInt16LE(6), left + width);
    const canvasHeight = Math.max(bytes.readUInt16LE(8), top + height);
    const data = Buffer.alloc(canvasWidth * canvasHeight * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const indexValue = indices[y * width + x] ?? 0;
        const dest = ((top + y) * canvasWidth + (left + x)) * 4;
        if (transparentIndex !== undefined && indexValue === transparentIndex) continue;
        const paletteOffset = indexValue * 3;
        data[dest] = palette[paletteOffset] ?? 0;
        data[dest + 1] = palette[paletteOffset + 1] ?? 0;
        data[dest + 2] = palette[paletteOffset + 2] ?? 0;
        data[dest + 3] = 255;
      }
    }
    return { width: canvasWidth, height: canvasHeight, data };
  }
  return undefined;
}

export function gifFirstFramePng(bytes: Buffer): Buffer | undefined {
  const frame = decodeGifFirstFrame(bytes);
  return frame ? encodePngRgba(frame) : undefined;
}
