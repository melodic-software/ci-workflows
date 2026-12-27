export class Incomplete extends Error {}

export function allowed(value: unknown, vocabulary: readonly string[]): string {
  return typeof value === "string" && vocabulary.includes(value) ? value : "";
}

export function identifier(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Incomplete("invalid-id");
  return value;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Incomplete("invalid-record");
  return value as Record<string, unknown>;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Incomplete("invalid-array");
  return value;
}

const repositoryPattern = /^[a-z0-9.-]+\/[a-z0-9._-]{1,100}$/iu;
const tokenPattern =
  /(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-[a-z0-9]{16}|AKIA[A-Z0-9]{16}|[a-z0-9]{32})/iu;

export function repositoryName(value: unknown, owner: string): string {
  if (
    typeof value !== "string" ||
    !repositoryPattern.test(value) ||
    tokenPattern.test(value) ||
    value.includes("--") ||
    /\/\.{1,2}$/u.test(value) ||
    value.split("/")[0]?.toLowerCase() !== owner.toLowerCase()
  )
    throw new Incomplete("invalid-repository");
  return value;
}

const createdDate = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\dZ$/u;
const secretTypes = [
  "github_personal_access_token",
  "github_fine_grained_personal_access_token",
  "github_oauth_access_token",
  "github_app_installation_access_token",
  "aws_access_key_id",
  "aws_secret_access_key",
  "azure_storage_account_key",
  "google_api_key",
  "npm_access_token",
  "slack_bot_token",
  "private_key",
];

export function secretMetadata(alert: Record<string, unknown>): string {
  const kind = allowed(alert.secret_type, secretTypes);
  const validity = allowed(alert.validity, ["active", "inactive", "unknown"]);
  const date = typeof alert.created_at === "string" ? createdDate.exec(alert.created_at)?.[1] : "";
  return [kind ? `\x60${kind}\x60` : "", validity, date].filter(Boolean).join(" · ");
}
