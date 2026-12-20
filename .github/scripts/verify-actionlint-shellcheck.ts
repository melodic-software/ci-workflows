import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface VerifyActionlintShellcheckDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: { readonly encoding: "utf8" },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr">;
  readonly readFileSync?: (targetPath: string, encoding: "utf8") => string;
  readonly writeFileSync?: (
    targetPath: string,
    data: string,
    encoding: "utf8",
  ) => void;
  readonly mkdtempSync?: (prefix: string) => string;
  readonly rmSync?: (
    targetPath: string,
    options: { readonly recursive: true; readonly force: true },
  ) => void;
  readonly writeStdout?: (chunk: string) => void;
}

export function extractExpectedShellcheckVersion(
  actionYmlText: string,
): string {
  const lines = actionYmlText.split(/\r?\n/u);
  let inInput = false;
  for (const line of lines) {
    if (line === "  shellcheck-version:") {
      inInput = true;
      continue;
    }
    if (inInput && /^ {2}[^ ]/u.test(line)) break;
    if (inInput) {
      const match = /^ {4}default: (.+)$/u.exec(line);
      if (match?.[1]) return match[1].trim();
    }
  }
  return "";
}

export function extractActualShellcheckVersion(versionOutput: string): string {
  for (const line of versionOutput.split(/\r?\n/u)) {
    const match = /^version:\s+(\S+)/u.exec(line.trim());
    if (match?.[1]) return match[1];
  }
  return "";
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { readonly encoding: "utf8" },
): Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr"> {
  return spawnSync(command, [...args], { encoding: options.encoding });
}

export function verifyActionlintShellcheck(
  env: NodeJS.ProcessEnv = process.env,
  deps: VerifyActionlintShellcheckDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const readFileSync =
    deps.readFileSync ?? ((p: string, enc: "utf8") => fs.readFileSync(p, enc));
  const writeFileSync =
    deps.writeFileSync ??
    ((p: string, d: string, enc: "utf8") => fs.writeFileSync(p, d, enc));
  const mkdtempSync =
    deps.mkdtempSync ?? ((prefix: string) => fs.mkdtempSync(prefix));
  const rmSync =
    deps.rmSync ??
    ((
      targetPath: string,
      options: { readonly recursive: true; readonly force: true },
    ) => fs.rmSync(targetPath, options));
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));

  const actionText = readFileSync(
    ".github/actions/actionlint/action.yml",
    "utf8",
  );
  const expectedVersion = extractExpectedShellcheckVersion(actionText);
  const scVersionRun = spawn("shellcheck", ["--version"], { encoding: "utf8" });
  const actualVersion = extractActualShellcheckVersion(
    scVersionRun.stdout ?? "",
  );
  if (!expectedVersion || actualVersion !== expectedVersion) {
    writeStdout(
      `::error::Expected ShellCheck ${expectedVersion}, got ${actualVersion}.\n`,
    );
    return 1;
  }

  const tempBase = env.RUNNER_TEMP?.trim() || os.tmpdir();
  const tempDir = mkdtempSync(path.join(tempBase, "actionlint-shellcheck-"));
  try {
    const outputPath = path.join(tempDir, "actionlint-shellcheck.txt");
    const lintRun = spawn(
      "actionlint",
      [".github/actions/actionlint/fixtures/shellcheck.yml"],
      { encoding: "utf8" },
    );
    const combined = `${lintRun.stdout ?? ""}${lintRun.stderr ?? ""}`;
    writeFileSync(outputPath, combined, "utf8");
    if (lintRun.status === 0) {
      writeStdout(
        "::error::The intentional ShellCheck fixture unexpectedly passed actionlint.\n",
      );
      return 1;
    }
    writeStdout(combined);
    if (!combined.includes("[shellcheck]") || !combined.includes("SC2086")) {
      writeStdout(
        "::error::actionlint output did not contain expected [shellcheck] SC2086 finding.\n",
      );
      return 1;
    }
    return 0;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = verifyActionlintShellcheck();
}
