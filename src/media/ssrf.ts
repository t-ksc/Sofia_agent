import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

function isPrivateIpv4(host: string): boolean {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  const c = octets[2] ?? -1;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (
      (b === 0) || (b === 2 && c === 0) ||
      (b === 31 && c === 196) ||
      (b === 52 && c === 193) ||
      (b === 88 && c === 99) ||
      (b === 168) ||
      (b === 175 && c === 48)
    )) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function isPrivateIpv6(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") ||
      value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") ||
      value.startsWith("feb") || value.startsWith("ff") || value.startsWith("2001:db8:") ||
      value.startsWith("64:ff9b:") ||
      value.startsWith("2002:") || value.startsWith("3fff:")) return true;
  if (value.startsWith("2001:")) {
    const second = value.slice(5).split(":")[0] ?? "";
    if (second === "" || (/^[0-9a-f]{1,4}$/i.test(second) && Number.parseInt(second, 16) <= 0x01ff)) return true;
  }
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    if (mapped.includes(".")) return isPrivateIpv4(mapped);
    return true;
  }
  return !/^[23][0-9a-f]{0,3}:/i.test(value);
}

export function isDiscordCdnHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "cdn.discordapp.com" || host === "media.discordapp.net";
}

export function isTelegramFileHost(hostname: string): boolean {
  return hostname.toLowerCase().replace(/\.$/, "") === "api.telegram.org";
}

export function assertSafeDownloadUrl(input: string, allowedHosts?: readonly string[]): URL {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error("Attachment URL is invalid."); }
  if (url.protocol !== "https:") throw new Error("Attachment downloads require HTTPS.");
  if (url.username || url.password) throw new Error("Attachment URLs must not include credentials.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".lan") || host === "metadata.google.internal") {
    throw new Error("Attachment downloads to local or internal hosts are blocked.");
  }
  const ipVersion = isIP(host.replace(/^\[|\]$/g, ""));
  if ((ipVersion === 4 && isPrivateIpv4(host)) || (ipVersion === 6 && isPrivateIpv6(host))) {
    throw new Error("Attachment downloads to private IP addresses are blocked.");
  }
  if (allowedHosts?.length && !allowedHosts.includes(host)) {
    throw new Error("Attachment host is not allowed.");
  }
  return url;
}

export async function assertPublicDownloadHost(hostname: string): Promise<void> {
  const normalized = hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(normalized);
  if (literalFamily === 4 && isPrivateIpv4(normalized)) throw new Error("Attachment host resolved to a private address.");
  if (literalFamily === 6 && isPrivateIpv6(normalized)) throw new Error("Attachment host resolved to a private address.");
  if (literalFamily !== 0) return;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(normalized, { all: true, verbatim: true });
  } catch {
    throw new Error("Attachment host could not be resolved safely.");
  }
  if (addresses.length === 0) throw new Error("Attachment host has no public address.");
  for (const item of addresses) {
    const address = item.address.toLowerCase();
    const family = isIP(address);
    if ((family === 4 && isPrivateIpv4(address)) || (family === 6 && isPrivateIpv6(address)) || family === 0) {
      throw new Error("Attachment host resolved to a private address.");
    }
  }
}
