import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  installTouchedPackageDependencies,
  lockfileProblem,
  manifestProblem,
  touchedNpmPackages,
} from "./tools/package-deps.mjs";

const INTEGRITY = `sha512-${"A".repeat(86)}==`;

/** @param {Record<string, string>} files */
function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-pkgs-"));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/**
 * A git repository whose one commit (`HEAD`, the base) holds `files`.
 * @param {Record<string, string>} files
 */
function baseRepo(files) {
  const dir = tree(files);
  const emptyConfig = path.join(dir, ".git-empty-config");
  fs.writeFileSync(emptyConfig, "");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["add", "--", ...Object.keys(files)], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: dir, env });
  return dir;
}

/** @param {string} name */
const emptyLock = (name) =>
  JSON.stringify({ name, lockfileVersion: 3, packages: { "": { name } } });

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

test("lockfileProblem accepts only public registry tarballs with sha512 integrity hashes", () => {
  const lock = (entry) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/x": entry },
    });
  const tarball = "https://registry.npmjs.org/x/-/x-1.0.0.tgz";
  const notTarball =
    "node_modules/x is not a public npm registry tarball with an integrity hash";

  assert.equal(
    lockfileProblem(lock({ resolved: tarball, integrity: INTEGRITY })),
    "",
  );
  for (const entry of [
    { resolved: tarball },
    { resolved: "file:../x", link: true },
    { resolved: "git+ssh://git@example.invalid/x.git", integrity: INTEGRITY },
    { resolved: tarball, integrity: `sha1-${"A".repeat(27)}=` },
    { resolved: tarball, integrity: "sha512-a" },
    { resolved: tarball, integrity: `sha512-${"A".repeat(86)}=` },
    { resolved: tarball, integrity: `${INTEGRITY} sha1-a` },
    { resolved: tarball, integrity: [INTEGRITY] },
  ]) {
    assert.equal(
      lockfileProblem(lock(entry)),
      notTarball,
      JSON.stringify(entry),
    );
  }
  assert.match(
    lockfileProblem(JSON.stringify({ lockfileVersion: 1 })),
    /no packages map/u,
  );
  assert.match(lockfileProblem("{"), /not valid JSON/u);
  for (const key of [
    "node_modules/../../x",
    "node_modules/..",
    "node_modules/.",
    "node_modules/@s/..",
    "node_modules/x/node_modules/..",
    "packages/x",
  ]) {
    assert.equal(
      lockfileProblem(
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": {},
            [key]: { resolved: tarball, integrity: INTEGRITY },
          },
        }),
      ),
      `${key} is not a node_modules path`,
      key,
    );
  }
  assert.equal(
    lockfileProblem(
      lock({
        resolved: tarball,
        integrity: INTEGRITY,
        dependencies: { y: "^1.0.0" },
        peerDependencies: { z: "npm:z@2" },
      }),
    ),
    "",
  );
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    assert.equal(
      lockfileProblem(
        lock({
          resolved: tarball,
          integrity: INTEGRITY,
          [field]: { y: "git+https://example.invalid/y.git" },
        }),
      ),
      `node_modules/x ${field}.y is not a registry version range`,
    );
  }
  assert.equal(
    lockfileProblem(
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies: { y: "file:../y" } } },
      }),
    ),
    "root dependencies.y is not a registry version range",
  );
});

