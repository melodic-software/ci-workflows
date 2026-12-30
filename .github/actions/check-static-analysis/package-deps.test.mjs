import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { installTouchedPackageDependencies, touchedNpmPackages } from "./tools/package-deps.mjs";
import { lockfileProblem, manifestProblem } from "./tools/package-policy.mjs";
import { installOnce, makeInstallDir } from "./tools/package-store.mjs";

const INTEGRITY = `sha512-${"A".repeat(86)}==`;

function tree(files) {
  const dir = makeTemporaryDirectory("sa-pkgs-");
  writeFiles(dir, files);
  return dir;
}

const ALL_ALLOW = ["allow-git", "allow-remote", "allow-file", "allow-directory"];
const DEFAULT_BASE = { ref: "HEAD", branch: "main", defaultBranch: "main" };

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
      touchedNpmPackages(dir, ["tools/a/src/deep/x.test.ts", "tools/a/y.ts", "tools/b/src/z.ts"]),
      ["tools/a"],
    );
    assert.deepEqual(touchedNpmPackages(dir, ["scripts/root.mjs"]), ["."]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two installs of the same packages at the same time leave one complete copy", (t) => {
  const store = makeTemporaryDirectory("sa-package-store-");
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const env = { AUTOMATION_SA_PACKAGES_CACHE_DIR: store };
  const installAfter = (before) => {
    const stageDir = makeInstallDir(env);
    writeFiles(stageDir, { "package-lock.json": "{}" });
    const install = () => {
      before();
      writeFiles(stageDir, { "node_modules/x/package.json": "{}" });
      return "";
    };
    return installOnce({ stageDir, env, options: {}, install });
  };
  let first;
  const second = installAfter(() => {
    first = installAfter(() => {});
  });
  assert.deepEqual(second, first);
  assert.deepEqual(fs.readdirSync(store), [path.basename(second.stageDir)]);
  assert.ok(fs.existsSync(path.join(second.stageDir, "node_modules/x/package.json")));
});

test("lockfileProblem accepts only public registry tarballs with sha512 integrity hashes", () => {
  const lock = (entry) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/x": entry },
    });
  const tarball = "https://registry.npmjs.org/x/-/x-1.0.0.tgz";
  const notTarball = "node_modules/x is not a public npm registry tarball with an integrity hash";

  assert.equal(lockfileProblem(lock({ resolved: tarball, integrity: INTEGRITY })), "");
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
    assert.equal(lockfileProblem(lock(entry)), notTarball, JSON.stringify(entry));
  }
  assert.match(lockfileProblem(JSON.stringify({ lockfileVersion: 1 })), /no packages map/u);
  assert.match(lockfileProblem("{"), /not valid JSON/u);
  for (const key of [
    "node_modules/../../x",
    "node_modules/..",
    "node_modules/.",
    "node_modules/@s/..",
    "node_modules/x/node_modules/..",
    "node_modules/a\\..\\..\\x",
    "node_modules/c:x",
    "node_modules/@c:/x",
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

test("lockfileProblem accepts a bundled package only on request and only if a locked package lists it", () => {
  const hashed = { resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz", integrity: INTEGRITY };
  const locked = { ...hashed, bundleDependencies: ["y"] };
  const bundled = { version: "1.0.0", inBundle: true };
  const problemOf = (packages, allowBundled = true) =>
    lockfileProblem(JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }), {
      allowRootFields: true,
      allowBundled,
    });
  const x = "node_modules/x";
  const y = `${x}/node_modules/y`;
  const z = `${y}/node_modules/z`;

  assert.equal(problemOf({ [x]: locked, [y]: bundled, [z]: bundled }), "");
  const scoped = { ...hashed, bundleDependencies: ["@s/y"] };
  assert.equal(problemOf({ [x]: scoped, [`${x}/node_modules/@s/y`]: bundled }), "");
  assert.match(
    problemOf({ [x]: locked, [y]: bundled }, false),
    /^node_modules\/x\/node_modules\/y is not/u,
  );
  const needsY = { dependencies: { y: "1.0.0" } };
  for (const packages of [
    { [x]: hashed, [y]: bundled },
    { [x]: { ...hashed, ...needsY }, [y]: bundled },
    { [x]: { ...hashed, bundleDependencies: "y" }, [y]: bundled },
    {
      [x]: { ...hashed, bundleDependencies: ["real-name"] },
      [y]: { ...bundled, name: "real-name" },
    },
    {
      [x]: { ...hashed, bundleDependencies: ["w"] },
      [`${x}/node_modules/w`]: { ...bundled, ...needsY },
      [y]: bundled,
    },
    { [x]: hashed, [y]: { ...bundled, bundleDependencies: ["z"] }, [z]: bundled },
    { "": { ...locked, bundleDependencies: ["x"] }, [x]: bundled },
    { "node_modules/w": { resolved: "undefined", link: true }, undefined: {}, [x]: bundled },
    { [y]: bundled },
    { [x]: { version: "1.0.0", bundleDependencies: ["y"] }, [y]: bundled },
    { [x]: { resolved: "w", link: true }, w: locked, [y]: bundled },
    { [x]: { resolved: "w", link: true }, w: locked, "w/node_modules/y": bundled },
    {
      [x]: { resolved: "my-node_modules/w", link: true },
      "my-node_modules/w": locked,
      "my-node_modules/w/node_modules/y": bundled,
    },
    { [x]: locked, [y]: { ...bundled, inBundle: "true" } },
    { [x]: locked, [y]: { ...bundled, integrity: INTEGRITY } },
    { [x]: locked, [y]: { ...bundled, resolved: "https://packages.example.invalid/y.tgz" } },
    { [x]: locked, [y]: { ...bundled, link: true } },
  ]) {
    assert.match(
      problemOf(packages),
      /is not a public npm registry tarball|has no address and no hash/u,
      JSON.stringify(packages),
    );
  }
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
    "x.tgz",
    "1 || x.tar",
    "x.tar.gz",
    "npm:x@x.TGZ",
  ]) {
    assert.equal(
      manifestProblem(deps(spec)),
      "dependencies.x is not a registry version range",
      spec,
    );
  }
  for (const field of ["devDependencies", "optionalDependencies", "peerDependencies"]) {
    assert.equal(
      manifestProblem(deps("file:../x", field)),
      `${field}.x is not a registry version range`,
    );
  }
  for (const field of ["overrides", "bundleDependencies", "bundledDependencies", "workspaces"]) {
    assert.equal(manifestProblem(JSON.stringify({ [field]: {} })), `package.json sets ${field}`);
  }
  for (const name of ["../x", ".x", "a\\b", "@s/../x", "c:x"]) {
    assert.equal(
      manifestProblem(JSON.stringify({ dependencies: { [name]: "1.0.0" } })),
      "dependencies names a package that is not a valid npm name",
      name,
    );
  }
  assert.equal(manifestProblem(JSON.stringify({ dependencies: { "@s/x-y.z_~": "1" } })), "");
  assert.match(manifestProblem(JSON.stringify({ dependencies: { x: 1 } })), /dependencies\.x/u);
  assert.match(manifestProblem(JSON.stringify({ dependencies: "x" })), /not an object/u);
  assert.match(manifestProblem("null"), /not an object/u);
  assert.match(manifestProblem("{"), /not valid JSON/u);
});

