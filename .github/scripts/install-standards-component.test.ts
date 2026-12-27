import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { installStandardsComponent } from "./install-standards-component.ts";
import temporaryDirectories from "./temporary-directories.cjs";

const { makeTemporaryDirectory } = temporaryDirectories;

async function withNpm(
  script: string,
  body: (fixture: { standardsRoot: string; callsFile: string }) => Promise<void>,
): Promise<void> {
  const root = makeTemporaryDirectory("install-component-");
  const component = path.join(root, "components", "some-policy");
  fs.mkdirSync(component, { recursive: true });
  fs.writeFileSync(path.join(component, "check.mjs"), "");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/bash\n${script}\n`, {
    mode: 0o755,
  });
  const inherited = process.env.PATH;
  process.env.PATH = `${bin}:${inherited ?? ""}`;
  try {
    await body({ standardsRoot: root, callsFile: path.join(root, "calls") });
  } finally {
    process.env.PATH = inherited;
  }
}

const target = { component: "some-policy", entry: "check.mjs" };

test("npm installs the component without running its scripts, and retries a failed download", async () => {
  await withNpm(`echo "$@" >"$(dirname "$0")/../calls"`, async ({ standardsRoot, callsFile }) => {
    assert.deepEqual(await installStandardsComponent({ ...target, standardsRoot }), {});
    const directory = path.join(standardsRoot, "components", "some-policy");
    assert.equal(
      fs.readFileSync(callsFile, "utf8"),
      `ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000 --prefix ${directory}\n`,
    );
  });
});

test("a failed or endless npm run is reported with the component and the cause", async () => {
  await withNpm("echo registry is down >&2; exit 1", async ({ standardsRoot }) => {
    assert.equal(
      (await installStandardsComponent({ ...target, standardsRoot })).problem,
      "npm ci failed in standards components/some-policy: registry is down",
    );
  });
  await withNpm("sleep 60", async ({ standardsRoot }) => {
    const started = Date.now();
    assert.match(
      (await installStandardsComponent({ ...target, standardsRoot, timeoutSeconds: 0.2 }))
        .problem ?? "",
      /some-policy: no result within 0\.2 s$/u,
    );
    assert.ok(Date.now() - started < 30_000, "its child process is stopped too");
  });
});

test("a missing checkout or entry file is reported before npm runs", async () => {
  await withNpm("exit 0", async ({ standardsRoot }) => {
    for (const missing of [
      { ...target, standardsRoot: "" },
      { ...target, standardsRoot, entry: "gone.mjs" },
    ]) {
      assert.match(
        (await installStandardsComponent(missing)).problem ?? "",
        /is missing from the melodic-software\/standards checkout/u,
      );
    }
  });
});

test("reuses cached node_modules by package-lock hash without invoking npm twice", async () => {
  await withNpm(
    `orig="$*"
prefix=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then prefix="$2"; shift 2; else shift; fi
done
mkdir -p "$prefix/node_modules/demo"
echo "$orig" >>"$(dirname "$0")/../calls"`,
    async ({ standardsRoot, callsFile }) => {
      const compDir = path.join(standardsRoot, "components", "some-policy");
      fs.writeFileSync(path.join(compDir, "package.json"), '{"name":"some-policy"}\n');
      fs.writeFileSync(path.join(compDir, "package-lock.json"), '{"lockfileVersion":3}\n');
      const cacheRoot = makeTemporaryDirectory("install-component-cache-");
      const prevCache = process.env.STANDARDS_COMPONENT_CACHE_DIR;
      process.env.STANDARDS_COMPONENT_CACHE_DIR = cacheRoot;
      try {
        assert.deepEqual(await installStandardsComponent({ ...target, standardsRoot }), {});
        assert.equal(fs.existsSync(path.join(compDir, "node_modules", "demo")), true);
        fs.rmSync(path.join(compDir, "node_modules"), { recursive: true, force: true });
        assert.deepEqual(await installStandardsComponent({ ...target, standardsRoot }), {});
        assert.equal(fs.existsSync(path.join(compDir, "node_modules", "demo")), true);
        const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean);
        assert.equal(calls.length, 1);
      } finally {
        if (prevCache === undefined) delete process.env.STANDARDS_COMPONENT_CACHE_DIR;
        else process.env.STANDARDS_COMPONENT_CACHE_DIR = prevCache;
      }
    },
  );
});

test("components installed together keep their own result", async () => {
  await withNpm(
    `case "$*" in *broken-policy*) echo no such package >&2; exit 1 ;; esac`,
    async ({ standardsRoot }) => {
      const broken = path.join(standardsRoot, "components", "broken-policy");
      fs.mkdirSync(broken);
      fs.writeFileSync(path.join(broken, target.entry), "");
      assert.deepEqual(
        await Promise.all(
          [target.component, "broken-policy"].map((component) =>
            installStandardsComponent({ ...target, component, standardsRoot }),
          ),
        ),
        [{}, { problem: "npm ci failed in standards components/broken-policy: no such package" }],
      );
    },
  );
});
