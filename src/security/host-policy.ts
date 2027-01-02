/**
 * Shared host-allowlist parsing and matching for generic network tools and the
 * isolated browser. Browser navigation is unrestricted for public HTTP(S) hosts
 * unless SOFIA_BROWSER_ALLOWED_HOSTS is set to a real hostname list.
 */

const UNRESTRICTED_TOKENS = new Set(["*", "any"]);

export function normalizeHostToken(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

export function parseHostList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(",").map(normalizeHostToken).filter(Boolean);
}

export function isUnrestrictedHostToken(value: string): boolean {
  return UNRESTRICTED_TOKENS.has(normalizeHostToken(value));
}

/** Empty lists and '*'/ 'any' tokens mean the operator did not restrict hosts. */
export function isUnrestrictedHostList(hosts: readonly string[]): boolean {
  if (hosts.length === 0) return true;
  return hosts.some((host) => isUnrestrictedHostToken(host));
}

export function hostMatchesAllowlist(host: string, allowedHosts: readonly string[]): boolean {
  const normalizedHost = normalizeHostToken(host);
  if (!normalizedHost) return false;
  return allowedHosts.some((allowed) => {
    const normalizedAllowed = normalizeHostToken(allowed);
    if (!normalizedAllowed || isUnrestrictedHostToken(normalizedAllowed)) return false;
    if (normalizedHost === normalizedAllowed) return true;
    if (isIpLiteral(normalizedAllowed) || isIpLiteral(normalizedHost)) return false;
    return normalizedHost.endsWith("." + normalizedAllowed);
  });
}

function isIpLiteral(host: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(":");
}

export function isBrowserToolName(toolName: string): boolean {
  return toolName === "browser.navigate" || toolName.startsWith("browser.");
}

export function readUrlAlias(input: Record<string, unknown>): string | undefined {
  for (const key of ["url", "href", "link"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function describeHostPolicy(hosts: readonly string[], unrestricted: boolean): {
  mode: "any-public-host" | "allowlist";
  hosts: string[];
} {
  if (unrestricted || isUnrestrictedHostList(hosts)) {
    return { mode: "any-public-host", hosts: [] };
  }
  return { mode: "allowlist", hosts: [...hosts] };
}

export function loadNetworkAllowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return parseHostList(env.SOFIA_ALLOWED_HOSTS);
}

export function loadBrowserAllowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const parsed = parseHostList(env.SOFIA_BROWSER_ALLOWED_HOSTS);
  return isUnrestrictedHostList(parsed) ? [] : parsed;
}

export function networkHostIsAllowed(host: string, allowedHosts: readonly string[]): boolean {
  if (isUnrestrictedHostList(allowedHosts) && allowedHosts.some((item) => isUnrestrictedHostToken(item))) {
    return true;
  }
  // Generic network tools stay fail-closed when no host list is configured.
  if (allowedHosts.length === 0) return false;
  return hostMatchesAllowlist(host, allowedHosts);
}

export function browserHostIsAllowed(host: string, browserAllowedHosts: readonly string[] = []): boolean {
  if (isUnrestrictedHostList(browserAllowedHosts)) return true;
  return hostMatchesAllowlist(host, browserAllowedHosts);
}
