# Chat approval and screenshot adapters

Sofia uses one channel-agnostic approval broker for interactive browser actions. Discord Gateway chat, Discord slash commands, Telegram, and the HTTP API all share the same binding rules:

- the original verified requester
- the original channel or API run
- the Brain run ID
- the tool name and action hash
- single-use decisions, with timeout, cancellation, delivery failure, and restart denying the action

## Adapter contract

Implement `ChatApprovalAdapter` in `src/integrations/messaging/chat-approval.ts`:

```ts
interface ChatApprovalAdapter {
  platform: string;
  supportsButtons: boolean;
  sendApprovalPrompt(prompt): Promise<void>;
  sendImage(delivery): Promise<void>;
}
```

1. Verify the platform event before trusting user or channel IDs.
2. Enforce that platform's existing allowlists before calling `broker.decide()`.
3. Send buttons when `supportsButtons` is true. Always accept the text fallback `approve <code>` / `deny <code>`.
4. Bind the run with `broker.bindTarget()` before the Brain asks for approval.
5. Deliver screenshots with `sendImage()` as a real file upload, never as base64 text.
6. Register the adapter with `broker.registerAdapter()`.

## Built-in platforms

- **Discord:** Approve/Deny buttons on the Interactions endpoint, plus `/approve` and `/deny` or Gateway text `approve <code>`.
- **Telegram:** Inline keyboard callbacks and `sendPhoto`, plus `approve <code>` / `deny <code>`.
- **HTTP API / SSE:** `GET /v1/tool-approvals`, `POST /v1/tool-approvals/{id}/decision` with `{"approve":true|false}`, and `GET /v1/agent/runs/{id}/screenshot` or `GET /v1/jobs/{id}/screenshot` for the PNG.

## Owner auto-approve

`SOFIA_BROWSER_AUTO_APPROVE=owner` is off by default. When enabled, verified allowlisted Discord/Telegram owners and configured owner principals skip per-click prompts. Credential and payment fields still require explicit approval unless `SOFIA_BROWSER_AUTO_APPROVE_SECRETS=true`. Every auto-approved action is written to the security audit log.
