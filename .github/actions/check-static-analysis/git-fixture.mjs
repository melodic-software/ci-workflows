import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TOOL_PINS } from "./tools/tool-pins.mjs";

const EMPTY_GIT_CONFIG = os.devNull;

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

const answerVersion = (script, answer) => {
  const [shebang, ...body] = script.split("\n");
  const reply = shebang.endsWith("node")
    ? `if (process.argv[2] === "--version") { console.log(${JSON.stringify(answer)}); process.exit(0); }`
    : `[[ "\${1:-}" == --version ]] && { echo '${answer}'; exit 0; }`;
  return [shebang, reply, ...body].join("\n");
};

export function writePinnedTool(bin, tool, script) {
  const { binary, version } = TOOL_PINS[tool];
  fs.writeFileSync(path.join(bin, binary), answerVersion(script, `${binary} ${version}`), {
    mode: 0o755,
  });
}

export function initFixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-fixture-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  git("init", "-q", "-b", "main");
  writeFiles(dir, files);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { dir, gitEnv };
}
