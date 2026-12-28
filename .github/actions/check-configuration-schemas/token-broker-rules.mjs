import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPOSITORY = "https://github.com/melodic-software/ci-workflows.git";
const RULES = "packages/automation-core/src/shared";
const BROKER_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const ANSWER_LIMIT_MS = 15_000;
const DOWNLOAD_LIMIT_MS = 60_000;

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
  const git = (...args) =>
    spawnSync("git", ["-C", directory, ...args], {
      stdio: ["ignore", "ignore", "inherit"],
      timeout: DOWNLOAD_LIMIT_MS,
    }).status === 0;
  const isReady = [
    ["init", "--quiet"],
    ["remote", "add", "origin", REPOSITORY],
    ["sparse-checkout", "set", RULES],
    ["fetch", "--quiet", "--no-tags", "--filter=tree:0", "origin", "main"],
  ].every((args) => git(...args));
  if (!isReady) throw new Error("the history of ci-workflows could not be downloaded");
  if (!git("merge-base", "--is-ancestor", commit, "origin/main")) {
    throw new Error(`its rules at ${commit} are not on main of ci-workflows`);
  }
  if (!git("checkout", "--quiet", "--detach", commit)) {
    throw new Error(`its rules at ${commit} could not be downloaded`);
  }
  const loader = path.join(directory, RULES, "configuration/index.ts");
  const { parseAutomationConfig } = await import(pathToFileURL(loader).href);
  if (typeof parseAutomationConfig !== "function") {
    throw new Error(`its rules at ${commit} have no parseAutomationConfig`);
  }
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
