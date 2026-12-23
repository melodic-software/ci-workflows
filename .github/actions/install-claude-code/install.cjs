"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
const RELEASES_URL = "https://downloads.claude.ai/claude-code-releases";
const SIGNING_KEY_URL = "https://downloads.claude.ai/keys/claude-code.asc";
const SIGNING_KEY_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE"; // gitleaks:allow (public key fingerprint)

const CURL_OPTIONS =
  "--proto =https -fsSL --connect-timeout 10 --max-time 300 --retry 5 --retry-all-errors --retry-max-time 300".split(
    " ",
  );

class InstallError extends Error {
  constructor(message) {
    super(message);
    this.name = "InstallError";
  }
}

function mustRun(spawn, what, command, args, options) {
  const result = spawn(command, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    const why = result.error
      ? (result.error.code ?? result.error.message)
      : `exit ${result.status}`;
    throw new InstallError(`${what} failed (${why})`);
  }
  return result;
}

function download(spawn, url, file) {
  mustRun(
    spawn,
    `download ${url}`,
    "curl",
    [...CURL_OPTIONS, "-o", file, url],
    {
      cwd: path.dirname(file),
    },
  );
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

function verifyChecksum(file, { version, platform, entry }) {
  const checksum = sha256File(file);
  process.stdout.write(
    `${platform} binary sha256 ${checksum}, signed manifest ${entry.checksum}\n`,
  );
  if (checksum !== entry.checksum) {
    throw new InstallError(
      `the installed ${platform} binary does not match the signed ${version} manifest`,
    );
  }
}

function verifySignature(spawn, { dir, version }) {
  const home = path.basename(fs.mkdtempSync(path.join(dir, "gnupg-")));
  fs.chmodSync(path.join(dir, home), 0o700);
  const gpg = ["--batch", "--homedir", home];
  mustRun(
    spawn,
    "gpg --import",
    "gpg",
    [...gpg, "--import", "claude-code.asc"],
    { cwd: dir },
  );
  const verify = mustRun(
    spawn,
    "gpg --verify of the release manifest",
    "gpg",
    [
      ...gpg,
      "--status-fd",
      "1",
      "--verify",
      "manifest.json.sig",
      "manifest.json",
    ],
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
    throw new InstallError(
      `the ${version} release manifest is not signed by key ${SIGNING_KEY_FINGERPRINT}`,
    );
  }
}

function signedManifestEntry(spawn, { dir, version, platform }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const url of [
    SIGNING_KEY_URL,
    `${RELEASES_URL}/${version}/manifest.json`,
    `${RELEASES_URL}/${version}/manifest.json.sig`,
  ]) {
    download(spawn, url, path.join(dir, path.posix.basename(url)));
  }
  verifySignature(spawn, { dir, version });
  let manifest;
  try {
    manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "manifest.json"), "utf8"),
    );
  } catch {
    throw new InstallError(`the ${version} release manifest is not JSON`);
  }
  if (manifest.version !== version) {
    throw new InstallError(
      `the signed manifest is for ${JSON.stringify(manifest.version)}, not ${version}`,
    );
  }
  const entry = manifest.platforms?.[platform];
  if (!/^[0-9a-f]{64}$/u.test(entry?.checksum ?? "")) {
    throw new InstallError(
      `the signed ${version} manifest has no ${platform} checksum`,
    );
  }
  if (!["claude", "claude.exe"].includes(entry.binary)) {
    throw new InstallError(
      `the signed ${version} manifest specifies an invalid ${platform} binary name`,
    );
  }
  return entry;
}

function resolveVersion(spawn, { wanted, dir }) {
  let version = wanted;
  if (wanted === "latest") {
    const file = path.join(dir, "latest");
    download(spawn, `${RELEASES_URL}/latest`, file);
    version = fs.readFileSync(file, "utf8").trim();
  }
  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new InstallError(
      `the version must be latest or an exact major.minor.patch, got ${JSON.stringify(version)}`,
    );
  }
  return version;
}

function install({
  wanted,
  installDir,
  spawn = spawnSync,
  platform = `${process.platform}-${process.arch}`,
}) {
  fs.mkdirSync(installDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(installDir, "download-"));
  try {
    const version = resolveVersion(spawn, { wanted, dir });
    const entry = signedManifestEntry(spawn, { dir, version, platform });
    const downloaded = path.join(dir, entry.binary);
    download(
      spawn,
      `${RELEASES_URL}/${version}/${platform}/${entry.binary}`,
      downloaded,
    );
    verifyChecksum(downloaded, { version, platform, entry });
    fs.chmodSync(downloaded, 0o755);
    const cliPath = path.join(installDir, entry.binary);
    fs.renameSync(downloaded, cliPath);
    const reported = mustRun(
      spawn,
      `${cliPath} --version`,
      cliPath,
      ["--version"],
      { cwd: installDir },
    );
    process.stdout.write(`${String(reported.stdout).trim()}\n`);
    return { version, cliPath };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (require.main === module) {
  try {
    const { version, cliPath } = install({
      wanted: process.env.CLI_VERSION || "latest",
      installDir: path.resolve(process.env.INSTALL_DIR),
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `cli-version=${version}\ncli-path=${cliPath}\n`,
      );
    }
    if (process.env.GITHUB_PATH) {
      fs.appendFileSync(process.env.GITHUB_PATH, `${path.dirname(cliPath)}\n`);
    }
  } catch (error) {
    process.stdout.write(
      `::error title=install-claude-code::${error.message}\n`,
    );
    process.exitCode = 1;
  }
}

module.exports = {
  InstallError,
  SIGNING_KEY_FINGERPRINT,
  install,
  mustRun,
  signedManifestEntry,
  verifyChecksum,
};
