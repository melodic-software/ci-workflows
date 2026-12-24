"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SETTINGS = [
  "core.hooksPath=/dev/null",
  "user.name=test",
  "user.email=test@example.com",
  "commit.gpgsign=false",
].flatMap((setting) => ["-c", setting]);

const git = (cwd, ...args) =>
  execFileSync("git", [...SETTINGS, ...args], { cwd, encoding: "utf8" }).trim();

/** Replaces each file. `null` deletes it, and a function creates the entry at the path it is given. */
function writeFiles(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.rmSync(file, { recursive: true, force: true });
    if (content === null) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "function") content(file);
    else fs.writeFileSync(file, content);
  }
}

function commitFiles(repository, files) {
  writeFiles(repository, files);
  git(repository, "add", "--all");
  git(repository, "commit", "--quiet", "--allow-empty", "--message", "change");
  return git(repository, "rev-parse", "HEAD");
}

module.exports = { commitFiles, git, writeFiles };
