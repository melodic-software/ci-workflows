import { sanitizeInlineText, stripBiDiControlChars } from "#shared/presentation/index.ts";

export const PREVIEW_MARKER_PREFIX = "<!-- automation-preview:v1";
export const PREVIEW_RESULT_SCHEMA_VERSION = 1 as const;

const PROVIDER_SLUG_RE = /^[a-z][a-z0-9-]{1,39}$/u;
const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const PREVIEW_MARKER_RE =
  /<!--\s*automation-preview:v1\s+provider=([a-z][a-z0-9-]{1,39})\s+url=(https:\/\/[^\s<>"]+)\s+sha=([0-9a-f]{7,40})\s*-->/u;

export type PreviewDeployOutcome = "deployed" | "skipped-unconfigured" | "failed";

export interface PreviewDeployRawInput {
  readonly provider?: string | undefined;
  readonly projectName?: string | undefined;
  readonly buildDir?: string | undefined;
  readonly prNumber?: string | number | undefined;
  readonly commitSha?: string | undefined;
  readonly branchName?: string | undefined;
}

export interface PreviewDeployPlan {
  readonly provider: string;
  readonly projectName: string;
  readonly buildDir: string;
  readonly prNumber: number | null;
  readonly commitSha: string;
  readonly branchName: string;
}

export interface PreviewDeployValidationResult {
  readonly ok: boolean;
  readonly plan: PreviewDeployPlan | null;
  readonly errors: readonly string[];
}

export interface PreviewMarkerPayload {
  readonly provider: string;
  readonly url: string;
  readonly sha: string;
}

export interface PreviewDeploymentRecord {
  readonly schema_version: typeof PREVIEW_RESULT_SCHEMA_VERSION;
  readonly outcome: PreviewDeployOutcome;
  readonly provider: string;
  readonly project_name: string;
  readonly preview_url: string;
  readonly deployment_id: string;
  readonly commit_sha: string;
  readonly pr_number: number | null;
  readonly marker: string;
  readonly reason: string;
}

function normalizeRelativeDir(raw: string): { readonly ok: boolean; readonly value: string } {
  const trimmed = stripBiDiControlChars(raw).trim().replaceAll("\\", "/");
  if (
    trimmed === "" ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/u.test(trimmed) ||
    /[\0\r\n]/u.test(trimmed)
  ) {
    return { ok: false, value: "" };
  }
  const cleaned = trimmed.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned === "" || cleaned === ".") {
    return { ok: false, value: "" };
  }
  const segments = cleaned.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
    return { ok: false, value: "" };
  }
  return { ok: true, value: cleaned };
}

function parseOptionalPrNumber(raw: string | number | undefined): {
  readonly ok: boolean;
  readonly value: number | null;
} {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  const text = String(raw).trim();
  if (text === "") return { ok: true, value: null };
  if (!/^[1-9][0-9]{0,9}$/u.test(text)) return { ok: false, value: null };
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { ok: true, value: parsed }
    : { ok: false, value: null };
}

function normalizeSlugField(raw: string | undefined, fallback = ""): string {
  return stripBiDiControlChars(raw ?? fallback)
    .trim()
    .toLowerCase();
}

function resolveBranchName(
  rawBranch: string | undefined,
  prNumber: number | null,
): { readonly value: string; readonly error: string | null } {
  const cleaned = stripBiDiControlChars(rawBranch ?? "").trim();
  const baseName = cleaned || (prNumber === null ? "preview" : `pr-${prNumber}`);
  const normalized =
    baseName === "preview" || baseName.startsWith("preview-") || baseName.startsWith("pr-")
      ? baseName
      : `preview-${baseName}`;
  if (!BRANCH_NAME_RE.test(normalized) || normalized.includes("..")) {
    return {
      value: normalized,
      error: `branch-name "${normalized}" is not a valid git branch identifier`,
    };
  }
  return { value: normalized, error: null };
}

export function validatePreviewInput(input: PreviewDeployRawInput): PreviewDeployValidationResult {
  const errors: string[] = [];
  const provider = normalizeSlugField(input.provider, "cloudflare-pages");
  if (!PROVIDER_SLUG_RE.test(provider)) {
    errors.push(`provider "${provider}" must be a lower-case kebab slug`);
  }

  const projectName = normalizeSlugField(input.projectName);
  if (!PROJECT_NAME_RE.test(projectName)) {
    errors.push(`project-name "${projectName}" must match [a-z0-9][a-z0-9-]{0,62}`);
  }

  const dirCheck = normalizeRelativeDir(input.buildDir ?? "dist");
  if (!dirCheck.ok) {
    errors.push(`build-dir "${input.buildDir ?? ""}" must be a safe relative directory path`);
  }

  const prCheck = parseOptionalPrNumber(input.prNumber);
  if (!prCheck.ok) {
    errors.push(`pr-number "${String(input.prNumber ?? "")}" must be a positive integer`);
  }

  const commitSha = normalizeSlugField(input.commitSha);
  if (!COMMIT_SHA_RE.test(commitSha)) {
    errors.push("commit-sha must be a 40-character hexadecimal git commit SHA");
  }

  const branchCheck = resolveBranchName(input.branchName, prCheck.value);
  if (branchCheck.error !== null) {
    errors.push(branchCheck.error);
  }

  if (errors.length > 0) {
    return { ok: false, plan: null, errors };
  }

  return {
    ok: true,
    plan: {
      provider,
      projectName,
      buildDir: dirCheck.value,
      prNumber: prCheck.value,
      commitSha,
      branchName: branchCheck.value,
    },
    errors: [],
  };
}

