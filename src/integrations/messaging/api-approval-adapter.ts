import type { ChatApprovalAdapter } from "./chat-approval.js";
import { browserScreenshotStore } from "../../browser/screenshot-store.js";

/** HTTP API adapter: approvals are listed/decided over REST; images stay in the run screenshot store. */
export function createApiApprovalAdapter(): ChatApprovalAdapter {
  return {
    platform: "api",
    supportsButtons: false,
    async sendApprovalPrompt() {
      // Pending API approvals are retrieved through GET /v1/tool-approvals.
    },
    async sendImage(delivery) {
      browserScreenshotStore.captureFromToolResult(
        delivery.target.brainRunId ?? delivery.target.channelId,
        delivery.target.principalId,
        { imageBase64: Buffer.from(delivery.bytes).toString("base64") },
      );
    },
  };
}