test("installTouchedPackageDependencies installs only from base-branch manifests and reports what it skips", () => {
  const gitManifest = JSON.stringify({
    name: "p",
    dependencies: { x: "git+https://example.invalid/x.git" },
  });
  const { dir } = initFixtureRepo({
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
  fs.symlinkSync(path.join(dir, "stale", "missing"), path.join(dir, "stale", "node_modules"));
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-runner-temp-"));
  try {
    const lines = [];
    const { installed, links } = installTouchedPackageDependencies(
      dir,
      DEFAULT_BASE,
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
    assert.ok(
      fs.lstatSync(path.join(dir, "stale", "node_modules")).isSymbolicLink(),
      "a broken link stays until there is something to link",
    );
    for (const pkg of [
      "nodeps",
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
    assert.ok(fs.lstatSync(path.join(dir, "done", "node_modules")).isDirectory());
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

function stubNpmRepo(pkgs, known) {
  const { dir } = initFixtureRepo(
    Object.fromEntries(
      pkgs.flatMap((pkg) => [
        [`${pkg}/package.json`, JSON.stringify({ name: pkg })],
        [`${pkg}/package-lock.json`, emptyLock(pkg)],
      ]),
    ),
  );
  for (const pkg of pkgs) fs.writeFileSync(path.join(dir, pkg, "a.ts"), "");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const knownCase = known && known.length > 0 ? `${known.join("|")}) echo "$k=none" ;; ` : "";
  fs.writeFileSync(
    path.join(bin, "npm"),
    [
      "#!/bin/sh",
      'log="$(dirname "$0")"',
      `if [ "$1" = config ]; then echo x >> "$log/config-calls"; ${known ? "" : "exit 1; "}shift 2; for k in "$@"; do v="$(printenv "npm_config_$(echo "$k" | tr - _)")"; if [ -n "$v" ]; then echo "$k=$v"; continue; fi; case "$k" in ${knownCase}*) echo "$k=undefined" ;; esac; done; exit 0; fi`,
      'echo "$@" >> "$log/ci-args"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    RUNNER_TEMP: dir,
  };
  const read = (name) =>
    fs.existsSync(path.join(bin, name))
      ? fs.readFileSync(path.join(bin, name), "utf8").trim().split("\n")
      : [];
  return { dir, env, read };
}

const POSIX_ONLY = { skip: process.platform === "win32" };

test(
  "installTouchedPackageDependencies installs only with an npm that knows every allow setting",
  POSIX_ONLY,
  () => {
    const ci =
      "ci --workspaces=false --ignore-scripts --no-audit --no-fund --fetch-timeout=30000 --fetch-retries=1 --allow-git=none --allow-remote=none --allow-file=none --allow-directory=none";
    const skipped = (reason) => [
      `[warn] biome: dependencies of a not installed: ${reason}`,
      `[warn] biome: dependencies of b not installed: ${reason}`,
    ];
    for (const [known, installedPkgs, ciArgs, lines] of [
      [ALL_ALLOW, ["a", "b"], [ci, ci], []],
      [
        ["allow-git", "allow-file"],
        [],
        [],
        skipped("this npm does not know allow-remote, allow-directory"),
      ],
      [
        [],
        [],
        [],
        skipped("this npm does not know allow-git, allow-remote, allow-file, allow-directory"),
      ],
      [null, [], [], skipped("npm could not report its allow-git settings")],
    ]) {
      const { dir, env, read } = stubNpmRepo(["a", "b"], known);
      try {
        const out = [];
        const { installed } = installTouchedPackageDependencies(
          dir,
          DEFAULT_BASE,
          ["a/a.ts", "b/a.ts"],
          { ...env, npm_config_allow_git: "all", NPM_CONFIG_ALLOW_FILE: "all" },
          { log: (line) => out.push(line) },
        );
        assert.deepEqual(installed, installedPkgs, JSON.stringify(known));
        assert.deepEqual(read("ci-args"), ciArgs);
        assert.equal(read("config-calls").length, 1, "probed once per run");
        assert.deepEqual(out, lines);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  },
);

test(
  "installTouchedPackageDependencies installs only when the base is the default branch",
  POSIX_ONLY,
  () => {
    for (const [base, line] of [
      [
        { ref: "HEAD", branch: "feature", defaultBranch: "main" },
        "[warn] biome: dependencies not installed: the base branch (feature) is not the repository's default branch (main)",
      ],
      [
        { ref: "HEAD", branch: "main", defaultBranch: "" },
        "[warn] biome: dependencies not installed: the base branch (main) is not the repository's default branch (unknown)",
      ],
      [
        { ref: "HEAD", branch: "", defaultBranch: "" },
        "[warn] biome: dependencies not installed: the base branch (none) is not the repository's default branch (unknown)",
      ],
    ]) {
      const { dir, env, read } = stubNpmRepo(["pkg"], ALL_ALLOW);
      try {
        const lines = [];
        const { installed } = installTouchedPackageDependencies(dir, base, ["pkg/a.ts"], env, {
          log: (l) => lines.push(l),
        });
        assert.deepEqual(installed, []);
        assert.deepEqual(lines, [line]);
        assert.deepEqual(read("config-calls"), []);
        assert.deepEqual(read("ci-args"), []);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  },
);

test("installTouchedPackageDependencies installs nothing without RUNNER_TEMP", POSIX_ONLY, () => {
  const { dir, env, read } = stubNpmRepo(["pkg"], []);
  try {
    const lines = [];
    const { RUNNER_TEMP: _unused, ...noTemp } = env;
    const { installed } = installTouchedPackageDependencies(
      dir,
      DEFAULT_BASE,
      ["pkg/a.ts"],
      noTemp,
      { log: (line) => lines.push(line) },
    );
    assert.deepEqual(installed, []);
    assert.deepEqual(lines, [
      "[warn] biome: dependencies of pkg not installed: RUNNER_TEMP is not set",
    ]);
    assert.deepEqual(read("ci-args"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installTouchedPackageDependencies rechecks the budget after probing npm", POSIX_ONLY, () => {
  for (const [times, probes] of [
    [[0, 1, 1, 120_000], 1],
    [[0, 1, 120_000], 0],
  ]) {
    const { dir, env, read } = stubNpmRepo(["pkg"], ALL_ALLOW);
    try {
      const clock = [...times];
      const lines = [];
      installTouchedPackageDependencies(dir, DEFAULT_BASE, ["pkg/a.ts"], env, {
        log: (line) => lines.push(line),
        now: () => clock.shift() ?? 120_000,
      });
      assert.deepEqual(lines, [
        "[warn] biome: dependencies of pkg not installed: the dependency install time budget is used up",
      ]);
      assert.equal(read("config-calls").length, probes, JSON.stringify(times));
      assert.deepEqual(read("ci-args"), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("installTouchedPackageDependencies shares a two-minute budget across packages", () => {
  const dir = tree({
    "pkg/package.json": "{}",
    "pkg/package-lock.json": "{}",
    "pkg/a.ts": "",
  });
  const run = (times) => {
    const clock = [...times];
    const lines = [];
    installTouchedPackageDependencies(dir, DEFAULT_BASE, ["pkg/a.ts"], process.env, {
      log: (line) => lines.push(line),
      now: () => clock.shift() ?? 0,
    });
    return lines;
  };
  try {
    assert.deepEqual(run([0, 119_999]), [
      "[warn] biome: dependencies of pkg not installed: package.json is not a regular file on the base branch",
    ]);
    assert.deepEqual(run([0, 120_000]), [
      "[warn] biome: dependencies of pkg not installed: the dependency install time budget is used up",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
