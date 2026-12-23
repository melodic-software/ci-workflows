import fs from "node:fs";
import path from "node:path";
import { withBoundedRetry } from "./automation-work-queue.mjs";

export function splitTargets(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function writeJson(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readFileOrEmpty(file) {
  return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

export function listFilenames(files) {
  return files
    .map((file) => file?.filename)
    .filter((name) => typeof name === "string" && name !== "");
}

export async function hasOpenLanePullRequest({
  github,
  context,
  core,
  branch,
  privateBrokerless,
}) {
  if (privateBrokerless) {
    core?.info?.(
      `Skipping open ${branch} PR check on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).`,
    );
    return false;
  }
  const openPrs = await withBoundedRetry(() =>
    github.rest.pulls.list({
      ...context.repo,
      state: "open",
      head: `${context.repo.owner}:${branch}`,
      per_page: 1,
    }),
  );
  return openPrs.data.length > 0;
}
