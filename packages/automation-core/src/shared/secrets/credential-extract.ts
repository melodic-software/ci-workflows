import {
  type AgentCredential,
  type AuthMode,
  isPlainObject,
  type SecretProvider,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

const NON_SECRET_METADATA_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "authMode",
  "envVar",
  "secretName",
  "tokenType",
  "scheme",
  "expiresAt",
  "issuedAt",
  "issuer",
  "audience",
  "scope",
  "region",
  "keyId",
  "headerName",
  "type",
  "kind",
  "auth_mode",
  "last_refresh",
]);

const AUTH_PREFIX_PATTERN = /^(?:Bearer|Basic|Token)\s+(.+)$/iu;

function addTokenVariants(target: Set<string>, raw: string, minimumLength: number): void {
  const trimmed = raw.trim();
  if (trimmed.length < minimumLength) {
    return;
  }
  target.add(trimmed);
  const prefixed = AUTH_PREFIX_PATTERN.exec(trimmed);
  if (prefixed?.[1] !== undefined) {
    const bare = prefixed[1].trim();
    if (bare.length >= minimumLength) {
      target.add(bare);
    }
  }
}

function walkSecretValue(
  value: unknown,
  seen: WeakSet<object>,
  target: Set<string>,
  minimumLength: number,
  skippedKeys?: ReadonlySet<string>,
): void {
  if (typeof value === "string") {
    addTokenVariants(target, value, minimumLength);
    return;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      walkSecretValue(item, seen, target, minimumLength, skippedKeys);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (skippedKeys?.has(key)) {
      continue;
    }
    walkSecretValue(entry, seen, target, minimumLength, skippedKeys);
  }
}

function collectJsonDocumentSecrets(raw: string, seen: WeakSet<object>, target: Set<string>): void {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      walkSecretValue(parsed, seen, target, 4, NON_SECRET_METADATA_KEYS);
    }
  } catch {
    return;
  }
}

export function collectSecretValues(credential: AgentCredential | unknown): readonly string[] {
  if (typeof credential !== "object" || credential === null) {
    return Object.freeze([]);
  }
  const collected = new Set<string>();
  const seen = new WeakSet<object>();
  seen.add(credential);

  const record = credential as Record<string, unknown>;
  if (typeof record.value === "string") {
    addTokenVariants(collected, record.value, 1);
    collectJsonDocumentSecrets(record.value, seen, collected);
  }
  walkSecretValue(record.extraEnv, seen, collected, 1);
  walkSecretValue(record.headers, seen, collected, 1);
  walkSecretValue(record.metadata, seen, collected, 4, NON_SECRET_METADATA_KEYS);

  return Object.freeze([...collected].sort((left, right) => right.length - left.length));
}

function toStringRecord(input: unknown): Readonly<Record<string, string>> | undefined {
  if (!isPlainObject(input)) {
    return undefined;
  }
  const output: Record<string, string> = {};
  for (const [key, val] of Object.entries(input)) {
    if (typeof val === "string" && key.trim() !== "") {
      output[key] = val;
    }
  }
  return Object.keys(output).length > 0 ? Object.freeze(output) : undefined;
}

function extractRecordString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return "";
}

function unwrapVaultPayload(parsed: unknown): Record<string, unknown> {
  if (!isPlainObject(parsed)) {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "secret payload must be a string or JSON object",
    );
  }
  if (!isPlainObject(parsed.data)) {
    return parsed;
  }
  return isPlainObject(parsed.data.data) ? parsed.data.data : parsed.data;
}

export function parseStructuredAgentCredential(
  raw: string,
  defaults: {
    readonly provider: SecretProvider;
    readonly authMode: AuthMode;
    readonly envVar: string;
    readonly secretName: string;
    readonly preserveJsonDocument?: boolean | undefined;
  },
): AgentCredential {
  const trimmed = raw.trim();
  if (trimmed === "" && defaults.authMode !== "self-hosted-none") {
    throw new SecurityGuardError(
      "SECRET_MISSING",
      `credential "${defaults.secretName}" resolved to an empty value`,
    );
  }
  if (!trimmed.startsWith("{")) {
    return Object.freeze({
      provider: defaults.provider,
      authMode: defaults.authMode,
      envVar: defaults.envVar,
      secretName: defaults.secretName,
      value: trimmed,
    });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      `credential "${defaults.secretName}" JSON payload is malformed`,
    );
  }
  const obj = unwrapVaultPayload(parsedJson);
  if (defaults.preserveJsonDocument) {
    return Object.freeze({
      provider: defaults.provider,
      authMode: defaults.authMode,
      envVar: defaults.envVar,
      secretName: defaults.secretName,
      value: JSON.stringify(obj),
    });
  }
  const tokenValue = extractRecordString(obj, [
    "value",
    "token",
    "apiKey",
    "accessToken",
    "secret",
  ]);
  const extraEnv = toStringRecord(obj.extraEnv);
  const headers = toStringRecord(obj.headers);
  const hasAuxiliary = extraEnv !== undefined || headers !== undefined;
  if (tokenValue === "" && !hasAuxiliary && defaults.authMode !== "self-hosted-none") {
    throw new SecurityGuardError(
      "SECRET_MISSING",
      `structured credential "${defaults.secretName}" contained no secret value`,
    );
  }
  const envVar = extractRecordString(obj, ["envVar"]) || defaults.envVar;
  const secretName = extractRecordString(obj, ["secretName"]) || defaults.secretName;
  const metadata = isPlainObject(obj.metadata) ? Object.freeze({ ...obj.metadata }) : undefined;

  return Object.freeze({
    provider: defaults.provider,
    authMode: defaults.authMode,
    envVar,
    secretName,
    value: tokenValue,
    ...(extraEnv === undefined ? {} : { extraEnv }),
    ...(headers === undefined ? {} : { headers }),
    ...(metadata === undefined ? {} : { metadata }),
  });
}
