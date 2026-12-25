"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  CallerReadError,
  DEFINITIONS,
  newBreaksDetailed,
  readPrivateCallers,
  readTree,
} = require("./caller-breaks.cjs");

const report = (line) => process.stdout.write(`${line}\n`);

function git(directory, args) {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseRepositories(raw) {
  return String(raw ?? "")
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function resolveMergeBase(directory, baseRef, headRef) {
  try {
    return git(directory, ["merge-base", baseRef, headRef]).trim();
  } catch {
    throw new CallerReadError(
      "caller check could not determine the merge base against the target repository; rerun this job",
    );
  }
}

function writeDetailFile(detailFile, payload) {
  if (!detailFile) return;
  fs.mkdirSync(path.dirname(detailFile), { recursive: true });
  fs.writeFileSync(detailFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function run({ baseRef, headRef, repository, directory, repositories, token, detailFile }) {
  const mergeBase = resolveMergeBase(directory, baseRef, headRef);
  const definitions = git(directory, [
    "diff",
    "--name-only",
    "--no-renames",
    mergeBase,
    headRef,
    "--",
    ".github/",
  ])
    .split("\n")
    .filter((entry) => DEFINITIONS.test(entry));

  if (definitions.length === 0) {
    writeDetailFile(detailFile, {
      repository,
      checkedFiles: 0,
      callerCount: 0,
      violations: [],
    });
    return { checked: 0, callerCount: 0, redactedFindings: [] };
  }

  const before = readTree({ directory, revision: mergeBase, repository });
  const after = readTree({ directory, revision: headRef, repository });
  const callers = readPrivateCallers({
    repository,
    repositories,
    token,
    redactErrors: true,
  });
  const detailed = newBreaksDetailed({ before, after, callers, repository });
  writeDetailFile(detailFile, {
    repository,
    checkedFiles: definitions.length,
    callerCount: callers.length,
    violations: detailed,
  });
  const redactedFindings = detailed.map(
    ({ sanitizedProblem, brokenCallers }) =>
      `${sanitizedProblem}; this would break ${brokenCallers.length} private caller(s) on main`,
  );
  return {
    checked: definitions.length,
    callerCount: callers.length,
    redactedFindings,
  };
}

function main(argv, env = process.env) {
  const [baseRef, headRef = "HEAD", repository = env.GITHUB_REPOSITORY] = argv;
  if (!baseRef || !repository) {
    process.stderr.write("usage: check-private-callers.cjs <base-ref> [head-ref] [repository]\n");
    return 2;
  }
  let result;
  try {
    result = run({
      baseRef,
      headRef,
      repository,
      directory: env.TARGET_DIR || ".",
      repositories: parseRepositories(env.PRIVATE_REPOSITORIES),
      token: env.GH_TOKEN || "",
      detailFile: env.PRIVATE_CALLER_DETAIL_FILE || "",
    });
  } catch (error) {
    if (!(error instanceof CallerReadError)) {
      report(
        "::error::private caller check failed before verifying all private callers; rerun this job",
      );
      return 1;
    }
    report(`::error::${error.message}`);
    return 1;
  }
  for (const finding of result.redactedFindings) {
    report(`::error::${finding}`);
  }
  report(
    `Checked ${result.checked} changed workflow or action file(s) against ${result.callerCount} private caller(s): ${result.redactedFindings.length} violation(s).`,
  );
  return result.redactedFindings.length === 0 ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = Object.freeze({
  main,
  run,
});
