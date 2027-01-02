import { loadOwnerPrincipals } from "../security/owner-access.js";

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

/**
 * Computer control must use the same explicit owner identity source as the
 * rest of Sofia. General Telegram/Discord allowlists are never owner grants.
 */
export function ownerPrincipalsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return loadOwnerPrincipals(env);
}
