export interface RegisteredBrowserSession {
  id: string;
  launchedAt: number;
  close: () => Promise<void>;
  isClosed?: () => boolean;
}

const sessions = new Map<string, RegisteredBrowserSession>();
let lastRecycleAt: string | undefined;
let recycleCount = 0;
let crashCount = 0;

export function registerBrowserSession(session: RegisteredBrowserSession): void {
  sessions.set(session.id, session);
}

export function unregisterBrowserSession(id: string): void {
  sessions.delete(id);
}

export function listBrowserSessions(): RegisteredBrowserSession[] {
  return [...sessions.values()];
}

export function noteBrowserCrash(): void {
  crashCount += 1;
}

export function browserRegistryStatus(): {
  sessions: number;
  oldestAgeMs: number;
  lastRecycleAt?: string;
  recycleCount: number;
  crashCount: number;
} {
  const now = Date.now();
  let oldestAgeMs = 0;
  for (const session of sessions.values()) {
    oldestAgeMs = Math.max(oldestAgeMs, now - session.launchedAt);
  }
  return {
    sessions: sessions.size,
    oldestAgeMs,
    recycleCount,
    crashCount,
    ...(lastRecycleAt ? { lastRecycleAt } : {}),
  };
}

export async function recycleBrowserSessions(options: {
  maxAgeMs: number;
  maxRssBytes: number;
  rssBytes?: number;
  now?: number;
}): Promise<number> {
  const now = options.now ?? Date.now();
  const rss = options.rssBytes ?? process.memoryUsage().rss;
  const live = listBrowserSessions().filter((session) => session.isClosed?.() !== true);
  const stale = live.filter((session) => now - session.launchedAt >= options.maxAgeMs);
  const pressure = rss >= options.maxRssBytes
    ? [...live].sort((a, b) => a.launchedAt - b.launchedAt).slice(0, Math.max(1, Math.ceil(live.length / 2)))
    : [];
  const targets = new Map<string, RegisteredBrowserSession>();
  for (const session of [...stale, ...pressure]) targets.set(session.id, session);
  let closed = 0;
  for (const session of targets.values()) {
    try {
      await session.close();
      closed += 1;
    } catch {
      noteBrowserCrash();
    } finally {
      unregisterBrowserSession(session.id);
    }
  }
  if (closed > 0) {
    recycleCount += closed;
    lastRecycleAt = new Date(now).toISOString();
  }
  return closed;
}
