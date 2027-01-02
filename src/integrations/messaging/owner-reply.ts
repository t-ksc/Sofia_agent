export interface OwnerReplyWaiter {
  waitForOwnerText(input: { principalId?: string; prompt: string; runId?: string }): Promise<string>;
}

let waiter: OwnerReplyWaiter | undefined;
const pendingSecrets = new Map<string, string>();

export function setOwnerReplyWaiter(next: OwnerReplyWaiter | undefined): void {
  waiter = next;
}

export async function waitForOwnerText(input: { principalId?: string; prompt: string; runId?: string }): Promise<string> {
  if (!waiter) throw new Error("Owner chat reply is unavailable on this host.");
  return waiter.waitForOwnerText(input);
}

export function rememberOwnerSecret(principalId: string, value: string): void {
  pendingSecrets.set(principalId, value);
}

export function takeOwnerSecret(principalId: string): string | undefined {
  const value = pendingSecrets.get(principalId);
  pendingSecrets.delete(principalId);
  return value;
}
