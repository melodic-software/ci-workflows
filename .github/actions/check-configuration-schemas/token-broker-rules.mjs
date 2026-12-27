import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPOSITORY = "https://github.com/melodic-software/ci-workflows.git";
const RULES = "packages/automation-core/src/shared";
const BROKER_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const ANSWER_LIMIT_MS = 15_000;
const DOWNLOAD_LIMIT_MS = 60_000;

/** The broker names its rules in the refusal that every request without a token gets. */
export async function readContract(brokerUrl, request = fetch) {
  if (!BROKER_URL.test(brokerUrl)) throw new Error("its address is not an https address");
  const response = await request(brokerUrl, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
  });
  const { config_contract: contract } = await response.json();
  const { source_commit: sourceCommit, ignored_sections: ignoredSections } = contract ?? {};
  if (!COMMIT.test(sourceCommit) || !Array.isArray(ignoredSections)) {
    throw new Error(`its answer (HTTP ${response.status}) names no rules`);
  }
  return { sourceCommit, ignoredSections };
}

export async function downloadRules(commit, directory) {
  for (const args of [
    ["init", "--quiet"],
    ["sparse-checkout", "set", RULES],
    ["fetch", "--quiet", "--depth", "1", REPOSITORY, commit],
    ["checkout", "--quiet", "--detach", "FETCH_HEAD"],
  ]) {
    const { status } = spawnSync("git", ["-C", directory, ...args], {
      stdio: ["ignore", "ignore", "inherit"],
      timeout: DOWNLOAD_LIMIT_MS,
    });
    if (status !== 0) throw new Error(`git ${args[0]} failed for its rules at ${commit}`);
  }
  const loader = path.join(directory, RULES, "configuration/index.ts");
  const { parseAutomationConfig } = await import(pathToFileURL(loader).href);
  return parseAutomationConfig;
}

export function rejectionsOf(parseAutomationConfig, sourcePath, jsonText, ignoredSections) {
  const settings = Object.entries(JSON.parse(jsonText)).filter(
    ([section]) => !ignoredSections.includes(section),
  );
  const outcome = parseAutomationConfig({
    jsonText: JSON.stringify(Object.fromEntries(settings)),
    sourcePath,
  });
  return outcome.ok ? [] : outcome.rejections;
}
