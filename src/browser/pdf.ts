/** Extract readable text from a simple PDF buffer without extra dependencies. */
export function extractPdfText(buffer: Buffer): string {
  const raw = buffer.toString("latin1");
  if (!raw.startsWith("%PDF")) throw new Error("File is not a PDF.");
  const chunks: string[] = [];
  const literal = /\((?:\\.|[^\\)])*\)\s*Tj/g;
  let match: RegExpExecArray | null;
  while ((match = literal.exec(raw))) {
    chunks.push(decodePdfLiteral(match[0].replace(/\s*Tj$/, "")));
  }
  const arrays = /\[(.*?)\]\s*TJ/gs;
  while ((match = arrays.exec(raw))) {
    const inner = match[1] ?? "";
    const parts = inner.match(/\((?:\\.|[^\\)])*\)/g) ?? [];
    chunks.push(parts.map(decodePdfLiteral).join(""));
  }
  const text = chunks.join(" ").replace(/\s+/g, " ").trim();
  if (text) return text.slice(0, 20_000);
  const fallback = raw.replace(/[^\x09\x0a\x0d\x20-\x7e\u0E00-\u0E7F]+/g, " ").replace(/\s+/g, " ").trim();
  return fallback.slice(0, 4_000);
}

function decodePdfLiteral(token: string): string {
  const inner = token.startsWith("(") && token.endsWith(")") ? token.slice(1, -1) : token;
  return inner
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}
