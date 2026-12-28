"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createRetry, ReadError } = require("./retry.cjs");

// pulls/{n}/files lists at most 3000 files, so a list that long may be cut:
// https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files
const FILE_LIST_CAP = 3000;

async function pullFiles({ github, owner, repo, withRetry }, number) {
  const files = await withRetry(
    () =>
      github.paginate(github.rest.pulls.listFiles, {
        owner,
        repo,
        pull_number: number,
        per_page: 100,
      }),
    `could not list the files of pull request #${number}`,
  );
  return {
    count: files.length,
    paths: files.flatMap((file) =>
      file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
    ),
    removed: files.flatMap((file) => [
      ...(file.status === "removed" ? [file.filename] : []),
      ...(file.status === "renamed" ? [file.previous_filename] : []),
    ]),
    blobs: files
      .filter((file) => file.status !== "removed" && file.changes > 0)
      .map((file) => `${file.sha} ${file.filename}`),
  };
}

const terminated = (paths) => paths.map((p) => `${p}\0`).join("");

function writePathList(dir, number, { paths, removed, blobs }) {
  const file = path.join(dir, `pr-${number}`);
  fs.writeFileSync(file, terminated(paths));
  if (removed.length > 0) {
    fs.writeFileSync(path.join(dir, `removed-pr-${number}`), terminated(removed));
  }
  if (blobs.length > 0) {
    fs.writeFileSync(path.join(dir, `blobs-pr-${number}`), terminated(blobs));
  }
  return file;
}

async function writePullPaths(input) {
  const { core, pullNumber, dir } = input;
  const withRetry = createRetry({
    sleep: input.sleep,
    now: input.now,
    log: (message) => core.warning(message),
  });
  let listed;
  try {
    listed = await pullFiles({ ...input, withRetry }, pullNumber);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    core.warning(`${error.message}; diffing a clone instead.`);
    return "";
  }
  if (listed.count >= FILE_LIST_CAP) {
    core.info(
      `Pull request #${pullNumber} lists ${listed.count} files, the API cap; diffing a clone instead.`,
    );
    return "";
  }
  return writePathList(dir, pullNumber, listed);
}

module.exports = { FILE_LIST_CAP, pullFiles, writePathList, writePullPaths };
