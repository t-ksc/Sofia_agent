import type { ComputerSpeed } from "./types.js";

export interface ComputerUseConfig {
  enabled: boolean;
  desktopEnabled: boolean;
  heavyApps: boolean;
  speed: ComputerSpeed;
  fps: number;
  frameMaxWidth: number;
  jpegQuality: number;
  batchSize: number;
  verifyEachAction: boolean;
  maxSteps: number;
  liveViewTtlMs: number;
  publicBaseUrl: string;
  display: string;
  screen: { width: number; height: number };
}

function truthy(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

function intEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) return fallback;
  return value;
}

export function parseComputerSpeed(value: string | undefined): ComputerSpeed {
  return value?.trim().toLowerCase() === "fastest" ? "fastest" : "normal";
}

export function loadComputerUseConfig(env: NodeJS.ProcessEnv = process.env): ComputerUseConfig {
  const speed = parseComputerSpeed(env.SOFIA_CU_SPEED);
  const fastest = speed === "fastest";
  const publicBaseUrl = (env.SOFIA_PUBLIC_URL?.trim()
    || (env.RAILWAY_PUBLIC_DOMAIN?.trim() ? "https://" + env.RAILWAY_PUBLIC_DOMAIN.trim() : "")
    || ("http://127.0.0.1:" + (env.PORT?.trim() || "3000"))).replace(/\/$/, "");
  return {
    enabled: truthy(env.SOFIA_LIVE_CU, true),
    desktopEnabled: truthy(env.SOFIA_CU_DESKTOP, false),
    heavyApps: truthy(env.SOFIA_CU_HEAVY_APPS, false),
    speed,
    fps: intEnv("SOFIA_CU_FPS", fastest ? 4 : 2, 1, 12),
    frameMaxWidth: intEnv("SOFIA_CU_FRAME_WIDTH", fastest ? 640 : 960, 320, 1920),
    jpegQuality: intEnv("SOFIA_CU_JPEG_QUALITY", fastest ? 40 : 60, 20, 90),
    batchSize: intEnv("SOFIA_CU_BATCH_SIZE", fastest ? 8 : 3, 1, 16),
    verifyEachAction: fastest ? truthy(env.SOFIA_CU_VERIFY_EACH, false) : truthy(env.SOFIA_CU_VERIFY_EACH, true),
    maxSteps: intEnv("SOFIA_CU_MAX_STEPS", 40, 1, 200),
    liveViewTtlMs: intEnv("SOFIA_LIVE_VIEW_TTL_MS", 15 * 60_000, 5_000, 60 * 60_000),
    publicBaseUrl,
    display: env.SOFIA_CU_DISPLAY?.trim() || ":99",
    screen: {
      width: intEnv("SOFIA_CU_SCREEN_WIDTH", 1366, 800, 3840),
      height: intEnv("SOFIA_CU_SCREEN_HEIGHT", 768, 600, 2160),
    },
  };
}
