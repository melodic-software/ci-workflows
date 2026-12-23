"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  SIGNING_KEY_FINGERPRINT,
} = require("../install-claude-code/install.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const { LaneError, install } = require("./lane.cjs");
const { root } = require("./lane-test-helpers.cjs");

const BINARY = "claude binary\n";
const CHECKSUM = crypto.createHash("sha256").update(BINARY).digest("hex");
const SIGNED = {
  status: 0,
  stdout: `[GNUPG:] GOODSIG x\n[GNUPG:] VALIDSIG ${SIGNING_KEY_FINGERPRINT}\n`,
};
const REPORTED = { status: 0, stdout: "2.1.400 (Claude Code)\n" };

function installWorld(options = {}) {
  const {
    input = "latest",
    binary = BINARY,
    gpg = SIGNED,
    cli = REPORTED,
    missing = "",
  } = options;
  const dir = fs.mkdtempSync(path.join(root, "install-"));
  const output = path.join(dir, "output");
  const commands = [];
  const bodyOf = (url) => {
    if (url.endsWith("/latest")) return "2.1.400\n";
    if (url.endsWith("/manifest.json"))
      return JSON.stringify({
        version: url.split("/").at(-2),
        platforms: { "linux-x64": { binary: "claude", checksum: CHECKSUM } },
      });
    return url.endsWith("/claude") ? binary : "data";
  };
  const spawn = (command, args) => {
    commands.push(command);
    if (command === missing) return { error: { code: "ENOENT" } };
    if (command === "curl") {
      fs.writeFileSync(args[args.indexOf("-o") + 1], bodyOf(args.at(-1)));
      return { status: 0 };
    }
    if (command === "gpg")
      return args.includes("--verify") ? gpg : { status: 0 };
    return cli;
  };
  const env = {
    LANE_CLI_VERSION_INPUT: input,
    LANE_WORK_DIR: dir,
    GITHUB_OUTPUT: output,
  };
  return {
    cliPath: path.join(dir, "cli", "claude"),
    commands,
    output,
    run: () => install(env, { spawn, platform: "linux-x64" }),
  };
}

const actionDefault = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
).runs.steps.find(({ id }) => id === "install").env.LANE_CLI_VERSION_INPUT;

for (const [input, version] of [
  [actionDefault, "2.1.400"],
  ["", "2.1.400"],
  ["2.1.305", "2.1.305"],
]) {
  test(`cli-version "${input}" installs ${version} in the tree that the leg locks`, () => {
    const world = installWorld({ input });
    world.run();
    assert.equal(fs.readFileSync(world.cliPath, "utf8"), BINARY);
    assert.equal(world.commands.at(-1), world.cliPath);
    assert.equal(world.commands.includes("npm"), false);
    assert.equal(
      fs.readFileSync(world.output, "utf8"),
      `cli-version=${version}\ncli-path=${world.cliPath}\n`,
    );
  });
}

for (const [name, options, pattern] of [
  ["a changed binary", { binary: "changed\n" }, /does not match the signed/u],
  [
    "a bad manifest signature",
    { gpg: { status: 1, stdout: "" } },
    /gpg --verify of the release manifest failed/u,
  ],
  [
    "a CLI whose --version fails",
    { cli: { status: 1, stdout: "" } },
    /--version failed/u,
  ],
  [
    "a version range",
    { input: "2.1" },
    /exact major\.minor\.patch, got "2\.1"/u,
  ],
  ["no gpg on the runner", { missing: "gpg" }, /gpg --import failed \(ENOENT/u],
  ["no curl on the runner", { missing: "curl" }, /download .* \(ENOENT\)/u],
]) {
  test(`install fails closed on ${name}`, () => {
    const world = installWorld(options);
    assert.throws(
      world.run,
      (error) => error instanceof LaneError && pattern.test(error.message),
    );
    assert.equal(fs.existsSync(world.output), false);
  });
}
