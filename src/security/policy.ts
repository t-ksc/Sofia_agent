import type { RiskLevel } from "./guard.js";
import {
  describeHostPolicy,
  isUnrestrictedHostList,
  loadBrowserAllowedHostsFromEnv,
  loadNetworkAllowedHostsFromEnv,
} from "./host-policy.js";
import { ownerFullAccessEnabled } from "./owner-access.js";

export type ToolEffect = "read" | "write" | "shell" | "network" | "destructive" | "browser";
export interface ToolPermission { allow?: boolean; requireApproval?: boolean; maxRisk?: RiskLevel; }
export interface ExecutionPolicy {
  allowTools:boolean; allowNetwork:boolean; allowShell:boolean; allowFileWrite:boolean; allowBrowser:boolean;
  allowDestructive:boolean; maxRisk:RiskLevel; maxSteps:number; maxToolCallsPerStep:number;
  blockedPaths:string[]; allowedHosts:string[]; browserAllowedHosts:string[]; capabilitySecret?:string; permissions:Record<string,ToolPermission>;
}
export const defaultPolicy:ExecutionPolicy={
  allowTools:true,allowNetwork:false,allowShell:false,allowFileWrite:true,allowBrowser:true,
  allowDestructive:false,maxRisk:"high",maxSteps:40,maxToolCallsPerStep:8,
  blockedPaths:[".env",".git","node_modules",".sofia/secrets"],allowedHosts:[],browserAllowedHosts:[],capabilitySecret:undefined,permissions:{},
};
const riskRank:Record<RiskLevel,number>={low:0,medium:1,high:2,critical:3};
export function loadExecutionPolicyFromEnv():ExecutionPolicy{
  const bool=(name:string,fallback:boolean)=>process.env[name]===undefined?fallback:process.env[name]==="true";
  const num=(name:string,fallback:number)=>{const n=Number(process.env[name]);return Number.isFinite(n)&&n>0?n:fallback;};
  const raw=process.env.SOFIA_MAX_RISK;
  const maxRisk:RiskLevel=raw==="low"||raw==="medium"||raw==="high"||raw==="critical"?raw:defaultPolicy.maxRisk;
  const capabilitySecret=process.env.SOFIA_CAPABILITY_SECRET;
  const fullAccess=ownerFullAccessEnabled();
  const allowedHosts=fullAccess?["*"]:loadNetworkAllowedHostsFromEnv();
  const browserAllowedHosts=loadBrowserAllowedHostsFromEnv();
  const blockedPaths=process.env.SOFIA_BLOCKED_PATHS?process.env.SOFIA_BLOCKED_PATHS.split(",").map(x=>x.trim()).filter(Boolean):defaultPolicy.blockedPaths;
  return {...defaultPolicy,allowTools:bool("SOFIA_ALLOW_TOOLS",defaultPolicy.allowTools),allowNetwork:fullAccess||bool("SOFIA_ALLOW_NETWORK",defaultPolicy.allowNetwork),allowShell:fullAccess||bool("SOFIA_ALLOW_SHELL",defaultPolicy.allowShell),allowFileWrite:fullAccess||bool("SOFIA_ALLOW_FILE_WRITE",defaultPolicy.allowFileWrite),allowBrowser:bool("SOFIA_ALLOW_BROWSER",defaultPolicy.allowBrowser),allowDestructive:fullAccess||bool("SOFIA_ALLOW_DESTRUCTIVE",defaultPolicy.allowDestructive),maxRisk,blockedPaths,maxSteps:Math.min(num("SOFIA_MAX_STEPS",defaultPolicy.maxSteps),200),maxToolCallsPerStep:Math.min(num("SOFIA_MAX_TOOL_CALLS_PER_STEP",defaultPolicy.maxToolCallsPerStep),32),allowedHosts,browserAllowedHosts,capabilitySecret,permissions:defaultPolicy.permissions};
}

export function effectiveBrowserHostPolicy(policy: Pick<ExecutionPolicy, "browserAllowedHosts"> = defaultPolicy) {
  return describeHostPolicy(policy.browserAllowedHosts, isUnrestrictedHostList(policy.browserAllowedHosts));
}

