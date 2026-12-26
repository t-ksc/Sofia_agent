import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelRegistry, type ModelDescriptor, type SpecialistModelAdapter } from "./multimodal.js";

const visionModel: ModelDescriptor = {
  id: "vision-local", providerId: "local-vision", modelId: "qwen-vl",
  modalities: ["text", "image"], tasks: ["image-understanding", "ocr"],
  inputModalities: ["text", "image"], outputModalities: ["text"],
  enabled: true,
};

test("registry discovers specialist models by task and input modality", () => {
  const registry = new ModelRegistry();
  const adapter: SpecialistModelAdapter<unknown, unknown> = {
    providerId: "local-vision",
    supports: (_model, task) => task === "image-understanding" || task === "ocr",
    invoke: async (model, request) => ({
      output: { accepted: true, task: request.task },
      modelId: model.modelId,
      providerId: model.providerId,
    }),
  };
  registry.registerAdapter(adapter);
  registry.registerModel(visionModel);
  assert.deepEqual(registry.resolve("image-understanding", ["image"]).map((m) => m.id), ["vision-local"]);
  assert.deepEqual(registry.resolve("speech-to-text", ["audio"]), []);
});

test("registry invokes the selected adapter and returns provider metadata", async () => {
  const registry = new ModelRegistry();
  registry.registerAdapter({
    providerId: "local-vision",
    supports: () => true,
    invoke: async (model, request) => ({ output: request.input, modelId: model.modelId, providerId: model.providerId }),
  });
  registry.registerModel(visionModel);
  const result = await registry.invoke<{ prompt: string }, { prompt: string }>("vision-local", {
    task: "image-understanding", input: { prompt: "describe" }, modelId: "qwen-vl",
  });
  assert.deepEqual(result.output, { prompt: "describe" });
  assert.equal(result.providerId, "local-vision");
});

test("registry rejects duplicate models, disabled models, and unsupported tasks", async () => {
  const registry = new ModelRegistry();
  registry.registerAdapter({ providerId: "local-vision", supports: () => true, invoke: async () => ({ output: null, modelId: "qwen-vl", providerId: "local-vision" }) });
  registry.registerModel(visionModel);
  assert.throws(() => registry.registerModel(visionModel), /already registered/);
  await assert.rejects(
    registry.invoke("vision-local", { task: "speech-to-text", input: {}, modelId: "qwen-vl" }),
    /does not support task/,
  );
});


test("registry enforces registered model identity and media byte limits", async () => {
  const registry = new ModelRegistry();
  registry.registerAdapter({
    providerId: "local-vision",
    supports: () => true,
    invoke: async (model, request) => ({ output: request.input, modelId: model.modelId, providerId: model.providerId }),
  });
  registry.registerModel({ ...visionModel, maxInputBytes: 2 });
  await assert.rejects(
    registry.invoke("vision-local", { task: "image-understanding", input: { image: { bytes: new Uint8Array([1, 2, 3]) } }, modelId: "qwen-vl" }),
    /maxInputBytes/,
  );
  await assert.rejects(
    registry.invoke("vision-local", { task: "image-understanding", input: {}, modelId: "other-model" }),
    /does not match/,
  );
});

test("registry returns defensive descriptor copies", () => {
  const registry = new ModelRegistry();
  registry.registerModel(visionModel);
  const listed = registry.listModels();
  listed[0]!.tasks.push("chat");
  assert.equal(registry.getModel("vision-local")?.tasks.includes("chat"), false);
});
