import {
  escapeMarkdownTableCell,
  formatShortSha,
  sanitizeInlineText,
  sanitizeLinkUrl,
} from "#shared/presentation/index.ts";

import {
  PREVIEW_MARKER_PREFIX,
  type PreviewDeployPlan,
  type PreviewMarkerPayload,
  trimEdgeHyphens,
} from "./preview-contract.ts";
import { DEFAULT_PREVIEW_LIFECYCLE, type PreviewLifecycle } from "./preview-providers.ts";
import type { PreviewAddressState } from "./preview-retention.ts";
import { PREVIEW_TARGET_KINDS, type PreviewTargetKind } from "./preview-target.ts";
import { validatePreviewUrl } from "./preview-url.ts";

export const PREVIEW_LIFECYCLE_RETENTION_NOTES: Readonly<Record<PreviewLifecycle, string>> =
  Object.freeze({
    ephemeral: "temporary: can be deleted after its issue or pull request closes",
    persistent: "permanent 100% production deployment",
  });

const PREVIEW_ARTIFACT_NAME_PREFIX = "preview-";
const PROJECT_ALIAS_SEPARATOR = ".";
const UNSAFE_ARTIFACT_NAME_CHARS_RE = /[^a-z0-9-]+/gu;
const MAX_TITLE_CHARS = 80;

const PREVIEW_MARKER_RE =
  /<!--\s*automation-preview:v1\s+provider=([a-z][a-z0-9-]{1,39})\s+url=(https:\/\/[^\s<>"]+)\s+sha=([0-9a-f]{7,40})(?:\s+lifecycle=(ephemeral|persistent))?\s*-->/u;

function codeCell(value: string): string {
  const safe = escapeMarkdownTableCell(value).replaceAll("`", "'");
  return safe === "" ? "" : `\`${safe}\``;
}

export function formatPreviewMarker(
  payload: Omit<PreviewMarkerPayload, "lifecycle"> & {
    readonly lifecycle?: PreviewLifecycle | undefined;
  },
): string {
  const provider = payload.provider.trim().toLowerCase();
  const url = payload.url.trim();
  const sha = payload.sha.trim().toLowerCase();
  const lifecycle = payload.lifecycle ?? DEFAULT_PREVIEW_LIFECYCLE;
  return `${PREVIEW_MARKER_PREFIX} provider=${provider} url=${url} sha=${sha} lifecycle=${lifecycle} -->`;
}

export function formatPreviewArtifactName(
  target: Pick<PreviewDeployPlan, "lifecycle" | "projectName" | "previewAlias">,
): string {
  const parts = [target.projectName];
  if (target.lifecycle === "ephemeral") parts.push(target.previewAlias);
  const labels = parts.map((part) =>
    trimEdgeHyphens(part.toLowerCase().replaceAll(UNSAFE_ARTIFACT_NAME_CHARS_RE, "-")),
  );
  if (labels.includes("")) {
    throw new Error(`Cannot name the ${target.lifecycle} preview artifact from an empty label`);
  }
  return `${PREVIEW_ARTIFACT_NAME_PREFIX}${labels.join(PROJECT_ALIAS_SEPARATOR)}`;
}

/** GitHub accepts only these characters in a document name. Empty when the title has none. */
export function formatPreviewDocumentName(title: string): string {
  const allowed = title
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, " ")
    .trim();
  const name = [...allowed]
    .slice(0, MAX_TITLE_CHARS)
    .join("")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "");
  const couldBeAutomationDocument = name !== "" && !name.includes(" ");
  return couldBeAutomationDocument ? `Preview ${name}` : name;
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
  const lifecycle: PreviewLifecycle =
    match[4] === "persistent" ? "persistent" : DEFAULT_PREVIEW_LIFECYCLE;
  const urlCheck = validatePreviewUrl(rawUrl, allowedHostSuffixes, minHostnameLabels);
  if (!urlCheck.ok) return null;
  return { provider, url: urlCheck.url, sha, lifecycle };
}

export function renderPreviewDocument(options: {
  readonly provider: string;
  readonly url: string;
  readonly sha: string;
  readonly lifecycle: PreviewLifecycle;
  readonly projectName: string;
  readonly previewAlias: string;
  readonly deploymentId: string;
  readonly runUrl: string;
}): string {
  const previewLink = sanitizeLinkUrl(options.url);
  if (previewLink === undefined) {
    throw new Error(`Cannot link preview URL "${sanitizeInlineText(options.url)}"`);
  }
  const runLink = sanitizeLinkUrl(options.runUrl);
  const { lifecycle } = options;
  const rows = [
    ["Provider", codeCell(options.provider)],
    ["Lifecycle", `${codeCell(lifecycle)} (${PREVIEW_LIFECYCLE_RETENTION_NOTES[lifecycle]})`],
    ["Project", codeCell(options.projectName)],
    ["Alias", codeCell(options.previewAlias)],
    ["Deployed commit", codeCell(formatShortSha(options.sha))],
    ["Deployment ID", codeCell(options.deploymentId)],
    ["Workflow run", runLink === undefined ? "" : `[View run](${runLink})`],
  ].filter(([, value]) => value !== "");

  return `${[
    formatPreviewMarker(options),
    "",
    "### Interactive Preview Ready",
    "",
    `**Preview URL:** [${previewLink}](${previewLink})`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    ...rows.map(([field, value]) => `| ${field} | ${value} |`),
  ].join("\n")}\n`;
}

const ENDED_ADDRESS_NOTES: Readonly<Record<PreviewAddressState, string>> = Object.freeze({
  gone: "The address no longer answers.",
  reachable: "The address still answered with a page after the deletion:",
  unknown: "The check could not tell whether the address still answers:",
});

export function renderEndedPreviewDocument(options: {
  readonly url: string;
  readonly addressState: PreviewAddressState;
  readonly targetKind: PreviewTargetKind;
  readonly workflowUrl: string;
}): string {
  const target = options.targetKind === PREVIEW_TARGET_KINDS.pullRequest ? "pull request" : "issue";
  const address = sanitizeLinkUrl(options.url);
  const workflow = sanitizeLinkUrl(options.workflowUrl);
  const showAddress = options.addressState !== "gone" && address !== undefined;
  return `${[
    "### Preview ended",
    "",
    `This preview was deleted. ${ENDED_ADDRESS_NOTES[options.addressState]}${showAddress ? ` ${address}` : ""}`,
    "",
    `To publish it again, run ${workflow === undefined ? "the workflow that published it" : `[the workflow that published it](${workflow})`}. While the ${target} is closed, the daily run deletes the preview again.`,
  ].join("\n")}\n`;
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
    "### Preview Skipped (Unconfigured)",
    "",
    `- **Outcome:** \`skipped-unconfigured\``,
    `- **Provider:** \`${safeProvider}\``,
    `- **Missing Secrets:** ${missingList || "none"}`,
    "",
    "Configure the required secrets on the calling repository or environment to enable interactive previews. Skipping cleanly ($0, non-blocking).",
    "",
  ].join("\n");
}
