"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SETTINGS = [
  "core.hooksPath=/dev/null",
  "user.name=test",
  "user.email=test@example.com",
  "commit.gpgsign=false",
  "maintenance.auto=false",
  "gc.auto=0",
].flatMap((setting) => ["-c", setting]);

const NO_GIT_CONFIG = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

const git = (cwd, ...args) =>
  execFileSync("git", [...SETTINGS, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...NO_GIT_CONFIG },
  }).trim();

const turnOffMaintenance = (configFile) =>
  fs.appendFileSync(configFile, "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n");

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

module.exports = { NO_GIT_CONFIG, commitFiles, git, turnOffMaintenance, writeFiles };
