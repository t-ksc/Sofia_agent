import type { ExecutionPlan, TaskUnderstanding } from "./types.js";

const CODING_CAPABILITY = /cod|file-write|implement|software|repository|refactor/i;
const CODING_TOOL = /^(?:workspace\.(?:write_file|apply_patch)|project\.verify|git\.|terminal\.run|desktop\.workspace\.write_file)/;
const CODING_TASK = /\b(implement|refactor|typecheck|unit tests?|pull request|code change|coding|write a function|fix the bug)\b/i;
const BROWSER_TASK = /\b(browser|google|search|website|weather|open http|click|navigate)\b/i;

export function isCodingTask(
  task: string,
  understanding?: TaskUnderstanding,
  plan?: ExecutionPlan,
): boolean {
  if (BROWSER_TASK.test(task) && !(understanding?.requiredCapabilities ?? []).some((item) => CODING_CAPABILITY.test(item))) {
    const tools = [
      ...(understanding?.requiredTools ?? []),
      ...(plan?.steps.map((step) => step.call.tool) ?? []),
    ];
    if (tools.length > 0 && tools.every((tool) => tool.startsWith("browser.") || tool.startsWith("workspace.read") || tool.startsWith("workspace.list"))) {
      return false;
    }
    if ((understanding?.requiredCapabilities ?? []).includes("browser")) return false;
  }
  if ((understanding?.requiredCapabilities ?? []).some((item) => CODING_CAPABILITY.test(item))) return true;
  if ((understanding?.requiredTools ?? []).some((tool) => CODING_TOOL.test(tool))) return true;
  if (plan?.steps.some((step) => CODING_TOOL.test(step.call.tool) && step.call.tool !== "project.verify")) return true;
  return CODING_TASK.test(task);
}

export function isProjectVerificationTool(tool: string): boolean {
  return tool === "project.verify";
}
