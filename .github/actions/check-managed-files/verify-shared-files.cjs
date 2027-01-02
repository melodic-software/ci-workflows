"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { sharedFilesProblem } = require("./shared-files-changes.cjs");

const [base, root, manifest, modifiedWrapper] = process.argv.slice(2);
const read = (file) => fs.readFileSync(file, "utf8");
const earlierList = read(base);
const problem = sharedFilesProblem(earlierList, read(path.join(root, manifest)), modifiedWrapper);

if (problem) {
  console.error(problem);
  process.exitCode = 1;
} else {
  const command = "check-commits";
  const tool = path.resolve(
    process.env.STANDARDS_ROOT,
    "components/shared-files/fetch-shared-files.mjs",
  );
  try {
    const { run } = require(tool);
    const status = run(root, [command], { earlierList });
    if (!Number.isInteger(status)) console.error(`${command} did not return an exit code`);
    if (status !== 0) process.exitCode = 1;
  } catch (error) {
    console.error(`could not run ${command} from the standards checkout: ${error.message}`);
    process.exitCode = 1;
  }
}
