import {
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_SHARED_PREVIEW_PROJECT,
  formatPreviewArtifactName,
  formatPreviewDocumentName,
} from "#automation-core/capabilities/preview-deploy";

import { decodeHtmlEntities } from "./adapters/content-scan.mjs";

const MAX_HEAD_BYTES = 64 * 1024;
const NAMES_AFTER_TITLE = Object.freeze({
  [DEFAULT_PRIVATE_PREVIEW_PROJECT]: (title) => title,
  [DEFAULT_SHARED_PREVIEW_PROJECT]: (title) => `${title} - shared`,
});

function readPageTitle(files) {
  const page = files.find((file) => file.manifestPath === "/index.html");
  const [head = ""] = (page?.content.subarray(0, MAX_HEAD_BYTES).toString("utf8") ?? "").split(
    /<body[\s>]/iu,
  );
  const hiddenOrTitle = /<!--[\s\S]*?-->|<title(?:\s[^<>]*)?>([^<]*)<\/title\s*>/giu;
  const title = head.matchAll(hiddenOrTitle).find((found) => found[1] !== undefined);
  return decodeHtmlEntities(title?.[1] ?? "");
}

export function resolveDocumentName({ files, plan, repository, previews }) {
  const fallback = formatPreviewArtifactName(plan);
  const nameAfter = plan.lifecycle === "ephemeral" && NAMES_AFTER_TITLE[plan.projectName];
  if (!nameAfter) return fallback;

  const isSameTarget = (preview) =>
    preview.repository === repository && preview.targetNumber === plan.targetNumber;
  const siblings = previews.filter(isSameTarget);
  const published = siblings.find((preview) => preview.alias === plan.previewAlias);
  if (published?.documentName) return published.documentName;

  const title = formatPreviewDocumentName(readPageTitle(files));
  const name = title === "" ? fallback : nameAfter(title);
  const isTaken = siblings.some((preview) => preview.documentName === name);
  return isTaken ? fallback : name;
}
