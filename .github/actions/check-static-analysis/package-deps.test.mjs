import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  installTouchedPackageDependencies,
  lockfileProblem,
  touchedNpmPackages,
} from "./tools/package-deps.mjs";

/** @param {Record<string, string>} files */
function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-pkgs-"));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

test("touchedNpmPackages picks the nearest package with a lockfile for each changed file", () => {
  const dir = tree({
    "package.json": "{}",
    "package-lock.json": "{}",
    "tools/a/package.json": "{}",
    "tools/a/package-lock.json": "{}",
    "tools/b/package.json": "{}",
  });
  try {
    assert.deepEqual(
      touchedNpmPackages(dir, [
        "tools/a/src/deep/x.test.ts",
        "tools/a/y.ts",
        "tools/b/src/z.ts",
      ]),
      ["tools/a"],
    );
    assert.deepEqual(touchedNpmPackages(dir, ["scripts/root.mjs"]), ["."]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lockfileProblem accepts only public registry tarballs with integrity hashes", () => {
  const lock = (entry) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/x": entry },
    });
  const tarball = "https://registry.npmjs.org/x/-/x-1.0.0.tgz";

  assert.equal(
    lockfileProblem(lock({ resolved: tarball, integrity: "sha512-a" })),
    "",
  );
  assert.match(
    lockfileProblem(lock({ resolved: tarball })),
    /node_modules\/x/u,
  );
  assert.match(
    lockfileProblem(lock({ resolved: "file:../x", link: true })),
    /node_modules\/x/u,
  );
  assert.match(
    lockfileProblem(
      lock({
        resolved: "git+ssh://git@example.invalid/x.git",
        integrity: "sha512-a",
      }),
    ),
    /node_modules\/x/u,
  );
  assert.match(
    lockfileProblem(JSON.stringify({ lockfileVersion: 1 })),
    /no packages map/u,
  );
  assert.match(lockfileProblem("{"), /not valid JSON/u);
});

test("installTouchedPackageDependencies keeps installed dependencies and reports what it skips", () => {
  const dir = tree({
    "done/package.json": "{}",
    "done/package-lock.json": "{}",
    "done/node_modules/x/package.json": "{}",
    "local/package.json": "{}",
    "local/package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/y": { resolved: "file:../y", link: true },
      },
    }),
    "offline/package.json": JSON.stringify({
      name: "offline",
      dependencies: { z: "1.0.0" },
    }),
    "nodeps/package.json": JSON.stringify({ name: "nodeps" }),
    "nodeps/package-lock.json": JSON.stringify({
      name: "nodeps",
      lockfileVersion: 3,
      packages: { "": { name: "nodeps" } },
    }),
    "offline/package-lock.json": JSON.stringify({
      name: "offline",
      lockfileVersion: 3,
      packages: {
        "": { name: "offline", dependencies: { z: "1.0.0" } },
        "node_modules/z": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/z/-/z-1.0.0.tgz",
          integrity: "sha512-AAAA",
        },
      },
    }),
  });
  const emptyCache = fs.mkdtempSync(path.join(os.tmpdir(), "sa-empty-cache-"));
  try {
    const lines = [];
    const installed = installTouchedPackageDependencies(
      dir,
      ["done/a.ts", "local/b.ts", "offline/c.ts", "nodeps/d.ts"],
      {
        ...process.env,
        npm_config_cache: emptyCache,
        npm_config_offline: "true",
        RUNNER_TEMP: emptyCache,
      },
      { log: (line) => lines.push(line) },
    );

    assert.deepEqual(installed, ["done", "nodeps"]);
    assert.equal(
      fs.lstatSync(path.join(dir, "nodeps", "node_modules"), {
        throwIfNoEntry: false,
      }),
      undefined,
    );
    assert.equal(
      fs.existsSync(path.join(dir, "offline", "node_modules")),
      false,
    );
    assert.ok(
      fs.lstatSync(path.join(dir, "done", "node_modules")).isDirectory(),
    );
    assert.equal(fs.existsSync(path.join(dir, "local", "node_modules")), false);
    assert.equal(lines.length, 2);
    assert.equal(
      lines[0],
      "[warn] biome: dependencies of local not installed: node_modules/y is not a public npm registry tarball with an integrity hash",
    );
    assert.match(
      lines[1],
      /^\[warn\] biome: dependencies of offline not installed: npm ci failed/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyCache, { recursive: true, force: true });
  }
});

test("installTouchedPackageDependencies stops installing when its time budget is used up", () => {
  const dir = tree({ "pkg/package.json": "{}", "pkg/package-lock.json": "{}" });
  try {
    const lines = [];
    let clock = 0;
    const installed = installTouchedPackageDependencies(
      dir,
      ["pkg/a.ts"],
      process.env,
      {
        log: (line) => lines.push(line),
        now: () => {
          clock += 300_000;
          return clock;
        },
      },
    );

    assert.deepEqual(installed, []);
    assert.match(
      lines.join("\n"),
      /pkg not installed: the dependency install time budget is used up/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
