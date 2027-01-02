export {
  ChatApprovalBroker,
  ChatApprovalBroker as DiscordApprovalBroker,
  formatChatApprovalMessage as formatDiscordApprovalMessage,
  parseChatApprovalText as parseDiscordApprovalCommand,
  parseChatApprovalButton as parseDiscordApprovalCustomId,
  isInteractiveBrowserTool,
} from "./chat-approval.js";
export type {
  ChatApprovalBrokerOptions as DiscordApprovalBrokerOptions,
  ChatRunTarget as DiscordApprovalBinding,
} from "./chat-approval.js";

export function discordApprovalComponents(approvalId: string): unknown[] {
  return [{
    type: 1,
    components: [
      { type: 2, style: 3, label: "Approve / อนุมัติ", custom_id: "sofia:approve:" + approvalId },
      { type: 2, style: 4, label: "Deny / ปฏิเสธ", custom_id: "sofia:deny:" + approvalId },
    ],
  }];
}
