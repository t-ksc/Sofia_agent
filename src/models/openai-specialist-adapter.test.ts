import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAISpecialistModelAdapter } from "./openai-specialist-adapter.js";
import type { ModelDescriptor } from "./multimodal.js";

function descriptor(task: ModelDescriptor["tasks"][number], modelId = "specialist-model"): ModelDescriptor {
  return {
    id: "specialist", providerId: "test-provider", modelId,
    modalities: ["text", "image", "audio", "embedding"],
    tasks: [task], inputModalities: ["text", "image", "audio"],
    outputModalities: ["text", "embedding"], enabled: true,
  };
}

test("specialist adapter sends image input as a data URL and normalizes text output", async () => {
  let sentBody = "";
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
    fetcher: async (_input, init) => {
      sentBody = String(init?.body ?? "");
      return Response.json({ choices: [{ message: { content: "A red car." } }], usage: { prompt_tokens: 12, completion_tokens: 4 } });
    },
  });
  const result = await adapter.invoke(descriptor("image-understanding"), {
    task: "image-understanding",
    modelId: "specialist-model",
    input: { prompt: "Describe this image", image: { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" } },
  });
  assert.match(sentBody, /data:image\/png;base64,AQID/);
  assert.equal(result.output, "A red car.");
  assert.deepEqual(result.usage, { inputUnits: 12, outputUnits: 4 });
});

test("specialist adapter validates embedding response vectors", async () => {
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
    fetcher: async () => Response.json({ data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 3 } }),
  });
  const result = await adapter.invoke(descriptor("embedding"), {
    task: "embedding", modelId: "specialist-model", input: { input: "hello" },
  });
  assert.deepEqual(result.output, [[0.1, 0.2]]);
  assert.equal(result.usage?.inputUnits, 3);
});

test("specialist adapter sends audio as multipart and returns transcript", async () => {
  let contentType = "";
  let formModel = "";
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
    fetcher: async (_input, init) => {
      contentType = new Headers(init?.headers).get("content-type") ?? "";
      formModel = String((init?.body as FormData).get("model"));
      return Response.json({ text: "hello world" });
    },
  });
  const result = await adapter.invoke(descriptor("speech-to-text"), {
    task: "speech-to-text", modelId: "specialist-model",
    input: { audio: { bytes: new Uint8Array([1, 2]), mimeType: "audio/wav" } },
  });
  assert.equal(contentType, "");
  assert.equal(formModel, "specialist-model");
  assert.equal(result.output, "hello world");
});

test("specialist adapter refuses unsupported tasks and unsafe base URLs", () => {
  assert.throws(() => new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "file:///tmp/model", apiKey: "test-key",
  }), /HTTP or HTTPS/);
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
  });
  assert.equal(adapter.supports(descriptor("reranking"), "reranking"), false);
});


test("specialist adapter returns generated speech bytes", async () => {
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
    fetcher: async () => new Response(new Uint8Array([9, 8, 7]), { headers: { "content-type": "audio/mpeg" } }),
  });
  const result = await adapter.invoke(descriptor("text-to-speech"), {
    task: "text-to-speech", modelId: "specialist-model", input: { text: "hello", voice: "alloy" },
  });
  assert.deepEqual(Array.from((result.output as { bytes: Uint8Array }).bytes), [9, 8, 7]);
  assert.equal((result.output as { mimeType: string }).mimeType, "audio/mpeg");
});

test("specialist adapter returns generated image payload", async () => {
  const adapter = new OpenAISpecialistModelAdapter({
    providerId: "test-provider", baseUrl: "https://models.example/v1", apiKey: "test-key",
    fetcher: async () => Response.json({ data: [{ b64_json: "aGVsbG8=" }] }),
  });
  const result = await adapter.invoke(descriptor("image-generation"), {
    task: "image-generation", modelId: "specialist-model", input: { prompt: "A simple icon" },
  });
  assert.deepEqual(result.output, { base64: "aGVsbG8=", mimeType: "image/png" });
});
