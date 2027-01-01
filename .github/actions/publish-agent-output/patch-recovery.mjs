const safeName = (value) => String(value).replaceAll(/[^A-Za-z0-9._-]/gu, "");

export function buildPatchCommands({ repository, runId, artifactName }) {
  const file = safeName(artifactName);
  const slug = String(repository).split("/").map(safeName).join("/");
  return {
    download: `gh run download ${String(runId).replaceAll(/\D/gu, "")} -R ${slug} -n ${file}`,
    apply: `git apply --stat ${file} && git apply --3way ${file}`,
  };
}

export function buildPatchRecoverySummary({ repository, runId, artifactName, retentionDays }) {
  const { download, apply } = buildPatchCommands({ repository, runId, artifactName });
  return [
    "### Recover the change of the agent",
    "",
    `If nothing was pushed, this patch is the only copy. GitHub deletes it after ${retentionDays} days.`,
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
