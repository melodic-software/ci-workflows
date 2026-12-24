#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";

const TRIGGER = "dangerous-triggers";
const UNPINNED = "unpinned-uses";

const UNCLOSED_SEQUENCE = /: \[[^\]]*$/mu;

const separator = process.argv.indexOf("--");
const config = process.argv
  .find((argument) => argument.startsWith("--config="))
  .slice("--config=".length);
const files = process.argv.slice(separator + 1);

function ignoredEntries(rule) {
  const block = new RegExp(`^ {2}${rule}:\\n {4}ignore:\\n((?: {6}- .*\\n)*)`, "mu");
  const [, list = ""] = block.exec(readFileSync(config, "utf8")) ?? [];
  return list
    .split("\n")
    .map((line) => line.replace(/^ *- */u, ""))
    .filter(Boolean);
}

function findingsIn(file) {
  const name = file.split("/").at(-1);
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((text, row) => {
      const rule = /^ {2}pull_request_target:/u.test(text)
        ? TRIGGER
        : /uses: [^@]+@v\d/u.test(text)
          ? UNPINNED
          : undefined;
      if (rule === undefined) return [];
      const inComment = (/ignore\[([^\]]+)\]/u.exec(text)?.[1] ?? "").split(",").includes(rule);
      const inConfig = ignoredEntries(rule).some(
        (entry) => entry === name || entry === `${name}:${row + 1}`,
      );
      if (inComment || inConfig) return [];
      return [
        {
          ident: rule,
          ignored: false,
          locations: [
            {
              symbolic: {
                kind: "Primary",
                key: { Local: { verbatim_path: file } },
              },
              concrete: { location: { start_point: { row, column: 2 } } },
            },
          ],
        },
      ];
    });
}

const broken = files.find((file) => UNCLOSED_SEQUENCE.test(readFileSync(file, "utf8")));
if (broken !== undefined && process.argv.includes("--strict-collection")) {
  process.stderr.write(`failed to load file://${broken} as workflow\n`);
  process.exit(1);
}
process.stdout.write(JSON.stringify(files.flatMap(findingsIn)));
