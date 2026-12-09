"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_API_FILES = 3000;

async function listChangedFiles({ github, context, core, env = process.env }) {
  const outputPath = path.join(env.RUNNER_TEMP, "change-detection-files.txt");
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
  listChangedFiles,
};
