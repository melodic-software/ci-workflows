import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { applyExclusions, readExclusions } from "./exclusions.mjs";
import { exclusionFor, issueBody, lineFor } from "./report.mjs";
import { findDeadShellcheckDirectives } from "./shellcheck.mjs";
import { findDeadZizmorIgnores } from "./zizmor.mjs";

const listedIn = (file) => readFileSync(file, "utf8").split("\0").filter(Boolean);

export async function main(env = process.env) {
  const required = (name) => {
    if (!env[name]) throw new Error(`${name} is required`);
    return env[name];
  };
  const exclusions = readExclusions(env.EXCLUDE);
  const work = required("WORK");
  const tree = path.join(work, "tree");

  const shellcheck = await findDeadShellcheckDirectives({
    rcfile: required("RCFILE"),
    tree,
    files: listedIn(path.join(work, "shell-files")),
    extraFiles: listedIn(path.join(work, "extra-shell-files")),
    extraExcludedCodes: env.EXTRA_EXCLUDE_CODES,
  });
  const zizmor = await findDeadZizmorIgnores({
    binary: required("ZIZMOR"),
    tree,
    files: listedIn(path.join(work, "zizmor-files")),
    work,
    configs: {
      base: required("ZIZMOR_BASE_CONFIG"),
      caller: env.ZIZMOR_CALLER_CONFIG,
      localOverlay: env.ZIZMOR_LOCAL_OVERLAY,
    },
    token: required("ZIZMOR_TOKEN"),
  });

  const dead = [...shellcheck.dead, ...zizmor.dead].toSorted(
    (a, b) => a.path.localeCompare(b.path, "en") || a.line - b.line,
  );
  const { listed, used, idle } = applyExclusions(
    { dead, unjudgedFiles: [...shellcheck.unread, ...zizmor.unjudgedFiles] },
    exclusions,
  );
  const log = [
    ...listed.map((suppression) => `${lineFor(suppression)} hides no finding`),
    ...shellcheck.unread.map((file) => `${file}: not judged, because ShellCheck cannot parse it`),
    ...zizmor.unread.map((file) => `${file}: not judged, because zizmor cannot load it`),
    ...used.map(
      (entry) => `${exclusionFor(entry)}: left out ${entry.count}, because ${entry.reason}`,
    ),
    ...idle.map((entry) => `${exclusionFor(entry)}: leaves out nothing`),
    `Suppressions that hide no finding: ${listed.length}`,
  ];
  process.stdout.write(`${log.join("\n")}\n`);

  const isFound = listed.length + idle.length > 0;
  const delimiter = randomUUID();
  appendFileSync(
    required("GITHUB_OUTPUT"),
    `found=${isFound}\nbody<<${delimiter}\n${isFound ? issueBody(listed, idle) : ""}\n${delimiter}\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
