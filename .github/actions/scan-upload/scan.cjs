"use strict";

const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { escapeData } = require("../../scripts/workflow-commands.cjs");

const SOURCE = "https://github.com/melodic-software/claude-code-plugins.git";
const PINNED_GATE_COMMIT = "c07b3b7956d61ca92742eb196ad5677b076cc6fe";
const PINNED_GATE_SHA256 = "52c3861bd0e7a9e75ebddd29a40a3e805397c87cba9ee283e04370ee604d78c5";
const COMPRESSED = [
  Buffer.from([0x1f, 0x8b]),
  Buffer.from("PK\x03\x04", "latin1"),
  Buffer.from("(\xb5/\xfd", "latin1"),
];
const R2 = "R2 key pair";
const TRACE_ID = /(\\?"trace_?id\\?"\s*:\s*\\?")[0-9a-f]{32}(?=\\?")/giu;
const hideTraceIds = (bytes) =>
  Buffer.from(
    bytes.toString("latin1").replace(TRACE_ID, (_, key) => `${key}${"x".repeat(32)}`),
    "latin1",
  );
const IMPORTS =
  /\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]?([^'")]*)/gmu;

function fetchGate(
  temp,
  { source = SOURCE, commit = PINNED_GATE_COMMIT, expectedSha256 = PINNED_GATE_SHA256 } = {},
) {
  if (!/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error("the gate commit pin must be a 40-hex SHA");
  }
  if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    throw new Error("the gate sha256 pin must be a 64-hex digest");
  }
  const clone = fs.mkdtempSync(path.join(temp, "claude-code-plugins-"));
  const home = fs.mkdtempSync(path.join(temp, "scan-upload-home-"));
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args) =>
    childProcess.execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  git("init", "--quiet", clone);
  git("-C", clone, "fetch", "--quiet", "--depth=1", "--filter=blob:none", source, commit);
  const fetched = git("-C", clone, "rev-parse", "FETCH_HEAD").toString("utf8").trim();
  if (fetched !== commit) {
    throw new Error("the fetched commit does not match the pinned commit SHA");
  }
  const bytes = git("-C", clone, "show", `${commit}:lib/publish-gate.mjs`);
  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error("the fetched gate sha256 digest does not match the pinned digest");
  }
  checkImports(bytes.toString("utf8"));
  const gate = writeGate(bytes, temp);
  process.stdout.write(`scan-upload: publish gate from claude-code-plugins@${commit}\n`);
  return gate;
}

function writeGate(content, temp) {
  const directory = fs.mkdtempSync(path.join(temp, "publish-gate-"));
  const gate = path.join(directory, "publish-gate.mjs");
  fs.writeFileSync(gate, content, { flag: "wx", mode: 0o444 });
  return gate;
}

function checkImports(text) {
  const specifiers = [...text.matchAll(IMPORTS)].map((match) => match[1] ?? match[2] ?? match[3]);
  if (specifiers.some((name) => !name.startsWith("node:")))
    throw new Error("the gate imports more than node builtins");
}

function callerGate(gatePath, temp) {
  const text = fs.readFileSync(path.resolve(gatePath), "utf8");
  checkImports(text);
  return writeGate(text, temp);
}