export function effectiveNetworkHostPolicy(policy: Pick<ExecutionPolicy, "allowedHosts"> = defaultPolicy) {
  const unrestricted = policy.allowedHosts.some((host) => host === "*" || host === "any");
  if (unrestricted) return { mode: "any-public-host" as const, hosts: [] as string[] };
  if (policy.allowedHosts.length === 0) return { mode: "deny-unless-listed" as const, hosts: [] as string[] };
  return { mode: "allowlist" as const, hosts: [...policy.allowedHosts] };
}
export function assertSecurityConfiguration(policy:ExecutionPolicy):void{
 const production=process.env.NODE_ENV==="production"||process.env.SOFIA_ENV==="production";
 if(production&&policy.allowTools&&!policy.capabilitySecret)throw new Error("SOFIA_CAPABILITY_SECRET is required in production.");
 if(production&&!process.env.SOFIA_AUDIT_SECRET)throw new Error("SOFIA_AUDIT_SECRET is required in production for encrypted security audit persistence.");
 if(production&&policy.allowNetwork&&policy.allowedHosts.length===0)throw new Error("SOFIA_ALLOWED_HOSTS is required when unrestricted network tools are enabled in production; browser navigation uses the SSRF-resistant browser egress proxy.");
 if(production&&policy.allowShell && !ownerFullAccessEnabled()){
  if(process.env.SOFIA_SANDBOX_MODE!=="docker")throw new Error("Production shell execution requires SOFIA_SANDBOX_MODE=docker; process mode is not an OS sandbox.");
  if(!/^.+@sha256:[a-f0-9]{64}$/i.test(process.env.SOFIA_SANDBOX_IMAGE??""))throw new Error("Production shell execution requires SOFIA_SANDBOX_IMAGE pinned by an immutable sha256 digest.");
 }
}
export function assertSafeStep(policy:ExecutionPolicy,step:number):void{if(step>policy.maxSteps)throw new Error("Agent step limit exceeded");}
export function toolPermission(policy:ExecutionPolicy,name:string,effects:readonly ToolEffect[]):ToolPermission{
  const override=policy.permissions[name]??{};
  if(override.allow===false)return override;
  if(effects.includes("destructive")&&!policy.allowDestructive)return{allow:false};
  if(effects.includes("shell")&&!policy.allowShell)return{allow:false};
  if(effects.includes("write")&&!policy.allowFileWrite)return{allow:false};
  // Browser navigation is authorized by allowBrowser and the browser host
  // allowlist. SOFIA_ALLOW_NETWORK must not disable goto/open/observe.
  if(effects.includes("network")&&!policy.allowNetwork&&!name.startsWith("browser."))return{allow:false};
  if(effects.includes("browser")&&!policy.allowBrowser)return{allow:false};
  return override;
}
export function assertToolAllowed(policy:ExecutionPolicy,name:string,effects:readonly ToolEffect[]=[]):void{
  if(!policy.allowTools)throw new Error("Tool execution is disabled by policy.");
  if(toolPermission(policy,name,effects).allow===false)throw new Error(`Tool execution is disabled by policy: ${name}`);
}
export { riskRank };


/** Shared effect classification for both Brain and legacy execution paths. */
export function classifyToolEffects(name: string): ToolEffect[] {
  // Browser navigation is constrained by the run-scoped SSRF-resistant egress proxy,
  // which validates every destination and pins public DNS answers at connection time.
  // Keep browser authority separate from unrestricted network/shell capabilities.
  if (name === "browser.goto" || name === "browser.navigate") return ["browser", "read"];
  if (name === "browser.observe" || name === "browser.close") return ["read"];
  if (name.startsWith("browser.")) return ["browser"];
  if (name === "desktop.system.discover" || name === "desktop.workspace.list_files" ||
      name === "desktop.workspace.read_file" || name === "desktop.screen.capture") return ["read"];
  if (name === "desktop.workspace.write_file" || name === "workspace.write_file" ||
      name === "workspace.apply_patch") return ["write"];
  if (name === "desktop.process.run" || name === "terminal.run" || name === "runtime.script") return ["shell", "network"];
  if (name === "runtime.install") return ["shell"];
  if (name === "http.fetch") return ["network", "read"];
  if (name === "vault.list") return ["read"];
  if (name === "vault.save") return ["write"];
  if (name === "desktop.app.launch") return ["shell", "destructive"];
  if (name === "desktop.input.click" || name === "desktop.input.type_text" ||
      name === "desktop.input.press_key") return ["destructive"];
  if (name === "workspace.read_file" || name === "workspace.list_files" ||
      name === "workspace.search" || name === "git.diff") return ["read"];
  if (name === "project.verify") return ["shell"];
  if (name === "git.run") return ["read", "write", "shell", "network"];
  // Unknown registered tools are privileged until the operator explicitly declares effects.
  return ["destructive"];
}


/**
 * A registered tool may add effects, but it must not downgrade the effects implied
 * by Sofia's reserved tool namespaces. Custom tools outside those namespaces may
 * declare their own effects; undeclared custom tools remain destructive by default.
 */
export function effectiveToolEffects(name: string, declared?: readonly ToolEffect[]): ToolEffect[] {
  const inferred = classifyToolEffects(name);
  if (!declared) return inferred;
  const reserved = name.startsWith("browser.") || name.startsWith("desktop.") ||
    name.startsWith("workspace.") || name.startsWith("git.") ||
    name === "terminal.run" || name === "project.verify" || name === "http.fetch" ||
    name.startsWith("runtime.") || name.startsWith("vault.");
  return reserved ? [...new Set<ToolEffect>([...inferred, ...declared])] : [...declared];
}
