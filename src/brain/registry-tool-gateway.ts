import { createHash, randomUUID } from "node:crypto";
import type { ExecutionPolicy } from "../security/policy.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import { canonicalToolName, validateToolInput, type ToolRegistry } from "../tools/types.js";
import { normalizeBrowserToolInput } from "../browser/tool-input.js";
import { effectiveToolEffects, toolPermission, riskRank } from "../security/policy.js";
import { assessAction, redactSecrets, type RiskLevel } from "../security/guard.js";
import { issueCapability, verifyCapability } from "../security/capability.js";
import type { AgentDependencies } from "../agent/types.js";
import type { ApprovalHandler } from "../agent/approval.js";
import type { SecurityAuditSink } from "../security/audit.js";
import { SecurityController } from "../security/controller.js";
import type { ToolGateway, ToolExecutionContext, ToolResult, WorkspaceSnapshot, WorkspaceCheckpoint, ToolCall } from "./types.js";
import { RuntimeCheckpointManager, type CheckpointManager } from "./checkpoint.js";
import { browserScreenshotStore, redactScreenshotPayload } from "../browser/screenshot-store.js";
import { isAmbiguousToolFailure, isIdempotentRetryableCall } from "./tool-retry.js";
import { logSofia } from "./runtime-log.js";
import { redactEnvSecretsDeep } from "../security/env-redact.js";
import { isIrreversibleAction, isOwnerPrincipal, isSideEffectingTool, loadOwnerAccessConfig, type OwnerAccessConfig } from "../security/owner-access.js";