export function validatePreviewUrl(
  rawUrl: string,
  allowedHostSuffixes: readonly string[],
): { readonly ok: boolean; readonly url: string; readonly error: string } {
  const cleaned = stripBiDiControlChars(rawUrl).trim();
  if (cleaned === "" || /[\s<>"']/u.test(cleaned)) {
    return { ok: false, url: "", error: "preview URL must not contain whitespace or HTML chars" };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { ok: false, url: "", error: `preview URL "${cleaned}" is not a valid URL` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, url: "", error: "preview URL must use https:" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, url: "", error: "preview URL must not contain embedded credentials" };
  }
  const host = parsed.hostname.toLowerCase();
  const matchesSuffix = allowedHostSuffixes.some((suffix) => {
    const normalized = suffix.toLowerCase();
    return normalized.startsWith(".")
      ? host.endsWith(normalized) && host.length > normalized.length
      : host === normalized;
  });
  if (!matchesSuffix) {
    return {
      ok: false,
      url: "",
      error: `preview URL host "${host}" is outside allowed host suffixes (${allowedHostSuffixes.join(", ")})`,
    };
  }
  return { ok: true, url: parsed.toString(), error: "" };
}

export function formatPreviewMarker(payload: PreviewMarkerPayload): string {
  const provider = payload.provider.trim().toLowerCase();
  const url = payload.url.trim();
  const sha = payload.sha.trim().toLowerCase();
  return `${PREVIEW_MARKER_PREFIX} provider=${provider} url=${url} sha=${sha} -->`;
}

export function formatPreviewProjectKeyMarker(provider: string, projectName: string): string {
  const safeProvider = provider.trim().toLowerCase();
  const safeProject = projectName.trim().toLowerCase();
  return `<!-- automation-preview-key:${safeProvider}/${safeProject} -->`;
}

export function parsePreviewMarker(
  body: string,
  allowedHostSuffixes: readonly string[],
): PreviewMarkerPayload | null {
  const match = PREVIEW_MARKER_RE.exec(String(body ?? ""));
  if (!match) return null;
  const provider = match[1] ?? "";
  const rawUrl = match[2] ?? "";
  const sha = match[3] ?? "";
  const urlCheck = validatePreviewUrl(rawUrl, allowedHostSuffixes);
  if (!urlCheck.ok) return null;
  return { provider, url: urlCheck.url, sha };
}

export function renderPreviewPrComment(options: {
  readonly provider: string;
  readonly url: string;
  readonly sha: string;
  readonly projectName: string;
  readonly deploymentId?: string | undefined;
  readonly runUrl?: string | undefined;
}): string {
  const safeProvider = sanitizeInlineText(options.provider);
  const safeProject = sanitizeInlineText(options.projectName);
  const safeSha = sanitizeInlineText(options.sha.slice(0, 12));
  const safeDeploymentId = sanitizeInlineText(options.deploymentId ?? "");
  const safeRunUrl = sanitizeInlineText(options.runUrl ?? "");
  const marker = formatPreviewMarker({
    provider: options.provider,
    url: options.url,
    sha: options.sha,
  });
  const projectKeyMarker = formatPreviewProjectKeyMarker(options.provider, options.projectName);

  const lines = [
    marker,
    projectKeyMarker,
    "### Interactive Preview Ready",
    "",
    `- **Preview URL:** ${options.url}`,
    `- **Provider:** \`${safeProvider}\``,
    `- **Project:** \`${safeProject}\``,
    `- **Commit:** \`${safeSha}\``,
  ];
  if (safeDeploymentId !== "") {
    lines.push(`- **Deployment ID:** \`${safeDeploymentId}\``);
  }
  if (safeRunUrl !== "") {
    lines.push(`- **Workflow Run:** ${safeRunUrl}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderUnconfiguredSummary(options: {
  readonly provider: string;
  readonly missingCredentials: readonly string[];
}): string {
  const safeProvider = sanitizeInlineText(options.provider);
  const missingList = options.missingCredentials
    .map((key) => `\`${sanitizeInlineText(key)}\``)
    .join(", ");
  return [
    "### Preview Deploy Skipped (Unconfigured)",
    "",
    `- **Outcome:** \`skipped-unconfigured\``,
    `- **Provider:** \`${safeProvider}\``,
    `- **Missing Secrets:** ${missingList || "none"}`,
    "",
    "Configure the required secrets on the calling repository or environment to enable interactive previews. Skipping cleanly ($0, non-blocking).",
    "",
  ].join("\n");
}
