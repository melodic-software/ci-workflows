#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CACHE_SCHEMA_VERSION = "v1";

export function resolveRepoRoot(startDir = path.dirname(fileURLToPath(import.meta.url))) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, ".github", "osv-scanner-pin.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Unable to locate repository root containing .github/osv-scanner-pin.json from ${startDir}`,
      );
    }
    dir = parent;
  }
}

function readActionInputDefault(filePath, inputName) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/u);
  const start = lines.indexOf(`  ${inputName}:`);
  if (start === -1) {
    throw new Error(`Missing input '${inputName}' in ${filePath}`);
  }
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}\S/u.test(lines[i])) break;
    const match = lines[i].match(/^ {4}default:\s*['"]?([^'"#]+?)['"]?\s*$/u);
    if (match) return match[1].trim();
  }
  throw new Error(`Missing default for input '${inputName}' in ${filePath}`);
}

function readActionRegexField(filePath, pattern, label) {
  const content = fs.readFileSync(filePath, "utf8");
  const match = pattern.exec(content);
  if (!match?.[1]) {
    throw new Error(`Missing ${label} in ${filePath}`);
  }
  return match[1].trim();
}

export function collectToolPinManifest(repoRoot = resolveRepoRoot()) {
  const actionsDir = path.join(repoRoot, ".github", "actions");
  const osvPinPath = path.join(repoRoot, ".github", "osv-scanner-pin.json");
  const osvPin = JSON.parse(fs.readFileSync(osvPinPath, "utf8"));
  const nodeVersionPath = path.join(repoRoot, ".node-version");
  const nodeVersion = fs.readFileSync(nodeVersionPath, "utf8").trim().replace(/^v/u, "");
  const setupUvPath = path.join(actionsDir, "setup-uv", "action.yml");

  const inputPins = (action, inputs) =>
    Object.fromEntries(
      inputs.map((input) => [
        `${action}.${input}`,
        readActionInputDefault(path.join(actionsDir, action, "action.yml"), input),
      ]),
    );

  const arm64Digests = Object.fromEntries(
    ["actionlint", "editorconfig-checker", "gitleaks", "shellcheck", "typos", "zizmor"].map(
      (action) => {
        const digests = fs
          .readFileSync(path.join(actionsDir, action, "action.yml"), "utf8")
          .matchAll(/^\s+SHA256_ARM64:\s*([0-9a-f]{64})\s*$/gmu);
        return [
          `${action}.sha256-arm64`,
          [...new Set(Array.from(digests, (match) => match[1]))].join(","),
        ];
      },
    ),
  );

  const optionalPins = {};
  const addOptional = (key, readFn) => {
    try {
      const value = readFn();
      if (value) optionalPins[key] = value;
    } catch {}
  };
  addOptional("automation-core.lock-sha256", () =>
    crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(repoRoot, "package-lock.json")))
      .digest("hex")
      .slice(0, 16),
  );
  addOptional("install-lychee.version", () =>
    readActionInputDefault(path.join(actionsDir, "install-lychee", "action.yml"), "version"),
  );
  addOptional("install-lychee.sha256", () =>
    readActionInputDefault(path.join(actionsDir, "install-lychee", "action.yml"), "sha256"),
  );
  addOptional("shfmt.version", () =>
    readActionInputDefault(path.join(actionsDir, "shfmt", "action.yml"), "version"),
  );
  addOptional("shfmt.sha256", () =>
    readActionInputDefault(path.join(actionsDir, "shfmt", "action.yml"), "sha256"),
  );
  addOptional("pyright.version", () =>
    readActionInputDefault(path.join(actionsDir, "pyright", "action.yml"), "version"),
  );
  addOptional("ruff.version", () =>
    readActionInputDefault(path.join(actionsDir, "ruff", "action.yml"), "version"),
  );
  addOptional("biome.version", () =>
    readActionRegexField(
      path.join(actionsDir, "check-static-analysis", "tools", "biome.mjs"),
      /PINNED_BIOME_VERSION\s*=\s*"([^"]+)"/u,
      "biome version",
    ),
  );

  const raw = {
    ...arm64Digests,
    ...optionalPins,
    ...inputPins("actionlint", ["version", "sha256", "shellcheck-version", "shellcheck-sha256"]),
    ...inputPins("check-comment-lint", ["python-version"]),
    ...inputPins("check-jsonschema", ["version", "python-version"]),
    ...inputPins("editorconfig-checker", ["version", "sha256"]),
    ...inputPins("gitleaks", ["version", "sha256"]),
    "node.version": nodeVersion,
    "osv-scanner.version": String(osvPin.version ?? ""),
    "osv-scanner.binary.sha256": String(osvPin.binary?.sha256 ?? ""),
    "osv-scanner.binary-arm64.sha256": String(osvPin.binaryArm64?.sha256 ?? ""),
    "osv-scanner.provenance.sha256": String(osvPin.provenance?.sha256 ?? ""),
    "osv-scanner.verifier.version": String(osvPin.verifier?.version ?? ""),
    "osv-scanner.verifier.sha256": String(osvPin.verifier?.sha256 ?? ""),
    "osv-scanner.verifier-arm64.sha256": String(osvPin.verifierArm64?.sha256 ?? ""),
    "setup-uv.version": readActionRegexField(
      setupUvPath,
      /^\s+version:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$/mu,
      "setup-uv version",
    ),
    "setup-uv.checksum": readActionRegexField(setupUvPath, /([0-9a-f]{64})/u, "setup-uv checksum"),
    "setup-uv.checksum-arm64": readActionRegexField(
      setupUvPath,
      /'Linux\/ARM64' && '([0-9a-f]{64})'/u,
      "setup-uv ARM64 checksum",
    ),
    ...inputPins("shellcheck", ["version", "sha256"]),
    ...inputPins("typos", ["version", "sha256"]),
    ...inputPins("zizmor", ["version", "sha256"]),
  };

  const sorted = {};
  const byName = Object.entries(raw).sort(([name], [other]) => (name < other ? -1 : 1));
  for (const [key, val] of byName) {
    if (!val) {
      throw new Error(`Empty tool pin value for '${key}'`);
    }
    sorted[key] = val;
  }
  return sorted;
}

export function computeToolCacheKey(opts) {
  const runnerOs = String(opts.runnerOs || "").trim();
  const runnerArch = String(opts.runnerArch || "").trim();
  if (!runnerOs || !runnerArch) {
    throw new Error("runnerOs and runnerArch are required");
  }
  const manifest = collectToolPinManifest(opts.repoRoot ?? resolveRepoRoot());
  const manifestHash = crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const restorePrefix = `run-checks-tools-${runnerOs}-${runnerArch}-${CACHE_SCHEMA_VERSION}-`;
  const cacheKey = `${restorePrefix}${manifestHash.slice(0, 16)}`;
  return { cacheKey, restorePrefix, manifestHash, manifest };
}

function main() {
  const result = computeToolCacheKey({
    runnerOs: process.env.RUNNER_OS || "",
    runnerArch: process.env.RUNNER_ARCH || "",
  });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `${[
        `cache-key=${result.cacheKey}`,
        `restore-prefix=${result.restorePrefix}`,
        `manifest-hash=${result.manifestHash}`,
      ].join("\n")}\n`,
      "utf8",
    );
  }
  process.stdout.write(`${result.cacheKey}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
