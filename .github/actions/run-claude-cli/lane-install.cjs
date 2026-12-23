"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  InstallError,
  SIGNING_KEY_FINGERPRINT,
  mustRun,
  signedManifestEntry,
  verifyChecksum,
} = require("../install-claude-code/install.cjs");
const { resolveCliVersion } = require("./lane-config.cjs");
const { CLI_PACKAGE, LaneError, writeOutputs } = require("./lane-shared.cjs");

const NPM_REGISTRY = "https://registry.npmjs.org/";

function verifyInstalledTree(prefix, version, platformPackage) {
  const modules = path.join(prefix, "node_modules");
  const allowed = new Set([".bin", ".package-lock.json", "@anthropic-ai"]);
  const extra = fs.readdirSync(modules).filter((name) => !allowed.has(name));
  const scoped = fs.readdirSync(path.join(modules, "@anthropic-ai")).sort();
  const expected = [CLI_PACKAGE, platformPackage]
    .map((name) => name.split("/")[1])
    .sort();
  if (extra.length > 0 || scoped.join(",") !== expected.join(",")) {
    throw new LaneError(
      `the install tree holds ${[...extra, ...scoped].join(", ")}, not exactly ${CLI_PACKAGE} and ${platformPackage}`,
    );
  }
  for (const name of [CLI_PACKAGE, platformPackage]) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modules, name, "package.json"), "utf8"),
    );
    if (manifest.version !== version) {
      throw new LaneError(
        `${name} installed at ${manifest.version}, not ${version}`,
      );
    }
  }
}

function auditSignatures(spawn, { cwd, prefix, registry }) {
  const audit = mustRun(
    spawn,
    "npm audit signatures",
    "npm",
    ["audit", "signatures", registry, "--color=false", "--prefix", prefix],
    { cwd },
  );
  const report = String(audit.stdout ?? "");
  if (
    !/^audited 2 packages in /mu.test(report) ||
    !/^2 packages have verified registry signatures$/mu.test(report)
  ) {
    throw new LaneError(
      `npm audit signatures did not verify both ${CLI_PACKAGE} packages: ${JSON.stringify(report.trim())}`,
    );
  }
  return report.match(/^audited .*$/mu)[0];
}

function resolveVerifiedBinary({
  prefix,
  version,
  platform,
  platformPackage,
  entry,
  cliPath,
}) {
  const platformDir = path.join(prefix, "node_modules", platformPackage);
  const nativeCandidate = path.join(platformDir, entry.binary);
  if (fs.existsSync(nativeCandidate)) {
    const platformRoot = fs.realpathSync(platformDir);
    const nativeReal = fs.realpathSync(nativeCandidate);
    if (!nativeReal.startsWith(`${platformRoot}${path.sep}`)) {
      throw new LaneError(
        `the ${platform} binary resolves outside ${platformPackage}`,
      );
    }
    verifyChecksum(nativeReal, { version, platform, entry });
    fs.chmodSync(nativeReal, 0o755);
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.rmSync(cliPath, { force: true });
    fs.symlinkSync(path.relative(path.dirname(cliPath), nativeReal), cliPath);
    return;
  }
  verifyChecksum(fs.realpathSync(cliPath), { version, platform, entry });
}

function installFromNpm(
  env,
  { spawn = spawnSync, platform = `${process.platform}-${process.arch}` } = {},
) {
  const registry = `--registry=${NPM_REGISTRY}`;
  const cwd = env.LANE_WORK_DIR;
  const npmVersion = mustRun(spawn, "npm --version", "npm", ["--version"], {
    cwd,
  });
  process.stdout.write(
    `run-claude-cli: npm ${String(npmVersion.stdout).trim()}\n`,
  );
  const version = resolveCliVersion(env.LANE_CLI_VERSION_INPUT, () => {
    const view = spawn("npm", ["view", registry, CLI_PACKAGE, "version"], {
      cwd,
      encoding: "utf8",
    });
    if (view.status !== 0)
      throw new LaneError(`npm view ${CLI_PACKAGE} version failed`);
    return view.stdout;
  });
  const platformPackage = `${CLI_PACKAGE}-${platform}`;
  const prefix = path.join(cwd, "cli");
  fs.mkdirSync(prefix, { recursive: true });
  mustRun(
    spawn,
    `npm install ${CLI_PACKAGE}@${version}`,
    "npm",
    [
      "install",
      registry,
      "--ignore-scripts",
      "--save-exact",
      "--no-audit",
      "--no-fund",
      "--prefix",
      prefix,
      `${CLI_PACKAGE}@${version}`,
    ],
    { cwd, stdio: ["ignore", "ignore", "inherit"] },
  );
  process.stdout.write(`run-claude-cli: Claude Code CLI ${version}\n`);
  verifyInstalledTree(prefix, version, platformPackage);
  const audited = auditSignatures(spawn, { cwd, prefix, registry });
  process.stdout.write(
    `run-claude-cli: npm audit signatures: ${audited}, both verified\n`,
  );

  const entry = signedManifestEntry(spawn, {
    dir: path.join(cwd, "cli-manifest"),
    version,
    platform,
  });
  const cliPath = path.join(prefix, "node_modules", ".bin", "claude");
  resolveVerifiedBinary({
    prefix,
    version,
    platform,
    platformPackage,
    entry,
    cliPath,
  });
  const reported = mustRun(
    spawn,
    `${cliPath} --version`,
    cliPath,
    ["--version"],
    { cwd },
  );
  process.stdout.write(`run-claude-cli: ${String(reported.stdout).trim()}\n`);
  writeOutputs(env.GITHUB_OUTPUT, {
    "cli-version": version,
    "cli-path": cliPath,
  });
}

function install(env, options) {
  try {
    installFromNpm(env, options);
  } catch (error) {
    if (error instanceof InstallError) throw new LaneError(error.message);
    throw error;
  }
}

module.exports = {
  NPM_REGISTRY,
  SIGNING_KEY_FINGERPRINT,
  install,
};
