import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractActualShellcheckVersion,
  extractExpectedShellcheckVersion,
  verifyActionlintShellcheck,
} from "./verify-actionlint-shellcheck.ts";

const SAMPLE_ACTION = `inputs:
  shellcheck-version:
    description: Version
    default: 0.11.0
  other:
    default: 1.0.0
`;

test("extractors parse shellcheck-version default and shellcheck --version output", () => {
  assert.equal(extractExpectedShellcheckVersion(SAMPLE_ACTION), "0.11.0");
  assert.equal(
    extractActualShellcheckVersion(
      "ShellCheck - shell script analysis tool\nversion: 0.11.0\n",
    ),
    "0.11.0",
  );
});

test("verifyActionlintShellcheck succeeds when version matches and fixture triggers SC2086", () => {
  const stdout: string[] = [];
  let written = "";
  const rc = verifyActionlintShellcheck(
    { RUNNER_TEMP: "/tmp" },
    {
      readFileSync: () => SAMPLE_ACTION,
      writeFileSync: (_p, data) => {
        written = data;
      },
      writeStdout: (chunk) => stdout.push(chunk),
      spawn: (command) => {
        if (command === "shellcheck") {
          return { status: 0, stdout: "version: 0.11.0\n", stderr: "" };
        }
        return {
          status: 1,
          stdout: "shellcheck.yml:10:1: SC2086 [shellcheck]\n",
          stderr: "",
        };
      },
    },
  );
  assert.equal(rc, 0);
  assert.match(written, /SC2086/u);
  assert.match(stdout.join(""), /\[shellcheck\]/u);
});

test("verifyActionlintShellcheck fails on version mismatch or passing fixture", () => {
  const mismatchOut: string[] = [];
  assert.equal(
    verifyActionlintShellcheck(
      { RUNNER_TEMP: "/tmp" },
      {
        readFileSync: () => SAMPLE_ACTION,
        writeFileSync: () => {},
        writeStdout: (c) => mismatchOut.push(c),
        spawn: () => ({ status: 0, stdout: "version: 0.9.0\n", stderr: "" }),
      },
    ),
    1,
  );
  assert.match(
    mismatchOut.join(""),
    /Expected ShellCheck 0\.11\.0, got 0\.9\.0/u,
  );

  const passOut: string[] = [];
  assert.equal(
    verifyActionlintShellcheck(
      { RUNNER_TEMP: "/tmp" },
      {
        readFileSync: () => SAMPLE_ACTION,
        writeFileSync: () => {},
        writeStdout: (c) => passOut.push(c),
        spawn: (command) =>
          command === "shellcheck"
            ? { status: 0, stdout: "version: 0.11.0\n", stderr: "" }
            : { status: 0, stdout: "", stderr: "" },
      },
    ),
    1,
  );
  assert.match(passOut.join(""), /unexpectedly passed actionlint/u);
});

test("verifyActionlintShellcheck uses a unique temp directory and cleans it up when RUNNER_TEMP is unset", () => {
  const writtenPaths: string[] = [];
  const rc = verifyActionlintShellcheck(
    {},
    {
      readFileSync: () => SAMPLE_ACTION,
      writeFileSync: (targetPath, data) => {
        writtenPaths.push(targetPath);
        fs.writeFileSync(targetPath, data, "utf8");
      },
      writeStdout: () => {},
      spawn: (command) =>
        command === "shellcheck"
          ? { status: 0, stdout: "version: 0.11.0\n", stderr: "" }
          : {
              status: 1,
              stdout: "shellcheck.yml:10:1: SC2086 [shellcheck]\n",
              stderr: "",
            },
    },
  );
  assert.equal(rc, 0);
  assert.equal(writtenPaths.length, 1);
  const [outputPath] = writtenPaths;
  assert.ok(outputPath);
  assert.notEqual(
    outputPath,
    path.join(os.tmpdir(), "actionlint-shellcheck.txt"),
  );
  const tempDir = path.dirname(outputPath);
  assert.equal(path.dirname(tempDir), os.tmpdir());
  assert.match(path.basename(tempDir), /^actionlint-shellcheck-/u);
  assert.equal(fs.existsSync(tempDir), false);
});
