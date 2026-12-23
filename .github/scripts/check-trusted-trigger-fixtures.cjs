"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "check-trusted-trigger",
);

const moduleUrl = (name) => pathToFileURL(path.join(ACTION_DIR, name)).href;

const SHA_MAIN = "1".repeat(40);
const RUN_ID = "50000001";

function parseOutputs(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([A-Za-z0-9_-]+)<<(.+)$/u.exec(lines[i]);
    if (!match) continue;
    const [, key, delim] = match;
    const body = [];
    for (i += 1; i < lines.length && lines[i] !== delim; i += 1) {
      body.push(lines[i]);
    }
    out[key] = body.join("\n");
  }
  return out;
}

function makeListFile(dir, actors) {
  const listPath = path.join(dir, "trusted-actors.json");
  fs.writeFileSync(
    listPath,
    JSON.stringify({ version: 1, actors: Object.values(actors) }),
  );
  return listPath;
}

function createFakeGitHub(routes, { GitHubError, onRequest } = {}) {
  return async (method, apiPath, body) => {
    onRequest?.({ method, apiPath, body });
    const key = `${method} ${apiPath}`;
    if (!(key in routes)) {
      if (GitHubError) {
        throw new GitHubError(404, key);
      }
      const err = new Error(`404 ${key}`);
      err.name = "GitHubError";
      err.status = 404;
      throw err;
    }
    const entry = routes[key];
    const value = typeof entry === "function" ? await entry(body) : entry;
    if (value instanceof Error) throw value;
    const cloned = structuredClone(value);
    const link = value?.[Symbol.for("github.link")];
    if (link && cloned !== null && typeof cloned === "object") {
      Object.defineProperty(cloned, Symbol.for("github.link"), { value: link });
    }
    return cloned;
  };
}

module.exports = {
  ACTION_DIR,
  REPO_ROOT,
  RUN_ID,
  SHA_MAIN,
  createFakeGitHub,
  makeListFile,
  moduleUrl,
  parseOutputs,
};
