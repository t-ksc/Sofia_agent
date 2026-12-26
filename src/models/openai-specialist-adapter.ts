import type {
  ModelDescriptor,
  ModelInvocation,
  ModelInvocationResult,
  ModelTask,
  SpecialistModelAdapter,
} from "./multimodal.js";

export interface OpenAISpecialistAdapterOptions {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetcher?: typeof fetch;
}

export interface SpecialistAudioInput {
  bytes: Uint8Array;
  mimeType: string;
  fileName?: string;
}

export interface SpecialistImageInput {
  bytes: Uint8Array;
  mimeType: string;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(label + " must be an object.");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(label + " is required.");
  return value.trim();
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * Adapter for common OpenAI-compatible specialist endpoints.
 * It deliberately supports only documented request shapes and does not
 * silently route unsupported tasks through chat completions.
 */
export class OpenAISpecialistModelAdapter
implements SpecialistModelAdapter<unknown, unknown> {
  readonly providerId: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly headers: Record<string, string>;
  private readonly fetcher: typeof fetch;

  constructor(options: OpenAISpecialistAdapterOptions) {
    this.providerId = requiredString(options.providerId, "providerId");
    const parsed = new URL(requiredString(options.baseUrl, "baseUrl"));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Specialist model baseUrl must use HTTP or HTTPS.");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("Specialist model baseUrl must not contain credentials, query, or fragment.");
    }
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.apiKey = requiredString(options.apiKey, "apiKey");
    this.headers = { ...(options.headers ?? {}) };
    this.fetcher = options.fetcher ?? fetch;
  }

  supports(descriptor: ModelDescriptor, task: ModelTask): boolean {
    if (descriptor.providerId !== this.providerId || !descriptor.tasks.includes(task)) return false;
    return [
      "image-understanding", "ocr", "speech-to-text", "text-to-speech",
      "embedding", "image-generation",
    ].includes(task);
  }