function scanPaths({ scanLeak, hitFingerprint }, entries, { telemetry = false } = {}) {
  let warned = false;
  let files = 0;
  const judge = (bytes, where, content = false) => {
    let result = scanLeak(bytes);
    if (telemetry && content && result.block === R2) {
      bytes = hideTraceIds(bytes);
      result = scanLeak(bytes);
    }
    const { block, credential, warn } = result;
    if (block) {
      let fingerprint = null;
      try {
        if (typeof hitFingerprint === "function") fingerprint = hitFingerprint(bytes, block, where);
      } catch {}
      return { label: block, credential: Boolean(credential), fingerprint };
    }
    warned ||= Boolean(warn);
    return null;
  };
  const judgeFile = (at, name) => {
    files += 1;
    const bytes = fs.readFileSync(at);
    if (COMPRESSED.some((magic) => bytes.subarray(0, magic.length).equals(magic))) {
      return { label: "a compressed file, whose bytes the scan cannot read" };
    }
    return judge(Buffer.from(name, "utf8"), "a file name") ?? judge(bytes, name, true);
  };
  const walkDirectory = (at, name) => {
    for (const child of fs.readdirSync(at).sort()) {
      const hit = walk(path.join(at, child), name ? `${name}/${child}` : child);
      if (hit) return hit;
    }
    return null;
  };
  const walk = (at, name) => {
    const stat = lstatOrNull(at);
    if (!stat) return { label: "a path the scan cannot read" };
    if (stat.isSymbolicLink()) return { label: "a link, which the upload would follow" };
    if (stat.isDirectory()) return walkDirectory(at, name);
    return stat.isFile() ? judgeFile(at, name) : { label: "a file that is not a regular file" };
  };
  for (const line of entries) {
    const entry = line.trim();
    if (entry === "") continue;
    if (entry.startsWith("!") || /[*?[\]{}]/u.test(entry)) {
      return {
        withheld: {
          label: "a glob or exclude pattern, which the scan cannot follow",
        },
        warned,
        files,
      };
    }
    const stat = lstatOrNull(entry);
    if (stat === null) continue;
    const hit = walk(entry, stat.isDirectory() ? "" : path.basename(entry));
    if (hit) return { withheld: hit, warned, files };
  }
  return { withheld: null, warned, files };
}

function lstatOrNull(at) {
  try {
    return fs.lstatSync(at);
  } catch {
    return null;
  }
}

async function scan(env, gatePath) {
  try {
    const temp = env.RUNNER_TEMP || os.tmpdir();
    const gate = gatePath ?? (env.SCAN_GATE ? callerGate(env.SCAN_GATE, temp) : fetchGate(temp));
    const gateModule = await import(pathToFileURL(gate).href);
    if (typeof gateModule.scanLeak !== "function") throw new Error("the gate exports no scanLeak");
    return scanPaths(gateModule, String(env.SCAN_PATHS ?? "").split(/\r?\n/u), {
      telemetry: env.SCAN_TELEMETRY === "true",
    });
  } catch (error) {
    const withheld = { label: `no finished scan (${error.name})`, credential: false };
    return { withheld, warned: false, files: 0 };
  }
}

function summarizeHit(env, fingerprint) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const heading = env.SCAN_WITHHOLDS ? `hit: ${env.SCAN_WITHHOLDS}` : "withheld the upload";
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### scan-upload ${heading}\n\n${fingerprint}\n`);
  } catch {}
}

function reportWithheld(env, { label, credential, fingerprint }) {
  let hit = "";
  if (fingerprint) {
    summarizeHit(env, fingerprint);
    hit = `; hit: ${escapeData(String(fingerprint).replace(/^- /u, "").trim())}`;
  }
  const rotate = credential ? ". Rotate this credential" : "";
  process.stdout.write(
    `::error::scan-upload: ${label}; ${env.SCAN_WITHHOLDS || "nothing is uploaded"}${rotate}${hit}\n`,
  );
}

async function main(env = process.env, gatePath = null) {
  const { withheld, warned, files } = await scan(env, gatePath);
  if (withheld) {
    reportWithheld(env, withheld);
    return 1;
  }
  if (warned)
    process.stdout.write(
      "::warning::scan-upload: a password or secret assignment in an upload file; not blocking, check it is no real credential\n",
    );
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, "clean=true\n");
  process.stdout.write(`scan-upload: ${files} file(s) clean\n`);
  return 0;
}

module.exports = {
  PINNED_GATE_COMMIT,
  PINNED_GATE_SHA256,
  checkImports,
  fetchGate,
  main,
  scanPaths,
};

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error.stack}\n`);
      process.exitCode = 1;
    },
  );
}
