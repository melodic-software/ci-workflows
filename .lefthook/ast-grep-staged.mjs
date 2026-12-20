#!/usr/bin/env node
/**
 * Local pre-commit `ast-grep` ratchet matching CI's `check-static-analysis`
 * (`standards/components/ast-grep/sgconfig.yaml`).
 *
 * Skips gracefully when `ast-grep` is not installed locally (CI backstops).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const AST_GREP_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

function gitOutput(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return res.status === 0 ? res.stdout : null;
}

export function resolveAstGrepConfig(rootDir) {
  const candidates = [
    path.join(rootDir, "sgconfig.yaml"),
    path.join(rootDir, "sgconfig.yml"),
    path.join(rootDir, ".github", "standards", "ast-grep", "sgconfig.yaml"),
  ];
  const rawCommon = gitOutput(["rev-parse", "--git-common-dir"], rootDir);
  if (rawCommon) {
    const trimmed = rawCommon.trim();
    const commonDir = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(rootDir, trimmed);
    candidates.push(
      path.join(
        commonDir,
        "info",
        "lefthook-remotes",
        "standards-main",
        "components",
        "ast-grep",
        "sgconfig.yaml",
      ),
    );
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? "";
}

export function parseAstGrepFindings(jsonText) {
  const trimmed = String(jsonText || "").trim();
  if (!trimmed) {
    throw new Error("ast-grep produced empty JSON output");
  }
  const parsed = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) {
    throw new Error("ast-grep JSON output is not an array");
  }
  return parsed.map((item) => ({
    ruleId: String(item?.ruleId || "ast-grep"),
    file: String(item?.file || ""),
    line: Number(item?.range?.start?.line ?? 0) + 1,
    message: String(item?.message || ""),
  }));
}

function parseAstGrepCommandOutput(res) {
  const stdout = String(res.stdout || "");
  if (!stdout.trim()) {
    if (res.status === 0) return [];
    throw new Error(
      `ast-grep exited 1 without JSON output: ${(res.stderr || "").trim() || "no stderr"}`,
    );
  }
  try {
    return parseAstGrepFindings(stdout);
  } catch (error) {
    const detail = (res.stderr || "").trim();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `ast-grep emitted invalid JSON (${reason})${detail ? `: ${detail}` : ""}`,
    );
  }
}

function runAstGrep({ rootDir, configPath, targets, bin }) {
  if (targets.length === 0) return [];
  const res = spawnSync(
    bin,
    ["scan", "--config", configPath, "--json=compact", ...targets],
    {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(
      `ast-grep exited ${String(res.status)}: ${(res.stderr || "").trim()}`,
    );
  }
  return parseAstGrepCommandOutput(res);
}

function countByFile(findings, rootDir) {
  const counts = new Map();
  for (const item of findings) {
    const rel = path.relative(rootDir, path.resolve(rootDir, item.file));
    counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  return counts;
}

function countBaseFindings({ rootDir, files, configPath, bin }) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sg-base-"));
  const written = [];
  const pathMap = new Map();
  try {
    for (const relPath of files) {
      const content = gitOutput(["show", `HEAD:${relPath}`], rootDir);
      if (content === null) continue;
      const dest = path.join(tempRoot, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, "utf8");
      written.push(dest);
      pathMap.set(path.resolve(dest), relPath);
    }
    if (written.length === 0) return new Map();
    const findings = runAstGrep({
      rootDir,
      configPath,
      targets: written,
      bin,
    });
    const counts = new Map();
    for (const item of findings) {
      const rel = pathMap.get(path.resolve(rootDir, item.file));
      if (rel) counts.set(rel, (counts.get(rel) ?? 0) + 1);
    }
    return counts;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function hasBinary(bin) {
  const res = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return res.status === 0;
}

function findAstGrepRegressions({ findings, rootDir, configPath, bin }) {
  const filesWithHits = [
    ...new Set(
      findings.map((item) =>
        path.relative(rootDir, path.resolve(rootDir, item.file)),
      ),
    ),
  ];
  const baseCounts = countBaseFindings({
    rootDir,
    files: filesWithHits,
    configPath,
    bin,
  });
  const headCounts = countByFile(findings, rootDir);
  const regressed = new Set();
  for (const [relPath, headCount] of headCounts.entries()) {
    if (headCount > (baseCounts.get(relPath) ?? 0)) regressed.add(relPath);
  }
  return regressed;
}

function printRegressedFindings(findings, regressed, rootDir) {
  for (const item of findings) {
    const rel = path.relative(rootDir, path.resolve(rootDir, item.file));
    if (regressed.has(rel)) {
      process.stderr.write(
        `${rel}:${String(item.line)}: [${item.ruleId}] ${item.message}\n`,
      );
    }
  }
}

export function main(argv = process.argv.slice(2), env = process.env) {
  if ((env.HOOK_AST_GREP_ENABLED ?? "true") !== "true") return 0;
  const rootDir = (
    gitOutput(["rev-parse", "--show-toplevel"], process.cwd()) || process.cwd()
  ).trim();
  const staged = argv
    .map((file) => file.replace(/\\/gu, "/"))
    .filter(
      (file) =>
        AST_GREP_RE.test(file) && fs.existsSync(path.join(rootDir, file)),
    );
  if (staged.length === 0) return 0;

  const bin = env.AST_GREP_BIN || "ast-grep";
  if (!hasBinary(bin)) {
    process.stderr.write(
      "ast-grep: skipped — ast-grep not on PATH (install: npm i -g @ast-grep/cli; CI backstops)\n",
    );
    return 0;
  }
  const configPath = env.AST_GREP_CONFIG || resolveAstGrepConfig(rootDir);
  if (!configPath) {
    process.stderr.write(
      "ast-grep: skipped — sgconfig.yaml not found (run lefthook install; CI backstops)\n",
    );
    return 0;
  }

  const findings = runAstGrep({ rootDir, configPath, targets: staged, bin });
  if (findings.length === 0) return 0;

  const regressed = findAstGrepRegressions({
    findings,
    rootDir,
    configPath,
    bin,
  });
  if (regressed.size === 0) return 0;
  printRegressedFindings(findings, regressed, rootDir);
  return 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main();
}
