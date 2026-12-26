/**
 * Modality-neutral model registry for non-chat inference capabilities.
 *
 * The existing ModelProvider remains the Brain's text/tool reasoning interface.
 * This registry adds a typed adapter seam for specialist models (vision, audio,
 * video, embeddings, reranking, image generation, speech, and other tasks)
 * without pretending their wire protocols are interchangeable.
 */
export type ModelModality =
  | "text" | "image" | "audio" | "video" | "document" | "embedding"
  | "reranking" | "image-generation" | "audio-generation" | "video-generation"
  | "spatial" | "action";

export type ModelTask =
  | "chat" | "reasoning" | "classification" | "extraction" | "ocr"
  | "image-understanding" | "speech-to-text" | "text-to-speech"
  | "audio-understanding" | "video-understanding" | "image-generation"
  | "audio-generation" | "video-generation" | "embedding" | "reranking"
  | "spatial-understanding" | "action-planning";

export interface ModelDescriptor {
  id: string;
  providerId: string;
  modelId: string;
  modalities: ModelModality[];
  tasks: ModelTask[];
  inputModalities: ModelModality[];
  outputModalities: ModelModality[];
  maxInputBytes?: number;
  enabled: boolean;
  metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface ModelInvocation<TInput = unknown> {
  task: ModelTask;
  input: TInput;
  modelId: string;
  signal?: AbortSignal;
  metadata?: Readonly<Record<string, string>>;
}

export interface ModelInvocationResult<TOutput = unknown> {
  output: TOutput;
  modelId: string;
  providerId: string;
  usage?: { inputUnits?: number; outputUnits?: number; estimatedCostUsd?: number };
  latencyMs?: number;
}

export interface SpecialistModelAdapter<TInput = unknown, TOutput = unknown> {
  readonly providerId: string;
  supports(descriptor: ModelDescriptor, task: ModelTask): boolean;
  invoke(
    descriptor: ModelDescriptor,
    request: ModelInvocation<TInput>,
  ): Promise<ModelInvocationResult<TOutput>>;
}

export class ModelRegistry {
  private readonly descriptors = new Map<string, ModelDescriptor>();
  private readonly adapters = new Map<string, SpecialistModelAdapter<unknown, unknown>>();

  registerAdapter(adapter: SpecialistModelAdapter<unknown, unknown>): void {
    if (!adapter.providerId.trim()) throw new Error("Model adapter providerId is required.");
    this.adapters.set(adapter.providerId, adapter);
  }

  registerModel(descriptor: ModelDescriptor): void {
    if (!descriptor.id.trim() || !descriptor.providerId.trim() || !descriptor.modelId.trim()) {
      throw new Error("Model id, providerId, and modelId are required.");
    }
    if (this.descriptors.has(descriptor.id)) {
      throw new Error("Model is already registered: " + descriptor.id);
    }
    if (!descriptor.modalities.length || !descriptor.tasks.length) {
      throw new Error("A model must declare at least one modality and task.");
    }
    if (descriptor.maxInputBytes !== undefined &&
        (!Number.isSafeInteger(descriptor.maxInputBytes) || descriptor.maxInputBytes < 1)) {
      throw new Error("maxInputBytes must be a positive safe integer.");
    }
    const modalities = new Set(descriptor.modalities);
    if ([...descriptor.inputModalities, ...descriptor.outputModalities].some((modality) => !modalities.has(modality))) {
      throw new Error("Input and output modalities must be included in the model modalities.");
    }
    this.descriptors.set(descriptor.id, {
      ...descriptor,
      modalities: [...modalities],
      tasks: [...new Set(descriptor.tasks)],
      inputModalities: [...new Set(descriptor.inputModalities)],
      outputModalities: [...new Set(descriptor.outputModalities)],
      ...(descriptor.metadata ? { metadata: { ...descriptor.metadata } } : {}),
    });
  }

  listModels(options: { includeDisabled?: boolean } = {}): ModelDescriptor[] {
    return [...this.descriptors.values()]
      .filter((model) => options.includeDisabled || model.enabled)
      .map((model) => ({
        ...model,
        modalities: [...model.modalities],
        tasks: [...model.tasks],
        inputModalities: [...model.inputModalities],
        outputModalities: [...model.outputModalities],
        ...(model.metadata ? { metadata: { ...model.metadata } } : {}),
      }));
  }

  getModel(id: string): ModelDescriptor | undefined {
    const model = this.descriptors.get(id);
    return model ? {
      ...model,
      modalities: [...model.modalities],
      tasks: [...model.tasks],
      inputModalities: [...model.inputModalities],
      outputModalities: [...model.outputModalities],
      ...(model.metadata ? { metadata: { ...model.metadata } } : {}),
    } : undefined;
  }

  resolve(task: ModelTask, requiredInputs: ModelModality[] = []): ModelDescriptor[] {
    return this.listModels().filter((model) =>
      model.tasks.includes(task) &&
      requiredInputs.every((modality) => model.inputModalities.includes(modality)) &&
      this.adapters.get(model.providerId)?.supports(model, task) === true
    );
  }

  async invoke<TInput, TOutput>(
    modelId: string,
    request: ModelInvocation<TInput>,
  ): Promise<ModelInvocationResult<TOutput>> {
    const model = this.descriptors.get(modelId);
    if (!model || !model.enabled) throw new Error("Model is unknown or disabled: " + modelId);
    if (request.modelId !== model.modelId) {
      throw new Error("Invocation modelId does not match the registered model.");
    }
    if (!model.tasks.includes(request.task)) {
      throw new Error("Model does not support task: " + request.task);
    }
    if (model.maxInputBytes !== undefined && request.input && typeof request.input === "object") {
      const input = request.input as Record<string, unknown>;
      for (const key of ["image", "audio"]) {
        const media = input[key];
        if (media && typeof media === "object" && "bytes" in media) {
          const bytes = (media as { bytes?: unknown }).bytes;
          if (bytes instanceof Uint8Array && bytes.byteLength > model.maxInputBytes) {
            throw new Error("Model input exceeds maxInputBytes.");
          }
        }
      }
    }
    const adapter = this.adapters.get(model.providerId);
    if (!adapter || !adapter.supports(model, request.task)) {
      throw new Error("No compatible model adapter for provider: " + model.providerId);
    }
    if (request.signal?.aborted) throw request.signal.reason ?? new Error("Model invocation aborted.");
    return await adapter.invoke(model, request) as ModelInvocationResult<TOutput>;
  }
}
