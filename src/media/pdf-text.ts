import { inflateSync } from "node:zlib";
import { MAX_EXTRACTED_TEXT_CHARS } from "./types.js";

function decodePdfString(value: string): string {
  return value
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractOperators(source: string): string {
  const parts: string[] = [];
  const literal = /\((?:\\.|[^\\)])*\)\s*Tj/g;
  let match: RegExpExecArray | null;
  while ((match = literal.exec(source))) {
    const raw = match[0]!.slice(1, match[0]!.lastIndexOf(")"));
    parts.push(decodePdfString(raw));
  }
  const arrays = /\[(.*?)\]\s*TJ/gs;
  while ((match = arrays.exec(source))) {
    const inner = match[1] ?? "";
    const pieces = inner.match(/\((?:\\.|[^\\)])*\)/g) ?? [];
    parts.push(pieces.map((piece) => decodePdfString(piece.slice(1, -1))).join(""));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Cheap PDF text extraction for uncompressed or FlateDecode content streams. */
export function extractPdfText(bytes: Buffer): string {
  const source = bytes.toString("latin1");
  const chunks: string[] = [extractOperators(source)];
  const streamPattern = /stream\r?\n([\s\S]*?)endstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(source))) {
    const raw = Buffer.from(match[1] ?? "", "latin1");
    const candidates = [raw];
    try { candidates.push(inflateSync(raw)); } catch { /* uncompressed or unsupported filter */ }
    try { candidates.push(inflateSync(raw.subarray(0, Math.max(0, raw.length - 1)))); } catch { /* ignore trailing EOL */ }
    for (const candidate of candidates) {
      const text = extractOperators(candidate.toString("latin1"));
      if (text) chunks.push(text);
    }
  }
  return chunks.filter(Boolean).join("\n").slice(0, MAX_EXTRACTED_TEXT_CHARS);
}
