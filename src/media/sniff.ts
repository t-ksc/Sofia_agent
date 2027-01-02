export type SniffedKind =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "application/pdf"
  | "text/plain"
  | "unknown";

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const sample = bytes.subarray(0, Math.min(bytes.length, 512));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return suspicious / sample.length < 0.05;
}

/** Identify payload type from magic bytes; declared Content-Type is advisory only. */
export function sniffMediaKind(bytes: Uint8Array, declaredType?: string, filename?: string): SniffedKind {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!);
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return "application/pdf";

  const declared = declaredType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const name = filename?.toLowerCase() ?? "";
  if (declared.startsWith("text/") || declared === "application/json" ||
      /\.(txt|md|csv|json|log|tsv)$/.test(name) || looksLikeText(bytes)) {
    return "text/plain";
  }
  return "unknown";
}

export function isVisionImageKind(kind: SniffedKind): kind is "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  return kind === "image/png" || kind === "image/jpeg" || kind === "image/webp" || kind === "image/gif";
}
