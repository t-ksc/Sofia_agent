const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;

export const DISCORD_DEFAULT_COMMAND_NAME = "run";
export const DISCORD_TASK_OPTION_NAME = "task";
export const DISCORD_COMMAND_PREFIX = "/run";
export const DISCORD_ADDITIONAL_COMMAND_NAMES = [
  "status",
  "cancel",
  "resume",
  "approve",
  "deny",
  "join",
  "leave",
  "schedules",
  "unschedule",
  "pause",
  "unpause",
  "monitors",
  "stop",
  "takeover",
  "live",
  "guide",
] as const;

export interface DiscordSlashCommandOption {
  name?: string;
  type?: number;
  value?: unknown;
}

export function isDiscordSlashCommandName(name: string): boolean {
  return COMMAND_NAME.test(name);
}

export function discordSlashCommandNames(
  commandName = DISCORD_DEFAULT_COMMAND_NAME,
  additionalCommandNames: readonly string[] = DISCORD_ADDITIONAL_COMMAND_NAMES,
): string[] {
  return [...new Set([commandName, ...additionalCommandNames])];
}

function optionNameForCommand(incomingCommand: string, commandName: string, taskOptionName: string): string | undefined {
  if (incomingCommand === commandName || incomingCommand === "live" || incomingCommand === "guide") return taskOptionName;
  if (incomingCommand === "approve" || incomingCommand === "deny") return "approval_id";
  if (incomingCommand === "join" || incomingCommand === "leave" || incomingCommand === "stop" || incomingCommand === "takeover") {
    return "";
  }
  if (incomingCommand === "unschedule" || incomingCommand === "pause" || incomingCommand === "unpause") return "schedule_id";
  if (incomingCommand === "schedules" || incomingCommand === "monitors") return undefined;
  return "job_id";
}

/** Convert a verified slash command into the same text the shared Discord handler already understands. */
export function discordSlashCommandContent(input: {
  incomingCommand: string;
  commandName?: string;
  commandPrefix?: string;
  taskOptionName?: string;
  options?: DiscordSlashCommandOption[];
}): string {
  const commandName = input.commandName ?? DISCORD_DEFAULT_COMMAND_NAME;
  const commandPrefix = input.commandPrefix ?? DISCORD_COMMAND_PREFIX;
  const taskOptionName = input.taskOptionName ?? DISCORD_TASK_OPTION_NAME;
  const optionName = optionNameForCommand(input.incomingCommand, commandName, taskOptionName);
  const optionValue = optionName
    ? input.options?.find((option) => option.name === optionName)?.value
    : undefined;
  const argument = typeof optionValue === "string" ? optionValue : "";
  if (input.incomingCommand === commandName) {
    return argument ? `${commandPrefix} ${argument}` : commandPrefix;
  }
  return argument ? `/${input.incomingCommand} ${argument}` : `/${input.incomingCommand}`;
}
