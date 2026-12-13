import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

export type RustCoreCommand = "validate" | "authorize" | "analyze" | "memory-search";

export interface RustCoreBridgeOptions {
  /** Absolute path to a prebuilt sofia-core executable. */
  binaryPath?: string;
  /** Working directory for the subprocess. */
  cwd?: string;
  /** Hard wall-clock limit for one request. Defaults to 5 seconds. */
  timeoutMs?: number;
  /** Maximum serialized JSON request bytes written to stdin. */
  maxInputBytes?: number;
  /** Maximum stdout and stderr bytes accepted from the child. */
  maxOutputBytes?: number;
  /** Optional environment overrides. PATH is inherited when omitted. */
  env?: NodeJS.ProcessEnv;
}

export interface RustCoreResponse<T> {
  command: RustCoreCommand;
  result: T;
  exitCode: number;
}

export class RustCoreBridgeError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_OPTIONS"
      | "SPAWN_FAILED"
      | "TIMEOUT"
      | "ABORTED"
      | "OUTPUT_LIMIT"
      | "INPUT_LIMIT"
      | "INVALID_JSON"
      | "PROCESS_FAILED",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RustCoreBridgeError";
  }
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_INPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function resolveBinaryPath(explicit?: string): string {
  if (explicit?.trim()) return explicit;
  const configured = process.env.SOFIA_RUST_CORE_BINARY;
  if (configured?.trim()) return configured;
  const executable = process.platform === "win32" ? "sofia-core.exe" : "sofia-core";
  return join(process.cwd(), "rust", "sofia-core", "target", "release", executable);
}

function validateOptions(options: RustCoreBridgeOptions): Required<Pick<RustCoreBridgeOptions, "timeoutMs" | "maxInputBytes" | "maxOutputBytes">> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RustCoreBridgeError("timeoutMs must be between 1 and 60000", "INVALID_OPTIONS");
  }
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > MAX_OUTPUT_BYTES) {
    throw new RustCoreBridgeError("maxInputBytes must be between 1 and 4194304", "INVALID_OPTIONS");
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > MAX_OUTPUT_BYTES) {
    throw new RustCoreBridgeError("maxOutputBytes must be between 1 and 4194304", "INVALID_OPTIONS");
  }
  return { timeoutMs, maxInputBytes, maxOutputBytes };
}

function terminate(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  const forceKill = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 250);
  forceKill.unref();
}

export class RustCoreBridge {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly maxInputBytes: number;
  private readonly maxOutputBytes: number;

  constructor(private readonly options: RustCoreBridgeOptions = {}) {
    const limits = validateOptions(options);
    this.binaryPath = resolveBinaryPath(options.binaryPath);
    this.timeoutMs = limits.timeoutMs;
    this.maxInputBytes = limits.maxInputBytes;
    this.maxOutputBytes = limits.maxOutputBytes;
  }

  validate<T = unknown>(request: unknown, signal?: AbortSignal): Promise<RustCoreResponse<T>> {
    return this.invoke<T>("validate", request, signal);
  }

  authorize<T = unknown>(request: unknown, signal?: AbortSignal): Promise<RustCoreResponse<T>> {
    return this.invoke<T>("authorize", request, signal);
  }

  memorySearch<T = unknown>(
    request: { query: string; records: Array<{ id: string; text: string; tags?: string[] }>; limit: number },
    signal?: AbortSignal,
  ): Promise<RustCoreResponse<T>> {
    return this.invoke<T>("memory-search", request, signal);
  }

  analyze<T = unknown>(source: string, signal?: AbortSignal): Promise<RustCoreResponse<T>> {
    if (typeof source !== "string") {
      return Promise.reject(new RustCoreBridgeError("source must be a string", "INVALID_OPTIONS"));
    }
    return this.invoke<T>("analyze", { source }, signal);
  }

  private invoke<T>(command: RustCoreCommand, payload: unknown, signal?: AbortSignal): Promise<RustCoreResponse<T>> {
    if (signal?.aborted) {
      return Promise.reject(new RustCoreBridgeError("Rust Core request was aborted", "ABORTED"));
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(payload);
    } catch (error) {
      return Promise.reject(new RustCoreBridgeError("Request is not JSON serializable", "INVALID_OPTIONS", { cause: error }));
    }
    if (typeof serialized !== "string") {
      return Promise.reject(new RustCoreBridgeError("Request must serialize to a JSON value", "INVALID_OPTIONS"));
    }
    if (Buffer.byteLength(serialized, "utf8") > this.maxInputBytes) {
      return Promise.reject(new RustCoreBridgeError("Request exceeds configured input byte limit", "INPUT_LIMIT"));
    }

    return new Promise<RustCoreResponse<T>>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.binaryPath, [command], {
          cwd: this.options.cwd,
          env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        reject(new RustCoreBridgeError("Unable to start Rust Core", "SPAWN_FAILED", { cause: error }));
        return;
      }

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outputBytes = 0;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: RustCoreBridgeError) => {
        if (settled) return;
        settled = true;
        cleanup();
        terminate(child);
        reject(error);
      };
      const onAbort = () => fail(new RustCoreBridgeError("Rust Core request was aborted", "ABORTED"));
      const timer = setTimeout(() => {
        fail(new RustCoreBridgeError("Rust Core request timed out", "TIMEOUT"));
      }, this.timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });

      const collect = (target: Buffer[], chunk: Buffer) => {
        outputBytes += chunk.byteLength;
        if (outputBytes > this.maxOutputBytes) {
          fail(new RustCoreBridgeError("Rust Core output exceeded configured byte limit", "OUTPUT_LIMIT"));
          return;
        }
        target.push(chunk);
      };

      child.stdout.on("data", (chunk: Buffer | string) => collect(stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stderr.on("data", (chunk: Buffer | string) => collect(stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.on("error", (error) => {
        fail(new RustCoreBridgeError("Rust Core process could not be started", "SPAWN_FAILED", { cause: error }));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const output = Buffer.concat(stdout).toString("utf8").trim();
        const errorOutput = Buffer.concat(stderr).toString("utf8").trim();
        let result: T;
        try {
          result = JSON.parse(output) as T;
        } catch (error) {
          reject(new RustCoreBridgeError(
            errorOutput || "Rust Core returned invalid JSON",
            "INVALID_JSON",
            { cause: error },
          ));
          return;
        }
        // Rust uses non-zero exit codes for policy denials and invalid plans.
        // Preserve the structured JSON report so the caller can inspect the decision.
        if (code === null) {
          reject(new RustCoreBridgeError(errorOutput || "Rust Core exited without a status code", "PROCESS_FAILED"));
          return;
        }
        resolve({ command, result, exitCode: code });
      });

      child.stdin.on("error", (error) => {
        if (!settled) fail(new RustCoreBridgeError("Failed to write request to Rust Core", "SPAWN_FAILED", { cause: error }));
      });
      child.stdin.end(serialized, "utf8");
    });
  }
}

export function createRustCoreBridge(options: RustCoreBridgeOptions = {}): RustCoreBridge {
  return new RustCoreBridge(options);
}
