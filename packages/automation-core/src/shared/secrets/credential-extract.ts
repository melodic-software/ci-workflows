/**
 * Recursive structured credential extraction and JSON/plaintext secret parsing
 * so Zone 3 secret scrubbing masks every nested credential field.
 */

import {
  type AgentCredential,
  type AuthMode,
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
]);

const AUTH_PREFIX_PATTERN = /^(?:Bearer|Basic|Token)\s+(.+)$/iu;

function addTokenVariants(
  target: Set<string>,
  raw: string,
  minimumLength: number,
): void {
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
      walkSecretValue(item, seen, target, minimumLength);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (NON_SECRET_METADATA_KEYS.has(key)) {
      continue;
    }
    walkSecretValue(entry, seen, target, minimumLength);
  }
}

/**
 * Recursively collects all sensitive secret string values from a structured `AgentCredential`
 * (including nested `extraEnv`, `headers`, `metadata`, arrays, and Bearer-stripped token variants).
 */
export function collectSecretValues(
  credential: AgentCredential | unknown,
): readonly string[] {
  if (typeof credential !== "object" || credential === null) {
    return Object.freeze([]);
  }
  const collected = new Set<string>();
  const seen = new WeakSet<object>();
  seen.add(credential);

  const record = credential as Record<string, unknown>;
  if (typeof record.value === "string") {
    addTokenVariants(collected, record.value, 1);
  }
  if (record.extraEnv !== undefined) {
    walkSecretValue(record.extraEnv, seen, collected, 1);
  }
  if (record.headers !== undefined) {
    walkSecretValue(record.headers, seen, collected, 1);
  }
  if (record.metadata !== undefined) {
    walkSecretValue(record.metadata, seen, collected, 4);
  }

  return Object.freeze(
    [...collected].sort((left, right) => right.length - left.length),
  );
}

function toStringRecord(
  input: unknown,
): Readonly<Record<string, string>> | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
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

function extractRecordString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return "";
}

function unwrapVaultPayload(parsed: unknown): Record<string, unknown> {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SecurityGuardError(
      "SECRET_INVALID",
      "secret payload must be a string or JSON object",
    );
  }
  const top = parsed as Record<string, unknown>;
  if (
    typeof top.data === "object" &&
    top.data !== null &&
    !Array.isArray(top.data)
  ) {
    const inner = top.data as Record<string, unknown>;
    if (
      typeof inner.data === "object" &&
      inner.data !== null &&
      !Array.isArray(inner.data)
    ) {
      return inner.data as Record<string, unknown>;
    }
    return inner;
  }
  return top;
}

/**
 * Parses either a raw plaintext secret string or a structured JSON credential payload into
 * a normalized, deeply immutable `AgentCredential`.
 */
export function parseStructuredAgentCredential(
  raw: string,
  defaults: {
    readonly provider: SecretProvider;
    readonly authMode: AuthMode;
    readonly envVar: string;
    readonly secretName: string;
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
  if (
    tokenValue === "" &&
    !hasAuxiliary &&
    defaults.authMode !== "self-hosted-none"
  ) {
    throw new SecurityGuardError(
      "SECRET_MISSING",
      `structured credential "${defaults.secretName}" contained no secret value`,
    );
  }
  const envVar = extractRecordString(obj, ["envVar"]) || defaults.envVar;
  const secretName =
    extractRecordString(obj, ["secretName"]) || defaults.secretName;
  const metadata =
    typeof obj.metadata === "object" &&
    obj.metadata !== null &&
    !Array.isArray(obj.metadata)
      ? Object.freeze({ ...(obj.metadata as Record<string, unknown>) })
      : undefined;

  return Object.freeze({
    provider: defaults.provider,
    authMode: defaults.authMode,
    envVar,
    secretName,
    value: tokenValue,
    ...(extraEnv !== undefined ? { extraEnv } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  });
}
