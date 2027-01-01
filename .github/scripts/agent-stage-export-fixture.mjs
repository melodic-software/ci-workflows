import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import temporaryDirectories from "#scripts/temporary-directories.cjs";

const RUNNER = { RUNNER_OS: "Linux", RUNNER_ARCH: process.arch === "arm64" ? "ARM64" : "X64" };
const actionFile = (name) => path.join(import.meta.dirname, "../actions", name);

export function downloadStandards() {
  return execFileSync("bash", [actionFile("download-standards/checkout.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...RUNNER,
      RUNNER_TEMP: temporaryDirectories.makeTemporaryDirectory("agent-stage-standards-"),
      GITHUB_STEP_SUMMARY: "",
    },
  }).trim();
}

/** For tests of which files the export takes: a `node` that reports no finding. The scan has its own tests. */
export function skipScan() {
  const bin = temporaryDirectories.makeTemporaryDirectory("agent-stage-no-scan-");
  fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { PATH: [bin, process.env.PATH].join(path.delimiter) };
}

export function exportPatch({ root, repo, baseSha }, { stage, standardsDir = "" }) {
  const output = path.join(root, "github-output");
  const run = spawnSync("bash", [path.join(import.meta.dirname, "agent-stage-export-patch.sh")], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      ...RUNNER,
      STAGE: stage,
      LEG_ID: "primary",
      GITHUB_RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      STANDARDS_DIR: standardsDir,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
    },
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su)),
  );
  const patchFile = outputs["artifact-path"];
  return {
    status: run.status,
    log: `${run.stdout}${run.stderr}`,
    outputs,
    patch: patchFile ? fs.readFileSync(patchFile, "utf8") : "",
    storedPatches: fs.readdirSync(root).filter((name) => name.endsWith(".patch")),
  };
}
