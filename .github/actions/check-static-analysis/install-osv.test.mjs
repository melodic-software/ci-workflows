import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import osvPin from "#osv-scanner-pin" with { type: "json" };

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";

const INSTALL_SCRIPT = path.join(import.meta.dirname, "install-osv.sh");
const INSTALLED_SCRIPT = "actions/check-static-analysis/install-osv.sh";

const printsVersion = (version) => `#!/usr/bin/env bash\necho 'osv-scanner version: ${version}'\n`;
const verifierExiting = (status) =>
  `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"$VERIFIER_ARGS"\nexit ${status}\n`;

const FAKE_CURL = `#!/usr/bin/env bash
set -euo pipefail
out=""
while (($# > 1)); do
  if [[ "$1" == --output ]]; then out="$2"; fi
  shift
done
cp -- "$ASSETS_DIR/\${1##*/}" "$out"
`;

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

function runInstall({ machine = "x86_64", binary, verifier, provenance = "{}\n", corrupt } = {}) {
  const dir = makeTemporaryDirectory("osv-install-");
  const suffix = machine === "x86_64" ? "" : "Arm64";
  const pinned = {
    [`binary${suffix}`]: binary ?? printsVersion(osvPin.version),
    [`verifier${suffix}`]: verifier ?? verifierExiting(0),
    provenance,
  };
  const pin = structuredClone(osvPin);
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content, { mode: 0o755 });
  };
  for (const [name, content] of Object.entries(pinned)) {
    pin[name].sha256 = sha256(content);
    write(`assets/${pin[name].asset}`, name === corrupt ? `${content}tampered\n` : content);
  }
  write("osv-scanner-pin.json", JSON.stringify(pin));
  write(INSTALLED_SCRIPT, fs.readFileSync(INSTALL_SCRIPT, "utf8"));
  write("bin/curl", FAKE_CURL);
  write("bin/uname", `#!/bin/sh\n[ "$1" = -m ] && echo ${machine} || echo Linux\n`);
  write("tmp/verifier-args", "");
  const verifierArgs = path.join(dir, "tmp", "verifier-args");
  const result = spawnSync("bash", [path.join(dir, INSTALLED_SCRIPT)], {
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      RUNNER_TEMP: path.join(dir, "tmp"),
      ASSETS_DIR: path.join(dir, "assets"),
      VERIFIER_ARGS: verifierArgs,
    },
  });
  return { ...result, verifierArgs: fs.readFileSync(verifierArgs, "utf8").trim().split("\n") };
}

for (const [machine, { asset }] of [
  ["x86_64", osvPin.binary],
  ["aarch64", osvPin.binaryArm64],
]) {
  test(`install-osv.sh prints the verified ${machine} binary`, () => {
    const { status, stdout, stderr, verifierArgs } = runInstall({ machine });
    assert.equal(status, 0, stderr);
    assert.equal(path.basename(stdout.trim()), asset);
    const [command, binary, ...options] = verifierArgs;
    assert.deepEqual([command, binary], ["verify-artifact", stdout.trim()]);
    assert.deepEqual(options.slice(2), [
      "--source-uri",
      osvPin.provenance.sourceUri,
      "--source-tag",
      osvPin.provenance.sourceTag,
    ]);
  });
}

for (const { name, options, message } of [
  { name: "a changed binary", options: { corrupt: "binary" }, message: /did NOT match/u },
  { name: "a changed provenance", options: { corrupt: "provenance" }, message: /did NOT match/u },
  { name: "a changed verifier", options: { corrupt: "verifier" }, message: /did NOT match/u },
  { name: "unproven provenance", options: { verifier: verifierExiting(1) }, message: /: OK/u },
  {
    name: "another version",
    options: { binary: printsVersion("0.0.1") },
    message: /expected OSV-Scanner .+, got: osv-scanner version: 0\.0\.1/u,
  },
  { name: "an unsupported machine", options: { machine: "riscv64" }, message: /needs Linux on/u },
]) {
  test(`install-osv.sh refuses ${name}`, () => {
    const { status, stdout, stderr } = runInstall(options);
    assert.notEqual(status, 0);
    assert.equal(stdout, "");
    assert.match(stderr, message);
  });
}
