import {
  formatPreviewArtifactName,
  formatPreviewDocumentName,
  isSharedEphemeralPreviewProject,
} from "#automation-core/capabilities/preview-deploy";

import { decodeHtmlEntities } from "./adapters/content-scan.mjs";

const MAX_HEAD_BYTES = 64 * 1024;

function readPageTitle(files) {
  const page = files.find((file) => file.manifestPath === "/index.html");
  const [head = ""] = (page?.content.subarray(0, MAX_HEAD_BYTES).toString("utf8") ?? "").split(
    /<body[\s>]/iu,
  );
  const hiddenOrTitle = /<!--[\s\S]*?-->|<title(?:\s[^<>]*)?>([^<]*)<\/title\s*>/giu;
  const title = head.matchAll(hiddenOrTitle).find((found) => found[1] !== undefined);
  return decodeHtmlEntities(title?.[1] ?? "");
}

/**
 * A pull request document cannot be renamed, so a published preview keeps its first name.
 * Only a page of the shared project is named after its title: two projects could use one title.
 */
export function resolveDocumentName({ files, plan, repository, previews }) {
  const fallback = formatPreviewArtifactName(plan);
  const isShared =
    plan.lifecycle === "ephemeral" && isSharedEphemeralPreviewProject(plan.projectName);
  if (!isShared) return fallback;

  const isSameTarget = (preview) =>
    preview.repository === repository && preview.targetNumber === plan.targetNumber;
  const siblings = previews.filter(isSameTarget);
  const published = siblings.find((preview) => preview.alias === plan.previewAlias);
  if (published?.documentName) return published.documentName;

  const name = formatPreviewDocumentName(readPageTitle(files)) || fallback;
  const isTaken = siblings.some((preview) => preview.documentName === name);
  return isTaken ? fallback : name;
}
