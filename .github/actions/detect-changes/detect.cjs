"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_API_FILES = 3000;
const MAX_COMPARE_FILES = 300;

async function listMergeGroupFiles({ github, context, core, outputPath }) {
  const baseSha = String(context.payload?.merge_group?.base_sha ?? "").trim();
  const headSha = String(context.payload?.merge_group?.head_sha ?? "").trim();
  if (!baseSha || !headSha) {
    core.warning(
      "Merge group payload is missing base_sha or head_sha; treating every filter group as relevant.",
    );
    core.setOutput("failed", "true");
    return;
  }
  try {
    const response = await github.rest.repos.compareCommitsWithBasehead({
      owner: context.repo.owner,
      repo: context.repo.repo,
      basehead: `${baseSha}...${headSha}`,
    });
    const files = response?.data?.files;
    if (!Array.isArray(files)) {
      core.warning(
        "Merge group comparison returned no file listing; treating every filter group as relevant.",
      );
      core.setOutput("failed", "true");
      return;
    }
    if (files.length >= MAX_COMPARE_FILES) {
      core.warning(
        `Merge group file comparison hit the 300-file API cap (${files.length} files); treating every filter group as relevant.`,
      );
      core.setOutput("failed", "true");
      return;
    }
    const names = files.flatMap((file) =>
      [file.filename, file.previous_filename].filter(Boolean),
    );
    fs.writeFileSync(
      outputPath,
      names.length > 0 ? `${names.join("\n")}\n` : "",
      "utf8",
    );
    core.setOutput("path", outputPath);
    core.setOutput("failed", "false");
  } catch (error) {
    core.warning(`Could not list merge group files: ${error.message}`);
    core.setOutput("failed", "true");
  }
}

async function listChangedFiles({ github, context, core, env = process.env }) {
  const outputPath = path.join(env.RUNNER_TEMP, "change-detection-files.txt");
  if (context.eventName === "merge_group") {
    await listMergeGroupFiles({ github, context, core, outputPath });
    return;
  }
  try {
    const files = await github.paginate(github.rest.pulls.listFiles, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      pull_number: context.payload.pull_request.number,
      per_page: 100,
    });
    if (files.length >= MAX_API_FILES) {
      core.warning(
        `PR file listing hit the 3,000-file API cap (${files.length} files); treating every filter group as relevant.`,
      );
      core.setOutput("failed", "true");
      return;
    }
    const names = files.flatMap((file) =>
      [file.filename, file.previous_filename].filter(Boolean),
    );
    fs.writeFileSync(
      outputPath,
      names.length > 0 ? `${names.join("\n")}\n` : "",
      "utf8",
    );
    core.setOutput("path", outputPath);
    core.setOutput("failed", "false");
  } catch (error) {
    core.warning(`Could not list PR files: ${error.message}`);
    core.setOutput("failed", "true");
  }
}

module.exports = {
  MAX_API_FILES,
  MAX_COMPARE_FILES,
  listChangedFiles,
};