test("manifestProblem accepts only registry ranges, dist-tags and npm aliases", () => {
  const deps = (spec, field = "dependencies") =>
    JSON.stringify({ name: "p", [field]: { x: spec } });

  for (const spec of [
    "1.2.3",
    "^1.2.3",
    "~1.2",
    "1.x",
    ">=1 <2 || 3",
    "*",
    "",
    "latest",
    "npm:@scope/pkg@^1.0.0",
    "npm:pkg",
  ]) {
    assert.equal(manifestProblem(deps(spec)), "", spec);
  }
  for (const spec of [
    "git+https://example.invalid/x.git",
    "github:owner/x",
    "owner/x",
    "https://example.invalid/x.tgz",
    "file:../x",
    "link:../x",
    "npm:x@git+https://example.invalid/x.git",
    "./x",
    "../x",
    ".",
    "..",
    "npm:..",
    "npm:x@..",
  ]) {
    assert.equal(
      manifestProblem(deps(spec)),
      "dependencies.x is not a registry version range",
      spec,
    );
  }
  for (const field of [
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    assert.equal(
      manifestProblem(deps("file:../x", field)),
      `${field}.x is not a registry version range`,
    );
  }
  for (const field of [
    "overrides",
    "bundleDependencies",
    "bundledDependencies",
    "workspaces",
  ]) {
    assert.equal(
      manifestProblem(JSON.stringify({ [field]: {} })),
      `package.json sets ${field}`,
    );
  }
  assert.match(
    manifestProblem(JSON.stringify({ dependencies: { x: 1 } })),
    /dependencies\.x/u,
  );
  assert.match(
    manifestProblem(JSON.stringify({ dependencies: "x" })),
    /not an object/u,
  );
  assert.match(manifestProblem("null"), /not an object/u);
  assert.match(manifestProblem("{"), /not valid JSON/u);
});

test("installTouchedPackageDependencies installs only from base-branch manifests and reports what it skips", () => {
  const gitManifest = JSON.stringify({
    name: "p",
    dependencies: { x: "git+https://example.invalid/x.git" },
  });
  const dir = baseRepo({
    "done/package.json": "{}",
    "done/package-lock.json": "{}",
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
    "offline/package-lock.json": JSON.stringify({
      name: "offline",
      lockfileVersion: 3,
      packages: {
        "": { name: "offline", dependencies: { z: "1.0.0" } },
        "node_modules/z": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/z/-/z-1.0.0.tgz",
          integrity: INTEGRITY,
        },
      },
    }),
    "nodeps/package.json": JSON.stringify({ name: "nodeps" }),
    "nodeps/package-lock.json": emptyLock("nodeps"),
    "stale/package.json": JSON.stringify({ name: "stale" }),
    "stale/package-lock.json": emptyLock("stale"),
    "gitdep/package.json": gitManifest,
    "gitdep/package-lock.json": emptyLock("p"),
    "edited/package.json": JSON.stringify({ name: "edited" }),
    "edited/package-lock.json": emptyLock("edited"),
    "editedlock/package.json": JSON.stringify({ name: "editedlock" }),
    "editedlock/package-lock.json": emptyLock("editedlock"),
    "linked/package.json": JSON.stringify({ name: "linked" }),
    "linked/package-lock.json": emptyLock("linked"),
    "broken/package.json": JSON.stringify({ name: "broken" }),
    "broken/package-lock.json": emptyLock("broken"),
    "gone/package.json": JSON.stringify({ name: "gone" }),
    "gone/package-lock.json": emptyLock("gone"),
  });
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };
  for (const pkg of [
    "done",
    "local",
    "offline",
    "nodeps",
    "stale",
    "gitdep",
    "edited",
    "editedlock",
    "linked",
    "broken",
    "newpkg",
  ]) {
    write(`${pkg}/a.ts`, "");
  }
  write("done/node_modules/x/package.json", "{}");
  write("edited/package.json", gitManifest);
  write("editedlock/package-lock.json", `${emptyLock("editedlock")}\n`);
  write("newpkg/package.json", JSON.stringify({ name: "newpkg" }));
  write("newpkg/package-lock.json", emptyLock("newpkg"));
  fs.rmSync(path.join(dir, "linked", "package.json"));
  fs.symlinkSync(
    path.join(dir, "nodeps", "package.json"),
    path.join(dir, "linked", "package.json"),
  );
  fs.rmSync(path.join(dir, "broken", "package-lock.json"));
  write("broken/package-lock.json/inner", "");
  fs.symlinkSync(path.join(dir, "nodeps"), path.join(dir, "symdir"));
  fs.symlinkSync(
    path.join(dir, "stale", "missing"),
    path.join(dir, "stale", "node_modules"),
  );
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-runner-temp-"));
  try {
    const lines = [];
    const { installed, links } = installTouchedPackageDependencies(
      dir,
      "HEAD",
      [
        "broken/a.ts",
        "done/a.ts",
        "edited/a.ts",
        "editedlock/a.ts",
        "gitdep/a.ts",
        "linked/a.ts",
        "local/a.ts",
        "newpkg/a.ts",
        "nodeps/a.ts",
        "offline/a.ts",
        "stale/a.ts",
        "symdir/a.ts",
        "gone/removed.ts",
      ],
      {
        ...process.env,
        npm_config_offline: "true",
        RUNNER_TEMP: runnerTemp,
      },
      { log: (line) => lines.push(line) },
    );

    assert.deepEqual(installed, ["done", "nodeps", "stale"]);
    assert.deepEqual(links, []);
    for (const pkg of [
      "nodeps",
      "stale",
      "offline",
      "edited",
      "editedlock",
      "gitdep",
      "linked",
      "local",
      "newpkg",
    ]) {
      assert.equal(
        fs.lstatSync(path.join(dir, pkg, "node_modules"), {
          throwIfNoEntry: false,
        }),
        undefined,
        pkg,
      );
    }
    assert.ok(
      fs.lstatSync(path.join(dir, "done", "node_modules")).isDirectory(),
    );
    const skipped = lines.filter((line) => line.includes(" not installed: "));
    const prefix = "[warn] biome: dependencies of";
    assert.deepEqual(skipped.slice(0, 7), [
      `${prefix} broken not installed: package-lock.json differs from the base branch`,
      `${prefix} edited not installed: package.json differs from the base branch`,
      `${prefix} editedlock not installed: package-lock.json differs from the base branch`,
      `${prefix} gitdep not installed: dependencies.x is not a registry version range`,
      `${prefix} linked not installed: package.json differs from the base branch`,
      `${prefix} local not installed: node_modules/y is not a public npm registry tarball with an integrity hash`,
      `${prefix} newpkg not installed: package.json is not a regular file on the base branch`,
    ]);
    assert.match(
      skipped[7] ?? "",
      /^\[warn\] biome: dependencies of offline not installed: npm ci failed/u,
    );
    assert.deepEqual(skipped.slice(8), [
      `${prefix} symdir not installed: the package directory is reached through a symlink`,
    ]);
    assert.ok(
      fs.existsSync(path.join(runnerTemp, "sa-deps-npm-cache")),
      "npm uses the cache under RUNNER_TEMP",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("installTouchedPackageDependencies passes the allow settings only to an npm that knows them", {
  skip: process.platform === "win32",
}, () => {
  /** @param {string} answer what the stand-in npm reports for each allow setting */
  const run = (answer) => {
    const dir = baseRepo({
      "pkg/package.json": JSON.stringify({ name: "pkg" }),
      "pkg/package-lock.json": emptyLock("pkg"),
    });
    fs.writeFileSync(path.join(dir, "pkg", "a.ts"), "");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "npm"),
      [
        "#!/bin/sh",
        `if [ "$1" = config ]; then shift 2; for k in "$@"; do echo "$k=${answer}"; done; exit 0; fi`,
        'echo "$@" > "$(dirname "$0")/ci-args"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      const lines = [];
      const { installed } = installTouchedPackageDependencies(
        dir,
        "HEAD",
        ["pkg/a.ts"],
        {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          RUNNER_TEMP: dir,
        },
        { log: (line) => lines.push(line) },
      );
      assert.deepEqual(installed, ["pkg"]);
      return {
        args: fs.readFileSync(path.join(bin, "ci-args"), "utf8").trim(),
        lines,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const base =
    "ci --ignore-scripts --no-audit --no-fund --fetch-timeout=30000 --fetch-retries=1";

  assert.deepEqual(run("all"), {
    args: `${base} --allow-git=none --allow-remote=none --allow-file=none --allow-directory=none`,
    lines: [],
  });
  assert.deepEqual(run("undefined"), {
    args: base,
    lines: [
      "[warn] biome: dependencies of pkg: this npm has no allow-git settings, so it ran without them",
    ],
  });
});

test("installTouchedPackageDependencies stops installing when its time budget is used up", () => {
  const dir = tree({
    "pkg/package.json": "{}",
    "pkg/package-lock.json": "{}",
    "pkg/a.ts": "",
  });
  try {
    const lines = [];
    let clock = 0;
    const { installed } = installTouchedPackageDependencies(
      dir,
      "HEAD",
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
    assert.deepEqual(lines, [
      "[warn] biome: dependencies of pkg not installed: the dependency install time budget is used up",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