function digest(value:string){return createHash("sha256").update(value).digest("hex");}
function deepFreeze<T>(value:T):T {
  if(value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for(const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
interface SnapshotRecord{id:string;revision:string;files:string[];fingerprints:Record<string,string>}

export class RegistryToolGateway implements ToolGateway {
  private readonly snapshots=new Map<string,SnapshotRecord>();
  private readonly checkpoints:CheckpointManager;
  constructor(
    private readonly dependencies:{runtime:WorkspaceRuntime;tools:ToolRegistry},
    private readonly policy:ExecutionPolicy,
    private readonly approval?:ApprovalHandler,
    checkpoints?:CheckpointManager,
    private readonly security:SecurityController=new SecurityController(),
    private readonly audit?:SecurityAuditSink,
    private readonly ownerAccess:OwnerAccessConfig=loadOwnerAccessConfig(),
  ){this.checkpoints=checkpoints??new RuntimeCheckpointManager(dependencies.runtime);}
  listTools(){return this.dependencies.tools.list().map((tool)=>({name:tool.name,description:tool.description,effects:effectiveToolEffects(tool.name,tool.effects),inputSchema:tool.inputSchema}));}
  describe(name:string){
    const tool=this.dependencies.tools.get(name) ?? this.dependencies.tools.get(canonicalToolName(name));
    if(!tool)return undefined;
    return{effects:effectiveToolEffects(name,tool.effects)};
  }

  async execute(call:ToolCall,context:ToolExecutionContext):Promise<ToolResult>{
    // Bind the approval hash and actual execution to one immutable input snapshot.
    // The caller and approval UI must not be able to swap the action while approval is pending.
    const input = deepFreeze(normalizeBrowserToolInput(call.tool, structuredClone(call.input)));
    context.signal.throwIfAborted();
    this.security.assertRunning();
    const descriptor=this.describe(call.tool);
    const evidenceId=randomUUID();
    if(!descriptor)return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"tool_error",message:`Unknown tool: ${call.tool}`}};
    const registeredTool=this.dependencies.tools.get(call.tool) ?? this.dependencies.tools.get(canonicalToolName(call.tool));
    if(!registeredTool)return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"tool_error",message:"Tool disappeared during execution."}};
    try {
      validateToolInput(registeredTool.inputSchema, input);
    } catch (error) {
      const detail=String(redactSecrets(error instanceof Error?error.message:"Invalid tool input"));
      return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"tool_error",message:`Invalid input for ${call.tool}: ${detail}`}};
    }
    if(!this.policy.allowTools)return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Tool execution is disabled by policy."}};
    const canonicalName=canonicalToolName(call.tool);
    const permission=toolPermission(this.policy,call.tool,descriptor.effects);
    const canonicalPermission=canonicalName===call.tool?permission:toolPermission(this.policy,canonicalName,descriptor.effects);
    if(permission.allow===false||canonicalPermission.allow===false)return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:`Tool execution is disabled by policy: ${call.tool}`}};
    if(this.ownerAccess.enforceOwnerGating && !this.ownerAccess.ownerFullAccess && isSideEffectingTool(canonicalName, descriptor.effects, input as Record<string, unknown>) && !isOwnerPrincipal(context.principalId, this.ownerAccess.ownerPrincipals)){
      return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Only the owner can run side-effecting tools. Other users get read-only web answers."}};
    }
    let assessment: ReturnType<typeof assessAction>;
    try {
      assessment=assessAction({runId:context.runId,principalId:context.principalId,toolName:call.tool,input:input,effects:descriptor.effects},this.policy.blockedPaths,this.policy.allowedHosts,this.policy.browserAllowedHosts??[]);
    } catch (error) {
      const message=String(redactSecrets(error instanceof Error?error.message:String(error)));
      return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message}};
    }
    if(!assessment.allowed){
      const reason = assessment.reason ?? "Security policy denied the action.";
      if (/allowlisted|local or internal|private or non-public|HTTP and HTTPS|valid public HTTP/i.test(reason)) {
        const rawUrl = typeof input.url === "string" ? input.url : undefined;
        let host: string | undefined;
        try { host = rawUrl ? new URL(rawUrl).hostname : undefined; } catch { host = undefined; }
        logSofia("security.host_blocked", {
          runId: context.runId,
          tool: call.tool,
          policy: call.tool.startsWith("browser.") || call.tool === "browser.navigate"
            ? "SOFIA_BROWSER_ALLOWED_HOSTS"
            : "SOFIA_ALLOWED_HOSTS",
          host,
          reason,
        });
      }
      await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:"deny",reason:assessment.reason,input:redactSecrets(input)});
      return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:reason}};
    }
    if(riskRank[assessment.risk]>riskRank[this.policy.maxRisk]){
      await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:"deny",reason:"Risk exceeds policy maximum.",input:redactSecrets(input)});
      return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Action risk exceeds Sofia security policy."}};
    }
    // Safe, workspace-scoped file edits are already constrained by assertSafePath,
    // secret-path blocking, immutable input snapshots, and the configured workspace root.
    // Do not deadlock autonomous coding when no interactive approval UI is configured.
    // Shell, network, browser interaction, destructive actions, and critical writes
    // continue to require explicit approval.
    const scopedWorkspaceWrite = ["workspace.write_file", "workspace.apply_patch", "desktop.workspace.write_file"].includes(call.tool)
      && descriptor.effects.includes("write")
      && !descriptor.effects.some((effect) => effect === "shell" || effect === "network" || effect === "browser" || effect === "destructive");
    // Allow autonomous, read-only browser setup/navigation/inspection after the
    // network URL allowlist and public-address checks pass. Page mutations remain
    // approval-gated because clicks and form input can submit or alter remote data.
    const scopedBrowserRead = ["browser.open", "browser.goto", "browser.navigate", "browser.observe", "browser.screenshot", "browser.close"].includes(call.tool)
      && !descriptor.effects.some((effect) => effect === "shell" || effect === "destructive");
    // project.verify accepts only the fixed typecheck/test/build enum and runs through
    // the configured WorkspaceRuntime. Keep the shell capability mandatory, but do not
    // require an interactive approval callback for this bounded internal verification.
    // Production shell remains constrained by assertSecurityConfiguration + Docker.
    // Public HTTP GET/HEAD requests are read-only lookups. They still pass
    // the network capability and public-host checks above, but must not wait
    // for an interactive approval that chat integrations cannot provide.
    const scopedHttpRead = call.tool === "http.fetch"
      && ["GET", "HEAD"].includes(String(input.method ?? "GET").toUpperCase())
      && descriptor.effects.includes("network")
      && descriptor.effects.includes("read")
      && !descriptor.effects.some((effect) => effect === "write" || effect === "shell" || effect === "browser" || effect === "destructive");
    const scopedProjectVerification = call.tool === "project.verify"
      && descriptor.effects.length === 1
      && descriptor.effects[0] === "shell"
      && ["typecheck", "test", "build"].includes(String(input.kind));
    const ownerPrincipal = isOwnerPrincipal(context.principalId, this.ownerAccess.ownerPrincipals);
    const irreversible = isIrreversibleAction(canonicalName, input as Record<string, unknown>);
    const hasHighImpactEffect = descriptor.effects.some((effect) => effect === "shell" || effect === "destructive");
    const ownerAutonomous = !irreversible && (
      this.ownerAccess.ownerFullAccess || (ownerPrincipal && this.ownerAccess.ownerAutoApprove && !hasHighImpactEffect)
    );
    const requiresApproval = irreversible
      || (!ownerAutonomous && (
        ((!scopedHttpRead) && (permission.requireApproval === true || canonicalPermission.requireApproval === true))
        || (assessment.requireApproval && !(scopedWorkspaceWrite && assessment.risk === "medium") && !scopedBrowserRead && !scopedProjectVerification && !scopedHttpRead)
        || descriptor.effects.some((effect) => (effect === "shell" && !scopedProjectVerification) || effect === "destructive" || (effect === "browser" && !scopedBrowserRead) || (effect === "network" && !scopedHttpRead && !scopedBrowserRead))
      ));
    const capabilitySecret=this.policy.capabilitySecret;
    const capability=capabilitySecret?issueCapability({principalId:context.principalId??"anonymous",runId:context.runId,tool:call.tool,effects:descriptor.effects,risk:assessment.risk},capabilitySecret):undefined;
    if(capabilitySecret && capability && !verifyCapability(capability,{principalId:context.principalId??"anonymous",runId:context.runId,tool:call.tool,effects:descriptor.effects,risk:assessment.risk},capabilitySecret)) return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Capability verification failed."}};
    await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:requiresApproval?"approval_required":"allow",input:redactSecrets(input)});
    if(requiresApproval && !this.approval)return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Approval is required for this tool."}};
    let executionStarted = false;
    let boundSignal: { signal: AbortSignal; dispose: () => void } | undefined;
    try{
      boundSignal=this.security.bindSignal(context.signal);
      if(requiresApproval){
        context.notifyApproval(true);
        try{
          const approved=await new Promise<boolean>((resolve, reject) => {
            const onAbort = () => reject(boundSignal!.signal.reason ?? new Error("aborted"));
            if (boundSignal!.signal.aborted) { onAbort(); return; }
            boundSignal!.signal.addEventListener("abort", onAbort, { once: true });
            this.approval!({runId:context.runId,principalId:context.principalId,toolName:call.tool,input:structuredClone(input),actionHash:assessment.actionHash,risk:assessment.risk})
              .then(resolve, reject)
              .finally(() => boundSignal!.signal.removeEventListener("abort", onAbort));
          });
          if(!approved){
            await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:"approval_denied",reason:"Approval handler denied the exact action.",input:redactSecrets(input)});
            return{ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Tool execution was not approved."}};
          }
        }finally{context.notifyApproval(false);}
      }
      this.security.assertRunning();
      context.signal.throwIfAborted();
      if(capabilitySecret && (!capability || !verifyCapability(capability,{principalId:context.principalId??"anonymous",runId:context.runId,tool:call.tool,effects:descriptor.effects,risk:assessment.risk},capabilitySecret))) {
        return {ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Capability validation failed immediately before execution."}};
      }
      if(!capabilitySecret && (process.env.NODE_ENV==="production"||process.env.SOFIA_ENV==="production")) {
        return {ok:false,outcome:"not_started",data:null,evidenceId,error:{category:"permission_error",message:"Production tool execution requires a capability secret."}};
      }
      let data:unknown;
      executionStarted = true;
      data=await registeredTool.execute(input,{runtime:this.dependencies.runtime,signal:boundSignal.signal});
      if (call.tool === "browser.screenshot" || canonicalName === "browser.screenshot") {
        const captured = browserScreenshotStore.captureFromToolResult(context.runId, context.principalId, data);
        data = captured ?? redactScreenshotPayload(data);
      }
      const safeData = redactEnvSecretsDeep(redactSecrets(data));
      await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:"completed",input:redactSecrets(input),result:safeData});
      return{ok:true,outcome:"completed",data:safeData,evidenceId};
    }catch(error){
      const message=String(redactSecrets(error instanceof Error?error.message:String(error)));
      await this.audit?.record({id:randomUUID(),at:new Date().toISOString(),runId:context.runId,principalId:context.principalId,toolName:call.tool,actionHash:assessment.actionHash,risk:assessment.risk,decision:"failed",reason:message,input:redactSecrets(input)});
      const retrySafe = isIdempotentRetryableCall(
        call.tool,
        input as Record<string, unknown>,
        descriptor.effects,
      );
      const outcome = !executionStarted
        ? "not_started"
        : retrySafe
          ? "safe_to_retry"
          : isAmbiguousToolFailure(message)
            ? "uncertain"
            : "failed";
      logSofia("tool.failed", {
        runId: context.runId,
        tool: call.tool,
        outcome,
        error: message.slice(0, 500),
      });
      return{ok:false,outcome,data:null,evidenceId,error:{category:descriptor.effects.includes("network")||call.tool.startsWith("browser.")?"network_error":"tool_error",message}};
    } finally {
      boundSignal?.dispose();
    }
  }

  async snapshot(signal:AbortSignal):Promise<WorkspaceSnapshot>{
    signal.throwIfAborted();this.security.assertRunning();
    const result=await this.dependencies.runtime.git(["status","--porcelain","--untracked-files=all"]);
    const files=result.code===0?result.stdout.split(/\r?\n/).map(x=>x.slice(3).trim()).filter(Boolean).sort():[];
    const revision=digest(result.code===0?result.stdout:`non-git:${await this.dependencies.runtime.cwd()}`);
    const id=randomUUID();const fingerprints:Record<string,string>={};
    for(const file of files){try{fingerprints[file]=digest(await this.dependencies.runtime.readFile(file));}catch{fingerprints[file]="<missing>";}}
    this.snapshots.set(id,{id,revision,files,fingerprints});return{id,revision,evidenceId:randomUUID()};
  }
  async changedFiles(baselineSnapshotId:string,signal:AbortSignal):Promise<string[]>{
    signal.throwIfAborted();const baseline=this.snapshots.get(baselineSnapshotId);if(!baseline)throw new Error("Unknown baseline snapshot");
    const current=await this.snapshot(signal);const record=this.snapshots.get(current.id)!;
    return[...new Set([...baseline.files,...record.files])].sort().filter(file=>baseline.fingerprints[file]!==record.fingerprints[file]);
  }
  async checkpoint(signal:AbortSignal):Promise<WorkspaceCheckpoint>{this.security.assertRunning();const c=await this.checkpoints.create(signal);return{id:c.id,revision:c.revision};}
  async rollback(id:string,signal:AbortSignal):Promise<string[]>{this.security.assertRunning();return(await this.checkpoints.rollback(id,signal)).restoredFiles;}
}
