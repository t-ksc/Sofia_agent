const SECRET_ENV_NAME = /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|AUTH|VAULT)/i;

/** Remove live environment secret values from text that may be shown in chat. */
export function redactEnvSecrets(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let result = value;
  const secrets = Object.entries(env)
    .filter(([name, secret]) => typeof secret === "string" && secret.length >= 8 && SECRET_ENV_NAME.test(name))
    .map(([, secret]) => secret as string)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

export function redactEnvSecretsDeep(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  if (typeof value === "string") return redactEnvSecrets(value, env);
  if (Array.isArray(value)) return value.map((item) => redactEnvSecretsDeep(item, env));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactEnvSecretsDeep(item, env);
    }
    return result;
  }
  return value;
}
