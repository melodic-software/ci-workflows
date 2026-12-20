"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { install, LaneError, SIGNING_KEY_FINGERPRINT } = require("./lane.cjs");

const NATIVE = "native claude binary\n";
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const AUDIT_OK =
  "audited 2 packages in 1s\n\n2 packages have verified registry signatures\n\n";
const GPG_OK = [
  "[GNUPG:] NEWSIG",
  "[GNUPG:] GOODSIG BAA929FF1A7ECACE Anthropic Claude Code Release Signing <security@anthropic.com>",
  `[GNUPG:] VALIDSIG ${SIGNING_KEY_FINGERPRINT} 2026-10-19 1792434757 0 4 0 1 10 00 ${SIGNING_KEY_FINGERPRINT}`,
  "",
].join("\n");

function createInstallWorld({ installed = NATIVE, platformBinary }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-install-sec-"));
  const output = path.join(dir, "output");
  const calls = [];
  const spawn = (command, args, opts) => {
    calls.push({ command, args, cwd: opts.cwd });
    if (command === "npm" && args[0] === "--version") {
      return { status: 0, stdout: "10.9.9\n" };
    }
    if (command === "npm" && args[0] === "view") {
      return { status: 0, stdout: "2.1.400\n" };
    }
    if (command === "npm" && args[0] === "install") {
      const modules = path.join(
        args[args.indexOf("--prefix") + 1],
        "node_modules",
      );
      const version = args.at(-1).split("@").at(-1);
      for (const name of ["claude-code", "claude-code-linux-x64"]) {
        const pkg = path.join(modules, "@anthropic-ai", name);
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(
          path.join(pkg, "package.json"),
          JSON.stringify({ version }),
        );
      }
      if (platformBinary !== undefined) {
        fs.writeFileSync(
          path.join(
            modules,
            "@anthropic-ai",
            "claude-code-linux-x64",
            "claude",
          ),
          platformBinary,
          { mode: 0o644 },
        );
      }
      const bin = path.join(modules, "@anthropic-ai", "claude-code", "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "claude.exe"), installed, {
        mode: 0o755,
      });
      fs.mkdirSync(path.join(modules, ".bin"));
      fs.symlinkSync(
        "../@anthropic-ai/claude-code/bin/claude.exe",
        path.join(modules, ".bin", "claude"),
      );
      return { status: 0 };
    }
    if (command === "npm" && args[0] === "audit") {
      return { status: 0, stdout: AUDIT_OK };
    }
    if (command === "curl") {
      const file = args[args.indexOf("-o") + 1];
      const url = args.at(-1);
      const version = url.split("/").at(-2);
      const body = url.endsWith("manifest.json")
        ? JSON.stringify({
            version,
            platforms: {
              "linux-x64": { binary: "claude", checksum: sha256(NATIVE) },
            },
          })
        : "data";
      fs.writeFileSync(file, body);
      return { status: 0 };
    }
    if (command === "gpg" && args.includes("--import")) {
      return { status: 0 };
    }
    if (command === "gpg" && args.includes("--verify")) {
      return { status: 0, stdout: GPG_OK };
    }
    if (command.endsWith("/.bin/claude")) {
      return { status: 0, stdout: "2.1.400 (Claude Code)\n" };
    }
    throw new Error(`unexpected spawn ${command} ${args.join(" ")}`);
  };
  const env = {
    LANE_CLI_VERSION_INPUT: "2.1.400",
    LANE_WORK_DIR: dir,
    GITHUB_OUTPUT: output,
  };
  return {
    dir,
    calls,
    run: () => install(env, { spawn, platform: "linux-x64" }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("install links and executes the verified platform binary under --ignore-scripts without running postinstall", (t) => {
  const world = createInstallWorld({
    installed: "#!/bin/sh\nexit 1\n",
    platformBinary: NATIVE,
  });
  t.after(world.cleanup);
  world.run();
  const npmInstall = world.calls.find(
    (c) => c.command === "npm" && c.args[0] === "install",
  );
  assert.ok(npmInstall.args.includes("--ignore-scripts"));
  const cliPath = path.join(world.dir, "cli", "node_modules", ".bin", "claude");
  assert.equal(
    fs.realpathSync(cliPath),
    fs.realpathSync(
      path.join(
        world.dir,
        "cli",
        "node_modules",
        "@anthropic-ai",
        "claude-code-linux-x64",
        "claude",
      ),
    ),
  );
  assert.equal(fs.statSync(fs.realpathSync(cliPath)).mode & 0o111, 0o111);
});

test("install refuses a tampered platform binary before executing --version", (t) => {
  const world = createInstallWorld({
    installed: NATIVE,
    platformBinary: "tampered-native\n",
  });
  t.after(world.cleanup);
  assert.throws(
    world.run,
    (error) =>
      error instanceof LaneError &&
      /does not match the signed 2\.1\.400 manifest/u.test(error.message),
  );
  assert.equal(
    world.calls.some((c) => c.command.endsWith("/.bin/claude")),
    false,
  );
});
