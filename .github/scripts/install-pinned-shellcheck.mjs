import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ACTION_FILE = path.join(REPO_ROOT, ".github", "actions", "shellcheck", "action.yml");
const INSTALL_SCRIPT = path.join(REPO_ROOT, ".github", "actions", "_shared", "install-release.sh");

function readPin(text, pattern, label) {
  const match = pattern.exec(text);
  if (!match?.[1]) {
    throw new Error(`missing ${label} in ${ACTION_FILE}`);
  }
  return match[1].trim();
}

const actionText = fs.readFileSync(ACTION_FILE, "utf8");
const version = readPin(
  actionText,
  /^\s*version:[\s\S]*?^\s*default:\s*([0-9.]+)\s*$/mu,
  "version",
);
const sha256Amd64 = readPin(
  actionText,
  /^\s*sha256:[\s\S]*?^\s*default:\s*([0-9a-f]{64})\s*$/mu,
  "sha256",
);
const sha256Arm64 = readPin(actionText, /^\s*SHA256_ARM64:\s*([0-9a-f]{64})\s*$/mu, "SHA256_ARM64");

execFileSync("bash", [INSTALL_SCRIPT], {
  stdio: "inherit",
  env: {
    ...process.env,
    BIN: "shellcheck",
    URL: `https://github.com/koalaman/shellcheck/releases/download/v${version}/shellcheck-v${version}.linux.x86_64.tar.gz`,
    SHA256: sha256Amd64,
    URL_ARM64: `https://github.com/koalaman/shellcheck/releases/download/v${version}/shellcheck-v${version}.linux.aarch64.tar.gz`,
    SHA256_ARM64: sha256Arm64,
    ARCHIVE_MEMBER: `shellcheck-v${version}/shellcheck`,
  },
});
