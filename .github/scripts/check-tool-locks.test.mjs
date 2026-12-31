import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { LOCK_ROOT, PIN_OF_LOCK } from "./renew-check-tool-locks.mjs";
import workflowYaml from "./workflow-yaml.cjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const INSTALLER = ".github/actions/run-automation-core/install-check-tools.sh";
const RENEW = path.join(import.meta.dirname, "renew-check-tool-locks.mjs");
const NPM_TOOLS = ["ast-grep", "biome", "knip", "pyright"];
const HOST_TOOLS = ["bash", "awk", "cp", "dirname", "install", "ln", "mkdir", "mktemp", "rm"];

const read = (...parts) => fs.readFileSync(path.resolve(REPO_ROOT, ...parts), "utf8");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-tool-locks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function toolPath(dir, hostTools) {
  const bin = path.join(dir, "path");
  fs.mkdirSync(bin);
  const which = 'for tool; do command -v "$tool"; done';
  const found = execFileSync("bash", ["-c", which, "_", ...hostTools], { encoding: "utf8" });
  for (const file of found.trim().split("\n")) {
    fs.symlinkSync(file, path.join(bin, path.basename(file)));
  }
  return bin;
}

function installTools(root, dir, bin, tool, env = {}) {
  return spawnSync(path.join(bin, "bash"), [path.join(root, INSTALLER)], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: bin, HOME: dir, RUNNER_TEMP: dir, AUTOMATION_CHECK_TOOLS: tool, ...env },
  });
}

function lockedVersion(lock) {
  const dir = path.join(LOCK_ROOT, lock);
  if (!NPM_TOOLS.includes(lock)) {
    const [name] = read(dir, "requirements.in").split("==");
    return new RegExp(`^${name}==(\\S+)`, "mu").exec(read(dir, "requirements.txt"))[1];
  }
  const [name] = Object.keys(JSON.parse(read(dir, "package.json")).dependencies);
  return JSON.parse(read(dir, "package-lock.json")).packages[`node_modules/${name}`].version;
}

function pinnedVersion({ file, version }) {
  if (version.regex) return new RegExp(version.regex, "mu").exec(read(file))[1];
  let value = workflowYaml.parseWorkflow(read(file));
  for (const key of version.split(".").slice(1)) value = value[key];
  return String(value);
}

test("each lock holds the version that the version-bump policy pins", () => {
  const { tools, afterBump } = workflowYaml.parseWorkflow(read(".github/version-bump/policy.yaml"));
  for (const [lock, pin] of Object.entries(PIN_OF_LOCK)) {
    assert.equal(lockedVersion(lock), pinnedVersion(tools[pin]), lock);
  }
  assert.deepEqual(afterBump, [["node", ".github/scripts/renew-check-tool-locks.mjs"]]);
});

test("each npm tool is installed by npm ci --ignore-scripts from its committed lock", (t) => {
  for (const tool of NPM_TOOLS) {
    const dir = temporary(t);
    const bin = toolPath(dir, HOST_TOOLS);
    const npm = `#!/bin/sh\nprintf '%s\\n' "$*" >"${dir}/args"\nmkdir -p node_modules/.bin\n: >"node_modules/.bin/${tool}"\n`;
    fs.writeFileSync(path.join(bin, "npm"), `${npm}/bin/chmod +x "node_modules/.bin/${tool}"\n`, {
      mode: 0o755,
    });
    const run = installTools(REPO_ROOT, dir, bin, tool);
    assert.equal(run.stderr, "", tool);
    assert.equal(
      read(dir, "args"),
      "ci --ignore-scripts --no-audit --no-fund --no-update-notifier\n",
    );
    assert.equal(
      read(dir, "ci-workflows", `npm-${tool}`, "package-lock.json"),
      read(LOCK_ROOT, tool, "package-lock.json"),
    );
  }
});

test("each PyPI tool is installed from requirements that carry hashes", (t) => {
  for (const tool of fs.readdirSync(path.join(REPO_ROOT, LOCK_ROOT))) {
    if (NPM_TOOLS.includes(tool)) continue;
    const dir = temporary(t);
    const bin = toolPath(dir, HOST_TOOLS);
    fs.writeFileSync(path.join(bin, "uv"), `#!/bin/sh\nprintf '%s\\n' "$*" >>"${dir}/args"\n`, {
      mode: 0o755,
    });
    const run = installTools(REPO_ROOT, dir, bin, tool);
    assert.equal(run.stderr, "", tool);
    const lock = path.join(REPO_ROOT, LOCK_ROOT, tool, "requirements.txt");
    assert.match(read(dir, "args"), new RegExp(`--require-hashes --requirement ${lock}\n`, "u"));
    const requirements = read(LOCK_ROOT, tool, "requirements.txt").replaceAll("\\\n", " ");
    for (const line of requirements.split("\n").filter((entry) => /^\w/u.test(entry))) {
      assert.match(line, /==.+--hash=sha256:[\da-f]{64}/u);
    }
  }
});

