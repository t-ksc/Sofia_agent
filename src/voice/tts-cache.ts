const REPROBE_MS = 30 * 60_000;

let hfTtsFailedAt = 0;

export function markHuggingFaceTtsUnavailable(now = Date.now()): void {
  hfTtsFailedAt = now;
}

export function huggingFaceTtsRecentlyFailed(now = Date.now()): boolean {
  return hfTtsFailedAt > 0 && now - hfTtsFailedAt < REPROBE_MS;
}

export function clearHuggingFaceTtsFailure(): void {
  hfTtsFailedAt = 0;
}

export function huggingFaceTtsReprobeMs(): number {
  return REPROBE_MS;
}
