import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { issueBody, lineFor } from "./report.mjs";
import { findDeadShellcheckDirectives } from "./shellcheck.mjs";
import { findDeadZizmorIgnores } from "./zizmor.mjs";

const listedIn = (file) => readFileSync(file, "utf8").split("\0").filter(Boolean);

export async function main(env = process.env) {
  const required = (name) => {
    if (!env[name]) throw new Error(`${name} is required`);
    return env[name];
  };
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
  const log = [
    ...dead.map((suppression) => `${lineFor(suppression)} hides no finding`),
    ...shellcheck.unread.map((file) => `${file}: not judged, because ShellCheck cannot parse it`),
    ...zizmor.unread.map((file) => `${file}: not judged, because zizmor cannot load it`),
    `Suppressions that hide no finding: ${dead.length}`,
  ];
  process.stdout.write(`${log.join("\n")}\n`);

  const delimiter = randomUUID();
  appendFileSync(
    required("GITHUB_OUTPUT"),
    `found=${dead.length > 0}\nbody<<${delimiter}\n${dead.length > 0 ? issueBody(dead) : ""}\n${delimiter}\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
