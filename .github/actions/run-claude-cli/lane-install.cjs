"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { resolveCliVersion } = require("./lane-config.cjs");
const { CLI_PACKAGE, LaneError, writeOutputs } = require("./lane-shared.cjs");

const NPM_REGISTRY = "https://registry.npmjs.org/";
// Signed manifests start at 2.1.89; manifest location and key as
// https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
const RELEASES_URL = "https://downloads.claude.ai/claude-code-releases";
const SIGNING_KEY_URL = "https://downloads.claude.ai/keys/claude-code.asc";
const SIGNING_KEY_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE"; // gitleaks:allow (public key fingerprint)

function mustRun(spawn, what, command, args, options) {
  const result = spawn(command, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    const why = result.error
      ? (result.error.code ?? result.error.message)
      : `exit ${result.status}`;
    throw new LaneError(`${what} failed (${why})`);
  }
  return result;
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let read = fs.readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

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

function signedManifestEntry(spawn, { dir, version, platform }) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    key: path.join(dir, "claude-code.asc"),
    manifest: path.join(dir, "manifest.json"),
    signature: path.join(dir, "manifest.json.sig"),
  };
  const urls = {
    key: SIGNING_KEY_URL,
    manifest: `${RELEASES_URL}/${version}/manifest.json`,
    signature: `${RELEASES_URL}/${version}/manifest.json.sig`,
  };
  for (const name of Object.keys(files)) {
    mustRun(
      spawn,
      `download ${urls[name]}`,
      "curl",
      ["--proto", "=https", "-fsSL", "-o", files[name], urls[name]],
      { cwd: dir },
    );
  }
  const home = fs.mkdtempSync(path.join(dir, "gnupg-"));
  fs.chmodSync(home, 0o700);
  const gpg = ["--batch", "--homedir", home];
  mustRun(spawn, "gpg --import", "gpg", [...gpg, "--import", files.key], {
    cwd: dir,
  });
  const verify = mustRun(
    spawn,
    "gpg --verify of the release manifest",
    "gpg",
    [...gpg, "--status-fd", "1", "--verify", files.signature, files.manifest],
    { cwd: dir },
  );
  const status = String(verify.stdout ?? "").split("\n");
  const goodSig = status.some((line) => line.startsWith("[GNUPG:] GOODSIG "));
  const signedBy = status
    .filter((line) => line.startsWith("[GNUPG:] VALIDSIG "))
    .map((line) => line.trim().split(" ").at(-1));
  if (
    !goodSig ||
    signedBy.length !== 1 ||
    signedBy[0] !== SIGNING_KEY_FINGERPRINT
  ) {
    throw new LaneError(
      `the ${version} release manifest is not signed by key ${SIGNING_KEY_FINGERPRINT}`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(files.manifest, "utf8"));
  } catch {
    throw new LaneError(`the ${version} release manifest is not JSON`);
  }
  if (manifest.version !== version) {
    throw new LaneError(
      `the signed manifest is for ${JSON.stringify(manifest.version)}, not ${version}`,
    );
  }
  const entry = manifest.platforms?.[platform];
  if (!/^[0-9a-f]{64}$/u.test(entry?.checksum ?? "")) {
    throw new LaneError(
      `the signed ${version} manifest has no ${platform} checksum`,
    );
  }
  return entry;
}

function resolveVerifiedBinary({
  prefix,
  version,
  platform,
  platformPackage,
  entry,
  cliPath,
}) {
  const binaryName =
    typeof entry.binary === "string" && entry.binary.length > 0
      ? entry.binary
      : "claude";
  if (!/^[A-Za-z0-9._-]+$/u.test(binaryName)) {
    throw new LaneError(
      `the signed ${version} manifest specifies an invalid ${platform} binary name`,
    );
  }
  const platformDir = path.join(prefix, "node_modules", platformPackage);
  const nativeCandidate = path.join(platformDir, binaryName);
  if (fs.existsSync(nativeCandidate)) {
    const platformRoot = fs.realpathSync(platformDir);
    const nativeReal = fs.realpathSync(nativeCandidate);
    if (!nativeReal.startsWith(`${platformRoot}${path.sep}`)) {
      throw new LaneError(
        `the ${platform} binary resolves outside ${platformPackage}`,
      );
    }
    const checksum = sha256File(nativeReal);
    process.stdout.write(
      `run-claude-cli: ${platform} binary sha256 ${checksum}, signed manifest ${entry.checksum}\n`,
    );
    if (checksum !== entry.checksum) {
      throw new LaneError(
        `the installed ${platform} binary does not match the signed ${version} manifest`,
      );
    }
    fs.chmodSync(nativeReal, 0o755);
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.rmSync(cliPath, { force: true });
    fs.symlinkSync(path.relative(path.dirname(cliPath), nativeReal), cliPath);
    return;
  }
  const checksum = sha256File(fs.realpathSync(cliPath));
  process.stdout.write(
    `run-claude-cli: ${platform} binary sha256 ${checksum}, signed manifest ${entry.checksum}\n`,
  );
  if (checksum !== entry.checksum) {
    throw new LaneError(
      `the installed ${platform} binary does not match the signed ${version} manifest`,
    );
  }
}

function install(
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

module.exports = {
  NPM_REGISTRY,
  SIGNING_KEY_FINGERPRINT,
  install,
};