  async invoke(
    descriptor: ModelDescriptor,
    request: ModelInvocation<unknown>,
  ): Promise<ModelInvocationResult<unknown>> {
    if (!this.supports(descriptor, request.task)) {
      throw new Error("OpenAI-compatible adapter does not support task: " + request.task);
    }
    request.signal?.throwIfAborted();
    const startedAt = Date.now();
    let output: unknown;
    let inputUnits: number | undefined;
    let outputUnits: number | undefined;

    if (request.task === "image-understanding" || request.task === "ocr") {
      const input = object(request.input, "Vision input");
      const prompt = requiredString(input.prompt, "prompt");
      const image = object(input.image, "image") as unknown as SpecialistImageInput;
      if (!(image.bytes instanceof Uint8Array) || !image.bytes.byteLength) {
        throw new Error("image.bytes must be a non-empty Uint8Array.");
      }
      if (descriptor.maxInputBytes !== undefined && image.bytes.byteLength > descriptor.maxInputBytes) {
        throw new Error("Image input exceeds model maxInputBytes.");
      }
      const mimeType = requiredString(image.mimeType, "image.mimeType");
      if (!mimeType.startsWith("image/")) throw new Error("image.mimeType must be an image MIME type.");
      const response = await this.fetcher(this.baseUrl + "/chat/completions", {
        method: "POST",
        headers: this.authHeaders(),
        signal: request.signal,
        body: JSON.stringify({
          model: descriptor.modelId,
          messages: [{ role: "user", content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: "data:" + mimeType + ";base64," + encodeBase64(image.bytes) } },
          ] }],
        }),
      });
      const data = await this.jsonResponse(response);
      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const message = choices?.[0]?.message as Record<string, unknown> | undefined;
      output = requiredString(message?.content, "vision response content");
      const usage = data.usage as Record<string, unknown> | undefined;
      inputUnits = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
      outputUnits = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : undefined;
    } else if (request.task === "speech-to-text") {
      const input = object(request.input, "Transcription input");
      const audio = object(input.audio, "audio") as unknown as SpecialistAudioInput;
      if (!(audio.bytes instanceof Uint8Array) || !audio.bytes.byteLength) {
        throw new Error("audio.bytes must be a non-empty Uint8Array.");
      }
      if (descriptor.maxInputBytes !== undefined && audio.bytes.byteLength > descriptor.maxInputBytes) {
        throw new Error("Audio input exceeds model maxInputBytes.");
      }
      const mimeType = requiredString(audio.mimeType, "audio.mimeType");
      if (!mimeType.startsWith("audio/")) throw new Error("audio.mimeType must be an audio MIME type.");
      const form = new FormData();
      form.append("model", descriptor.modelId);
      form.append("file", new Blob([audio.bytes.slice().buffer as ArrayBuffer], { type: mimeType }), audio.fileName ?? "audio-input");
      const response = await this.fetcher(this.baseUrl + "/audio/transcriptions", {
        method: "POST", headers: this.authHeaders(false), body: form, signal: request.signal,
      });
      const data = await this.jsonResponse(response);
      output = requiredString(data.text, "transcription text");
      outputUnits = typeof data.duration === "number" ? data.duration : undefined;
    } else if (request.task === "text-to-speech") {
      const input = object(request.input, "Speech synthesis input");
      const text = requiredString(input.text, "text");
      const response = await this.fetcher(this.baseUrl + "/audio/speech", {
        method: "POST",
        headers: { ...this.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ model: descriptor.modelId, input: text, ...(typeof input.voice === "string" ? { voice: input.voice } : {}) }),
        signal: request.signal,
      });
      if (!response.ok) throw new Error("Specialist provider request failed (" + response.status + ").");
      output = { bytes: new Uint8Array(await response.arrayBuffer()), mimeType: response.headers.get("content-type") ?? "audio/mpeg" };
      outputUnits = text.length;
    } else if (request.task === "embedding") {
      const input = object(request.input, "Embedding input");
      const value = typeof input.input === "string" || (Array.isArray(input.input) && input.input.every((item) => typeof item === "string"))
        ? input.input : undefined;
      if (value === undefined) throw new Error("Embedding input.input must be text or an array of text.");
      const response = await this.fetcher(this.baseUrl + "/embeddings", {
        method: "POST",
        headers: { ...this.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ model: descriptor.modelId, input: value }),
        signal: request.signal,
      });
      const data = await this.jsonResponse(response);
      const rows = data.data;
      if (!Array.isArray(rows) || rows.some((row) => {
        if (!row || typeof row !== "object") return true;
        const vector = (row as Record<string, unknown>).embedding;
        return !Array.isArray(vector) || vector.length === 0 ||
          vector.some((value) => typeof value !== "number" || !Number.isFinite(value));
      })) {
        throw new Error("Embedding provider returned an invalid vector payload.");
      }
      output = rows.map((row) => (row as Record<string, unknown>).embedding);
      const usage = data.usage as Record<string, unknown> | undefined;
      inputUnits = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
    } else {
      const input = object(request.input, "Image generation input");
      const prompt = requiredString(input.prompt, "prompt");
      const response = await this.fetcher(this.baseUrl + "/images/generations", {
        method: "POST",
        headers: { ...this.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ model: descriptor.modelId, prompt, response_format: "b64_json" }),
        signal: request.signal,
      });
      const data = await this.jsonResponse(response);
      const rows = data.data;
      const first = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
      if (typeof first?.b64_json !== "string") throw new Error("Image provider returned no base64 image.");
      output = { base64: first.b64_json, mimeType: "image/png" };
      inputUnits = prompt.length;
    }

    return {
      output,
      modelId: descriptor.modelId,
      providerId: descriptor.providerId,
      latencyMs: Date.now() - startedAt,
      ...(inputUnits === undefined && outputUnits === undefined ? {} : {
        usage: {
          ...(inputUnits === undefined ? {} : { inputUnits }),
          ...(outputUnits === undefined ? {} : { outputUnits }),
        },
      }),
    };
  }

  private authHeaders(json = true): Record<string, string> {
    return {
      ...this.headers,
      authorization: "Bearer " + this.apiKey,
      ...(json ? { "content-type": "application/json" } : {}),
    };
  }

  private async jsonResponse(response: Response): Promise<Record<string, unknown>> {
    if (!response.ok) throw new Error("Specialist provider request failed (" + response.status + ").");
    const value: unknown = await response.json();
    return object(value, "Specialist provider response");
  }
}
