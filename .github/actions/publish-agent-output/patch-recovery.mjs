const safeName = (value) => String(value).replaceAll(/[^A-Za-z0-9._-]/gu, "");

export const PATCH_RETENTION_DAYS = 3;

export function buildPatchCommands({ repository, runId, artifactName }) {
  const file = safeName(artifactName);
  const slug = String(repository).split("/").map(safeName).join("/");
  return {
    download: `gh run download ${String(runId).replaceAll(/\D/gu, "")} -R ${slug} -n ${file}`,
    apply: `git apply --stat ${file} && git apply --3way ${file}`,
  };
}

export function buildPatchRecoverySteps({ repository, runId, artifactName, isPushed }) {
  if (!artifactName || isPushed) return "";
  const { download, apply } = buildPatchCommands({ repository, runId, artifactName });
  return [
    `Nothing was pushed, so this patch is the only copy. GitHub deletes it after ${PATCH_RETENTION_DAYS} days.`,
    "",
    "1. Get the patch, in the top folder of a clone of the repository:",
    "",
    "   ```bash",
    `   ${download}`,
    "   ```",
    "",
    "2. Read the patch, then apply it:",
    "",
    "   ```bash",
    `   ${apply}`,
    "   ```",
    "",
  ].join("\n");
}
