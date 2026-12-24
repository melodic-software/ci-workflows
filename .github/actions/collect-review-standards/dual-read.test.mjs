import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  DEFAULT_STANDARDS_REPOSITORY,
  parseStandardsRepositoryFromAutomationJson,
} from "../_shared/standards-opt-in.mjs";

const COLLECT_MJS = path.join(import.meta.dirname, "collect.mjs");
const NAMED_SH = path.join(import.meta.dirname, "..", "download-standards", "named.sh");

function parseGithubOutputs(filePath) {
  const result = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      result[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return result;
}

test("parseStandardsRepositoryFromAutomationJson matches download-standards/named.sh across JSON matrix", () => {
  const jsonMatrix = [
    [
      "json plain match",
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "melodic-software/standards" },
      }),
    ],
    [
      "json mixed case and BOM",
      `\uFEFF${JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "Melodic-Software/Standards" },
      })}`,
    ],
    [
      "json explicit none",
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "none" },
      }),
    ],
    [
      "json other repo",
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "acme/standards" },
      }),
    ],
    ["json missing conventions", JSON.stringify({ schemaVersion: 1 })],
    [
      "json non-string standardsRepository",
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: true },
      }),
    ],
    ["json false without quotes", JSON.stringify({ conventions: { standardsRepository: false } })],
    ["json blank", JSON.stringify({ conventions: { standardsRepository: "" } })],
    [
      "json with spaces around the name",
      JSON.stringify({ conventions: { standardsRepository: " melodic-software/standards " } }),
    ],
    ...["\n", "\r\n", "\u0000"].map((ending) => [
      `json with ${JSON.stringify(ending)} after the name`,
      JSON.stringify({
        conventions: { standardsRepository: `melodic-software/standards${ending}` },
      }),
    ]),
  ];

  for (const [label, jsonText] of jsonMatrix) {
    const jsParsed = parseStandardsRepositoryFromAutomationJson(jsonText);
    const shRun = spawnSync("bash", [NAMED_SH], {
      input: jsonText,
      encoding: "utf8",
    });
    const shValue = shRun.stdout.replace(/\r?\n$/u, "");
    assert.equal(jsParsed.value, shValue, `${label}: parsed value mismatch`);
    const expectedMatch =
      jsParsed.value.toLowerCase() === DEFAULT_STANDARDS_REPOSITORY.toLowerCase();
    assert.equal(
      shRun.status === 0,
      expectedMatch,
      `${label}: exit code parity mismatch (status=${shRun.status})`,
    );
    if (!expectedMatch) {
      assert.match(
        shRun.stderr,
        /automation\.json#conventions\.standardsRepository \/ docs\/conventions\/source-control\.yaml names /u,
        `${label}: stderr must name both automation.json and source-control.yaml`,
      );
    }
  }
});

test("collect.mjs opt-in reads automation.json conventions.standardsRepository first and falls back to source-control.yaml", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "collect-opt-in-dual-"));
  try {
    const outputsFile = path.join(workspace, "github-output.txt");
    const writeFile = (rel, content) => {
      const target = path.join(workspace, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
    };

    writeFile(
      "automation.json",
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "melodic-software/standards" },
      }),
    );
    writeFile("docs/conventions/source-control.yaml", "standards_repository: none\n");
    fs.writeFileSync(outputsFile, "", "utf8");
    const automationWins = spawnSync(process.execPath, [COLLECT_MJS, "opt-in"], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        REPOSITORY: "external-org/demo",
        GITHUB_OUTPUT: outputsFile,
      },
    });
    assert.equal(automationWins.status, 0, automationWins.stderr);
    assert.equal(parseGithubOutputs(outputsFile)["opted-in"], "true");
    assert.equal(parseGithubOutputs(outputsFile).reason, "explicit-opt-in");

    writeFile("automation.json", JSON.stringify({ schemaVersion: 1 }));
    fs.writeFileSync(outputsFile, "", "utf8");
    const yamlFallback = spawnSync(process.execPath, [COLLECT_MJS, "opt-in"], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        REPOSITORY: "melodic-software/demo",
        GITHUB_OUTPUT: outputsFile,
      },
    });
    assert.equal(yamlFallback.status, 0, yamlFallback.stderr);
    assert.equal(parseGithubOutputs(outputsFile)["opted-in"], "false");
    assert.equal(parseGithubOutputs(outputsFile).reason, "explicit-opt-out");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
