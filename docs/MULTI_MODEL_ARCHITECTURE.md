# Multi-model and multimodal architecture

Sofia's existing `ModelProvider` remains the Brain's text/reasoning/tool-call interface. The specialist `ModelRegistry` in `src/models/multimodal.ts` is an additive adapter contract for models whose jobs are not ordinary chat completions.

## Supported capability families

The registry describes models by explicit input/output modalities and tasks:

- Text and reasoning: chat, reasoning, classification, extraction.
- Vision and documents: image understanding, OCR, document extraction.
- Audio and speech: speech-to-text, text-to-speech, audio understanding.
- Video: video understanding and video generation.
- Retrieval: embeddings and reranking.
- Generative media: image, audio, and video generation.
- Spatial/action: spatial understanding and action planning.

A capability declaration is metadata, not proof that a provider implements a task. An adapter must explicitly declare support and implement the provider's actual protocol.

## Adapter contract

Implement `SpecialistModelAdapter` for each provider/protocol. Register the adapter, then register each model with its provider ID, model ID, input/output modalities, tasks, and enabled state. Use `resolve(task, requiredInputs)` to find compatible models and `invoke(modelId, request)` to execute one. The registry rejects unknown/disabled models and unsupported tasks; it does not silently switch providers.

The adapter owns protocol-specific serialization, upload/reference handling, response validation, timeouts, cancellation, and provider error normalization. Do not pass provider credentials or arbitrary provider URLs from clients. Keep credentials in server-side configuration or a secret manager.

## Integration boundary and current status

This commit adds the typed registry, adapter contract, discovery/invocation checks, and unit tests. It does **not** claim that image/audio/video payloads are already accepted by the public API or Brain, nor that provider-specific specialist adapters are configured. Those require separate integrations and live provider tests. The existing LLM gateway and model routes remain unchanged and backward compatible.

## Operational requirements

- Route by task + input/output modality, not model name guesses.
- Keep per-provider concurrency, request deadlines, cost limits, and observability.
- Validate MIME types, payload size, remote URL policy, and file ownership before dispatch.
- Never log raw media, prompts containing secrets, API keys, or signed URLs.
- Record selected model/provider and outcome for diagnostics.
- Fallback only to a model whose declared modalities and task support match; never silently downgrade a required capability.

## Built-in OpenAI-compatible specialist adapter

`OpenAISpecialistModelAdapter` implements these concrete protocol mappings:

| Task | Endpoint | Input | Output |
|---|---|---|---|
| Image understanding / OCR | `/chat/completions` | Prompt + image bytes/MIME type | Text |
| Speech-to-text | `/audio/transcriptions` | Audio bytes/MIME type | Transcript |
| Text-to-speech | `/audio/speech` | Text + optional voice | Audio bytes/MIME type |
| Embeddings | `/embeddings` | Text or text array | Vector array |
| Image generation | `/images/generations` | Prompt | Base64 image |

Construct the adapter on the server with a provider ID, API-root URL, and secret API key. Register it with `ModelRegistry.registerAdapter`, then register descriptors using the same provider ID. The adapter validates input shapes, MIME families, HTTP status, and response structures. It accepts an injected `fetcher` for deterministic tests.

This adapter is not a universal standard: endpoints and payload formats vary across providers. Use a provider-specific adapter for incompatible APIs. Video, reranking, spatial/action models, and direct public-API/Brain media ingestion are not implemented by this adapter yet. The host must call the registry from a trusted server-side workflow; do not expose direct arbitrary model invocation to unauthenticated clients.