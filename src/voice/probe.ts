import type { SpeechProviderConfig } from "./config.js";

export interface SpeechProbeResult {
  available: boolean;
  status: number;
  provider?: string;
}

function speechUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

function sttEndpointLooksPresent(status: number): boolean {
  return status === 200 || status === 204 || status === 400 || status === 405 || status === 415 || status === 422;
}

function ttsLooksAvailable(status: number, body: string): boolean {
  if (status >= 200 && status < 300) return true;
  if (/not supported|payment|credit|unauthorized|forbidden/i.test(body)) return false;
  return false;
}

async function probe(
  url: string,
  apiKey: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  kind: "stt" | "tts",
): Promise<SpeechProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      headers: {
        authorization: "Bearer " + apiKey,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    const body = kind === "tts" ? await response.text().catch(() => "") : "";
    const available = kind === "tts" ? ttsLooksAvailable(response.status, body) : sttEndpointLooksPresent(response.status);
    return { available, status: response.status };
  } catch {
    return { available: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/** Cheap STT probe: POST the transcriptions route without uploading audio. */
export async function probeSpeechToText(
  config: SpeechProviderConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<SpeechProbeResult> {
  const body = new FormData();
  body.set("model", config.model);
  return probe(speechUrl(config.baseUrl, "/audio/transcriptions"), config.apiKey, { method: "POST", body }, fetchImpl, timeoutMs, "stt");
}

/** Cheap TTS probe: POST the speech route with an empty input so no audio is billed. */
export async function probeTextToSpeech(
  config: SpeechProviderConfig & { voice: string },
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<SpeechProbeResult> {
  return probe(
    speechUrl(config.baseUrl, "/audio/speech"),
    config.apiKey,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: config.model, voice: config.voice, input: "" }),
    },
    fetchImpl,
    timeoutMs,
    "tts",
  );
}

export function logSpeechProbe(kind: "stt" | "tts", result: SpeechProbeResult, log: (message: string) => void = console.log): void {
  log(
    "voice." + kind + ".available " + String(result.available) + " " + String(result.status)
    + (result.provider ? " provider=" + result.provider : ""),
  );
}
