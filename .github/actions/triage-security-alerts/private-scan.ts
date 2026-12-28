import { maxZipBytes } from "../_shared/github-get.ts";
import { extractFileFromZipBuffer } from "../_shared/zip-entry.mjs";
import { readSarif, scanWorkflow } from "./alerts.ts";
import type { GitHub } from "./github.ts";
import { Incomplete, identifier, list, record } from "./safety.ts";

const reportFile = "opengrep.sarif";
const archiveLimit = { maxZipBytes, maxEntryBytes: 8 * 1024 * 1024 };
const workflowPath = `.github/workflows/${scanWorkflow}`;
const events = ["schedule", "workflow_dispatch"];

export async function privateScan(github: GitHub, repo: string, branch: string, central: string) {
  const root = `/repos/${repo}/actions`;
  const query = new URLSearchParams({ branch, per_page: "1" });
  const result = record(await github.get(`${root}/workflows/${scanWorkflow}/runs?${query}`));
  const [latest] = list(result.workflow_runs);
  if (!latest) throw new Incomplete("no-scan");
  const run = record(latest);
  const trusted = `${central}/${workflowPath}@main`;
  if (
    run.path !== workflowPath ||
    !events.includes(String(run.event)) ||
    run.head_branch !== branch ||
    run.conclusion !== "success" ||
    record(run.head_repository).full_name !== repo ||
    !list(run.referenced_workflows).some((item) => record(item).path === trusted)
  )
    throw new Incomplete("unverified-scan");
  const name = `opengrep-triage-${identifier(run.run_attempt)}`;
  const artifacts = await github.pages(
    `${root}/runs/${identifier(run.id)}/artifacts?name=${name}`,
    "artifacts",
  );
  if (artifacts.length !== 1) throw new Incomplete("missing-scan");
  const item = record(artifacts[0]);
  if (
    item.name !== name ||
    typeof item.expired !== "boolean" ||
    item.expired ||
    identifier(item.size_in_bytes) > archiveLimit.maxZipBytes
  )
    throw new Incomplete("invalid-artifact");
  const zip = await github.download(
    `${root}/artifacts/${identifier(item.id)}/zip`,
    archiveLimit.maxZipBytes,
  );
  return parseReport(zip);
}

function parseReport(zip: Buffer) {
  try {
    const text = extractFileFromZipBuffer(zip, reportFile, archiveLimit);
    if (!text) throw new Incomplete("missing-sarif");
    return readSarif(JSON.parse(text));
  } catch {
    throw new Incomplete("invalid-sarif");
  }
}
