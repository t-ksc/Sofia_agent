import type { RiskLevel } from "../security/guard.js";
export interface ApprovalRequest {
  runId:string;
  principalId?:string;
  toolName:string;
  input:Record<string,unknown>;
  actionHash:string;
  risk:RiskLevel;
}
export type ApprovalHandler=(request:ApprovalRequest)=>Promise<boolean>;
/**
 * Explicit development-only helper. Production must use a real approval
 * mechanism bound to the displayed action hash; this helper fails closed.
 */
export const approveAll:ApprovalHandler=async()=>{
  if(process.env.NODE_ENV==="production"||process.env.SOFIA_ENV==="production")return false;
  return true;
};
/**
 * Allow autonomous execution for explicitly trusted principals while retaining
 * a hard approval boundary for critical/destructive actions. The host must
 * populate this list from its own authenticated identity configuration.
 */
export function createTrustedPrincipalApproval(principals: readonly string[]): ApprovalHandler {
  const trusted = new Set(principals.map((value) => value.trim()).filter(Boolean));
  const autonomousWriteTools = new Set(["workspace.write_file", "workspace.apply_patch"]);
  return async (request) => {
    if (!request.principalId || !trusted.has(request.principalId)) return false;
    if (request.risk !== "low" && request.risk !== "medium") return false;
    return autonomousWriteTools.has(request.toolName);
  };
}
