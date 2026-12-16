/**
 * Recursive secret scrubbing for all `web-ui` JSON, SSE, transcript, log, and run-result responses.
 * Zero external dependencies. Redacts known secret value prefixes and sensitive credential keys
 * while preserving numeric token usage telemetry (`inputTokens`, `tokenUsage`, `tokenSource`, etc.).
 */

export const REDACTED_VALUE = "[REDACTED]";
const MAX_SCRUB_DEPTH = 32;

const TEXT_SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:gh[pousr]_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,})\b/gu,
    REDACTED_VALUE,
  ],
  [
    /(\bBearer(?:[ \t]|\\[tr])+)[A-Za-z0-9._~+/=-]{4,}/giu,
    `$1${REDACTED_VALUE}`,
  ],
  [/(\bBasic(?:[ \t]|\\[tr])+)[A-Za-z0-9+/=]{4,}/giu, `$1${REDACTED_VALUE}`],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{6,}\b/gu, REDACTED_VALUE],
  [/\bAIza[0-9A-Za-z_-]{12,}\b/gu, REDACTED_VALUE],
  [/\bAKIA[0-9A-Z]{12,}\b/gu, REDACTED_VALUE],
  [/(\bx-access-token:\s*)[^\s"'\\@]+/giu, `$1${REDACTED_VALUE}`],
  [
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*/gu,
    REDACTED_VALUE,
  ],
  [/\bya29\.[A-Za-z0-9._-]{12,}/gu, REDACTED_VALUE],
  [/\bx(?:ox[abeoprs]|app)-[A-Za-z0-9-]{10,}/gu, REDACTED_VALUE],
  [
    /([a-z][a-z0-9+.-]*:\/\/[^:\s/@"']+:)[^\s/@"']+@/giu,
    `$1${REDACTED_VALUE}@`,
  ],
];

const EXACT_SENSITIVE_KEYS = new Set([
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "oauthtoken",
  "githubtoken",
  "ghtoken",
  "sessiontoken",
  "apitoken",
  "bottoken",
  "xconsoletoken",
  "secret",
  "secrets",
  "clientsecret",
  "appsecret",
  "webhooksecret",
  "signingsecret",
  "secretkey",
  "secretvalue",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "authorization",
  "proxyauthorization",
  "authheader",
  "apikey",
  "xapikey",
  "privatekey",
  "signingkey",
  "encryptionkey",
  "masterkey",
  "accesskey",
  "secretaccesskey",
  "credentials",
  "credentialvalue",
  "credentialsecret",
  "authcredential",
  "cookie",
  "setcookie",
]);

function normalizeKeyName(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");
}

/**
 * Determine whether an object property name denotes a secret or credential value.
 */
export function isSensitiveKey(key: string): boolean {
  const norm = normalizeKeyName(key);
  if (!norm) return false;
  if (EXACT_SENSITIVE_KEYS.has(norm)) return true;
  if (
    norm === "credentialsecretname" ||
    norm === "credentialref" ||
    norm === "tokensource" ||
    norm === "tokenusage"
  ) {
    return false;
  }
  if (
    norm.endsWith("password") ||
    norm.endsWith("passphrase") ||
    norm.endsWith("secret") ||
    norm.endsWith("apikey") ||
    norm.endsWith("privatekey") ||
    norm.endsWith("credentialvalue")
  ) {
    return true;
  }
  return false;
}

/**
 * Redact known secret patterns inside arbitrary text.
 */
export function scrubSecretText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_SECRET_PATTERNS) {
    out = out.replaceAll(pattern, replacement);
  }
  return out;
}

function scrubNode(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSecretText(value);
  if (typeof value !== "object") return value;
  if (depth >= MAX_SCRUB_DEPTH) return REDACTED_VALUE;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubNode(item, seen, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [rawKey, rawVal] of Object.entries(value)) {
      const scrubbedKey = scrubSecretText(rawKey);
      const safeKey =
        scrubbedKey !== rawKey ? `${REDACTED_VALUE}` : scrubbedKey;
      if (isSensitiveKey(rawKey)) {
        out[safeKey] =
          rawVal === null || rawVal === undefined ? rawVal : REDACTED_VALUE;
      } else {
        out[safeKey] = scrubNode(rawVal, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively scrub secret values and sensitive credential keys from any JSON-compatible value.
 */
export function scrubSecrets<T>(value: T): T {
  return scrubNode(value, new WeakSet<object>(), 0) as T;
}
