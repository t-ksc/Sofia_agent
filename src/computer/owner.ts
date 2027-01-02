export class ComputerOwnerGate {
  private readonly owners = new Set<string>();

  constructor(principals: Iterable<string> = []) {
    for (const principal of principals) this.add(principal);
  }

  add(principalId: string): void {
    const trimmed = principalId.trim();
    if (trimmed) this.owners.add(trimmed);
  }

  isOwner(principalId: string | undefined): boolean {
    if (!principalId?.trim()) return false;
    return this.owners.has(principalId.trim());
  }

  assertOwner(principalId: string | undefined, action = "desktop or input control"): void {
    if (!this.isOwner(principalId)) {
      throw new ComputerOwnerError("Only the owner can use " + action + ".");
    }
  }

  list(): string[] {
    return [...this.owners];
  }
}

export class ComputerOwnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputerOwnerError";
  }
}

export function ownerPrincipalsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.SOFIA_BROWSER_OWNER_PRINCIPALS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const ownerIds = (env.SOFIA_OWNER_PRINCIPALS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const discordOwners = (env.SOFIA_OWNER_DISCORD_USER_IDS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const discord = (discordOwners.length > 0 ? discordOwners : (env.DISCORD_ALLOWED_USER_IDS ?? "").split(",").map((value) => value.trim()).filter(Boolean))
    .map((id) => id.startsWith("discord:") ? id : "discord:" + id);
  return [...new Set([...extra, ...ownerIds, ...discord])];
}
