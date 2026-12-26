import { sanitizeInlineText } from "#shared/presentation/index.ts";

import {
  PREVIEW_MARKER_PREFIX,
  type PreviewMarkerPayload,
  validatePreviewUrl,
} from "./preview-contract.ts";

const PREVIEW_MARKER_RE =
  /<!--\s*automation-preview:v1\s+provider=([a-z][a-z0-9-]{1,39})\s+url=(https:\/\/[^\s<>"]+)\s+sha=([0-9a-f]{7,40})\s*-->/u;

export function formatPreviewMarker(payload: PreviewMarkerPayload): string {
  const provider = payload.provider.trim().toLowerCase();
  const url = payload.url.trim();
  const sha = payload.sha.trim().toLowerCase();
  return `${PREVIEW_MARKER_PREFIX} provider=${provider} url=${url} sha=${sha} -->`;
}

export function formatPreviewProjectKeyMarker(
  provider: string,
  projectName: string,
  previewAlias?: string | undefined,
): string {
  const safeProvider = provider.trim().toLowerCase();
  const safeProject = projectName.trim().toLowerCase();
  const safeAlias = (previewAlias ?? "").trim().toLowerCase();
  const key = safeAlias
    ? `${safeProvider}/${safeProject}/${safeAlias}`
    : `${safeProvider}/${safeProject}`;
  return `<!-- automation-preview-key:${key} -->`;
}

export function parsePreviewMarker(
  body: string,
  allowedHostSuffixes: readonly string[],
  minHostnameLabels = 3,
): PreviewMarkerPayload | null {
  const match = PREVIEW_MARKER_RE.exec(String(body ?? ""));
  if (!match) return null;
  const provider = match[1] ?? "";
  const rawUrl = match[2] ?? "";
  const sha = match[3] ?? "";
  const urlCheck = validatePreviewUrl(rawUrl, allowedHostSuffixes, minHostnameLabels);
  if (!urlCheck.ok) return null;
  return { provider, url: urlCheck.url, sha };
}

export function renderPreviewComment(options: {
  readonly provider: string;
  readonly url: string;
  readonly sha: string;
  readonly projectName: string;
  readonly previewAlias?: string | undefined;
  readonly deploymentId?: string | undefined;
  readonly runUrl?: string | undefined;
}): string {
  const safeProvider = sanitizeInlineText(options.provider);
  const safeProject = sanitizeInlineText(options.projectName);
  const safeAlias = sanitizeInlineText(options.previewAlias ?? "");
  const safeSha = sanitizeInlineText(options.sha.slice(0, 12));
  const safeDeploymentId = sanitizeInlineText(options.deploymentId ?? "");
  const safeRunUrl = sanitizeInlineText(options.runUrl ?? "");
  const marker = formatPreviewMarker({
    provider: options.provider,
    url: options.url,
    sha: options.sha,
  });
  const projectKeyMarker = formatPreviewProjectKeyMarker(
    options.provider,
    options.projectName,
    options.previewAlias,
  );

  const lines = [
    marker,
    projectKeyMarker,
    "### Interactive Preview Ready",
    "",
    `- **Preview URL:** ${options.url}`,
    `- **Provider:** \`${safeProvider}\``,
    `- **Project:** \`${safeProject}\``,
  ];
  if (safeAlias !== "") {
    lines.push(`- **Alias:** \`${safeAlias}\``);
  }
  lines.push(`- **Commit:** \`${safeSha}\``);
  if (safeDeploymentId !== "") {
    lines.push(`- **Version ID:** \`${safeDeploymentId}\``);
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