function copiedInstaller(dir) {
  const root = path.join(dir, "copy");
  for (const folder of [".github/actions/run-automation-core", ".github/actions/_shared"]) {
    fs.cpSync(path.join(REPO_ROOT, folder), path.join(root, folder), { recursive: true });
  }
  return root;
}

const WRONG_DIGEST = Buffer.alloc(64).toString("base64");

async function serve(t, file) {
  const server = createServer((_request, response) => response.end(fs.readFileSync(file)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/demo.tgz`;
}

test("a changed npm hash stops the installation and names the tool", async (t) => {
  const dir = temporary(t);
  const root = copiedInstaller(dir);
  const source = path.join(dir, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
  const env = { npm_config_cache: path.join(dir, "cache"), npm_config_fetch_retries: "0" };
  const options = { encoding: "utf8", env: { ...process.env, ...env } };
  const tarball = execFileSync("npm", ["pack", source, "--pack-destination", dir], options).trim();
  const resolved = await serve(t, path.join(dir, tarball));
  const manifest = { name: "locked", version: "1.0.0", dependencies: { demo: "1.0.0" } };
  const demo = { version: "1.0.0", resolved, integrity: `sha512-${WRONG_DIGEST}` };
  const packages = { "": manifest, "node_modules/demo": demo };
  const lockDir = path.join(root, LOCK_ROOT, "biome");
  fs.writeFileSync(path.join(lockDir, "package.json"), JSON.stringify(manifest));
  const lock = { name: "locked", version: "1.0.0", lockfileVersion: 3, requires: true, packages };
  fs.writeFileSync(path.join(lockDir, "package-lock.json"), JSON.stringify(lock));
  fs.rmSync(env.npm_config_cache, { recursive: true, force: true });

  const bin = toolPath(dir, [...HOST_TOOLS, "node", "npm", "sh"]);
  const installer = [path.join(root, INSTALLER)];
  const run = promisify(execFile)(path.join(bin, "bash"), installer, {
    cwd: dir,
    env: { PATH: bin, HOME: dir, RUNNER_TEMP: dir, AUTOMATION_CHECK_TOOLS: "biome", ...env },
  });
  await assert.rejects(run, (error) => {
    assert.match(error.stderr, /EINTEGRITY/u);
    assert.match(error.stderr, /::error::check tool 'biome': .+committed hash/u);
    return error.code === 1;
  });
});

const BUILD_WHEEL = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as wheel:
    wheel.writestr("ruff-1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: ruff\\nVersion: 1.0\\n")
    wheel.writestr("ruff-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
    wheel.writestr("ruff-1.0.dist-info/RECORD", "")
`;

test("a changed PyPI hash stops the installation and names the tool", (t) => {
  const dir = temporary(t);
  const root = copiedInstaller(dir);
  execFileSync("python3", ["-I", "-c", BUILD_WHEEL, path.join(dir, "ruff-1.0-py3-none-any.whl")]);
  const requirements = `ruff==1.0 --hash=sha256:${"0".repeat(64)}\n`;
  fs.writeFileSync(path.join(root, LOCK_ROOT, "ruff", "requirements.txt"), requirements);

  const bin = toolPath(dir, [...HOST_TOOLS, "python3"]);
  const env = { PIP_NO_INDEX: "1", PIP_FIND_LINKS: dir };
  const run = installTools(root, dir, bin, "ruff", env);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /DO NOT MATCH THE HASHES/u);
  assert.match(run.stderr, /::error::check tool 'ruff': .+committed hash/u);
});

test("the version-bump hook renews the locks of the raised pins and no other", (t) => {
  const dir = temporary(t);
  fs.cpSync(path.join(REPO_ROOT, LOCK_ROOT), path.join(dir, LOCK_ROOT), { recursive: true });
  const bin = toolPath(dir, ["sh"]);
  for (const command of ["npm", "uv"]) {
    const script = `#!/bin/sh\nprintf '%s %s\\n' ${command} "$*" >>"${dir}/calls"\n`;
    fs.writeFileSync(path.join(bin, command), script, { mode: 0o755 });
  }
  const bumps = [
    { name: "biome-static-analysis", version: "9.9.9" },
    { name: "ruff", version: "8.8.8" },
    { name: "shfmt", version: "7.7.7" },
  ];
  execFileSync(process.execPath, [RENEW], {
    cwd: dir,
    env: { PATH: bin, VERSION_BUMP_READY: JSON.stringify(bumps) },
  });
  const renewed = (...parts) => fs.readFileSync(path.join(dir, LOCK_ROOT, ...parts), "utf8");
  assert.equal(
    JSON.parse(renewed("biome", "package.json")).dependencies["@biomejs/biome"],
    "9.9.9",
  );
  assert.equal(renewed("ruff", "requirements.in"), "ruff==8.8.8\n");
  assert.deepEqual(read(dir, "calls").trim().split("\n"), [
    "npm install --package-lock-only --ignore-scripts --no-audit --no-fund",
    "uv pip compile --no-config --universal --python-version 3.11 --upgrade --generate-hashes requirements.in -o requirements.txt",
  ]);
});
