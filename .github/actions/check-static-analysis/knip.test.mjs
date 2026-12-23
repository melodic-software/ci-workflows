import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { checkKnip, compareKnipConfig } from "./tools/knip.mjs";

test("knip compares against base revision analysis and blocks newly added unused exports in existing files", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.json": JSON.stringify({
      entry: ["src/index.mjs"],
      project: ["src/**/*.mjs"],
    }),
    "src/lib.mjs": "export const used = 1;\n",
    "src/index.mjs":
      'import { used } from "./lib.mjs";\nexport const out = used;\n',
  });
  try {
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
    execFileSync("git", ["add", "src/lib.mjs"], { cwd: dir, env: gitEnv });

    const knipRegressed = runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: gitEnv,
    });
    assert.equal(knipRegressed.ok, false);
    assert.ok(
      knipRegressed.blockingFindings.some((f) =>
        f.file.endsWith("src/lib.mjs"),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const KNIP_FIXTURE = {
  "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
  "knip.json": JSON.stringify({
    entry: ["src/index.mjs"],
    project: ["src/**/*.mjs"],
  }),
  "src/lib.mjs": "export const used = 1;\n",
  "src/index.mjs":
    'import { used } from "./lib.mjs";\nexport const out = used;\n',
};

/** Apply `change` to a committed knip fixture, stage it, and run knip against `HEAD`. */
function knipAfter(files, change) {
  const { dir, gitEnv } = initFixtureRepo(files);
  try {
    change(dir);
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
    const logs = [];
    const result = checkKnip({
      rootDir: dir,
      env: gitEnv,
      mode: "auto",
      snapshot: createRepoSnapshot(dir, "HEAD"),
      log: (line) => logs.push(line),
    });
    return { result, logs };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("knip blocks an export that a change elsewhere leaves unused", () => {
  const { result } = knipAfter(KNIP_FIXTURE, (dir) =>
    writeFiles(dir, { "src/index.mjs": "export const out = 1;\n" }),
  );
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockingFindings.map(({ file, code }) => [file, code]),
    [["src/lib.mjs", "files"]],
  );
});

test("knip blocks an unused dependency added to package.json", () => {
  const manifest = JSON.parse(KNIP_FIXTURE["package.json"]);
  const { result } = knipAfter(KNIP_FIXTURE, (dir) =>
    writeFiles(dir, {
      "package.json": JSON.stringify({
        ...manifest,
        dependencies: { "left-pad": "1.3.0" },
      }),
    }),
  );
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.blockingFindings.map(({ file, code }) => [file, code]),
    [["package.json", "dependencies"]],
  );
});

test("knip counts old findings the same when packages are installed only in the checkout", () => {
  const { result } = knipAfter(
    {
      ...KNIP_FIXTURE,
      ".gitignore": "node_modules\n",
      "package.json": JSON.stringify({
        name: "knip-fixture",
        type: "module",
        scripts: { build: "demo-tool" },
        dependencies: { "demo-package": "1.0.0" },
      }),
      "src/lib.mjs": "export const used = 1;\nexport const old = 2;\n",
    },
    (dir) =>
      writeFiles(dir, {
        "src/index.mjs": `${KNIP_FIXTURE["src/index.mjs"]}export const more = 1;\n`,
        "node_modules/demo-package/package.json": JSON.stringify({
          name: "demo-package",
          version: "1.0.0",
          bin: { "demo-tool": "cli.js" },
        }),
        "node_modules/demo-package/cli.js": "",
      }),
  );
  assert.deepEqual(result.blockingFindings, []);
  assert.deepEqual(
    result.advisoryFindings.map(({ file, code }) => [file, code]),
    [["src/lib.mjs", "exports"]],
  );
});

test("knip finds the same on the base when only an installed package shows it", () => {
  const { result } = knipAfter(
    {
      ...KNIP_FIXTURE,
      ".gitignore": "node_modules\n",
      "package.json": JSON.stringify({
        name: "knip-fixture",
        type: "module",
        devDependencies: { "demo-preset": "1.0.0", vitest: "1.0.0" },
      }),
      "vitest.config.mjs":
        'import { reporter } from "demo-preset";\nexport default { test: { reporters: [reporter] } };\n',
    },
    (dir) =>
      writeFiles(dir, {
        "src/lib.mjs": "export const used = 2;\n",
        "node_modules/demo-preset/package.json": JSON.stringify({
          name: "demo-preset",
          version: "1.0.0",
          type: "module",
          main: "index.js",
        }),
        "node_modules/demo-preset/index.js":
          'export const reporter = "demo-reporter";\n',
      }),
  );
  assert.deepEqual(result.blockingFindings, []);
  assert.ok(
    result.advisoryFindings.some(
      ({ file, code }) => file === "vitest.config.mjs" && code === "unlisted",
    ),
  );
});

test("knip configuration hints do not fail the check", () => {
  const { result } = knipAfter(
    {
      ...KNIP_FIXTURE,
      "knip.json": JSON.stringify({
        ...JSON.parse(KNIP_FIXTURE["knip.json"]),
        ignoreDependencies: ["not-a-dependency"],
        treatConfigHintsAsErrors: true,
      }),
    },
    (dir) => writeFiles(dir, { "src/lib.mjs": "export const used = 2;\n" }),
  );
  assert.equal(result.ok, true);
});

const codes = (list) => list.map(({ file, code }) => `${file} ${code}`).sort();
const withKnipField = (knip) =>
  JSON.stringify({ name: "knip-fixture", type: "module", knip });

test("knip is skipped with a warning when the change edits a code configuration", () => {
  const { result, logs } = knipAfter(KNIP_FIXTURE, (dir) => {
    fs.rmSync(path.join(dir, "knip.json"));
    writeFiles(dir, { "knip.ts": 'throw new Error("knip.ts ran");\n' });
  });
  assert.equal(result.skipped, true);
  assert.equal(result.report.summary, "this change edits knip.ts");
  assert.deepEqual(logs, ["[warn] knip: skipped: this change edits knip.ts"]);
});

test("a change to a JSON knip configuration is judged with the changed configuration", () => {
  const EXTRA = { "extra/old.mjs": "export const old = 1;\n" };
  const widened = {
    entry: ["src/index.mjs"],
    project: ["{src,extra}/**/*.mjs"],
  };
  for (const [edited, config] of [
    ["knip.json", { "knip.json": JSON.stringify(widened) }],
    [
      "the knip field of package.json",
      { "package.json": withKnipField(widened) },
    ],
  ]) {
    const base =
      edited === "knip.json"
        ? KNIP_FIXTURE
        : {
            ...KNIP_FIXTURE,
            "knip.json": undefined,
            "package.json": withKnipField(
              JSON.parse(KNIP_FIXTURE["knip.json"]),
            ),
          };
    const files = Object.fromEntries(
      Object.entries({ ...base, ...EXTRA }).filter(([, text]) => text),
    );
    const clean = knipAfter(files, (dir) => writeFiles(dir, config));
    assert.equal(clean.result.skipped, false, edited);
    assert.deepEqual(clean.result.blockingFindings, [], edited);
    assert.deepEqual(codes(clean.result.advisoryFindings), [
      "extra/old.mjs files",
    ]);
    assert.deepEqual(clean.logs, [
      `[warn] knip: ${edited} differs from the base branch, so knip uses the version of this change. Review what it leaves out`,
    ]);

    const planted = knipAfter(files, (dir) =>
      writeFiles(dir, {
        ...config,
        "src/lib.mjs": "export const used = 1;\nexport const planted = 2;\n",
      }),
    );
    assert.deepEqual(codes(planted.result.blockingFindings), [
      "src/lib.mjs exports",
    ]);
  }
});

test("a change that adds the first knip configuration is judged by it", () => {
  const { "knip.json": config, ...files } = KNIP_FIXTURE;
  const { result } = knipAfter(
    { ...files, "src/old.mjs": "export const old = 1;\n" },
    (dir) =>
      writeFiles(dir, {
        "knip.json": config,
        "src/new.mjs": "export const added = 1;\n",
      }),
  );
  assert.deepEqual(codes(result.blockingFindings), ["src/new.mjs files"]);
  assert.deepEqual(codes(result.advisoryFindings), ["src/old.mjs files"]);
});

test("a change that breaks the knip configuration fails", () => {
  assert.throws(
    () =>
      knipAfter(KNIP_FIXTURE, (dir) =>
        writeFiles(dir, { "knip.json": '{"entry": 5}' }),
      ),
    /knip exited unexpectedly with status 2/u,
  );
});

test("naming a file that knip can't follow as an entry, as the finding says, clears it", () => {
  const script = {
    "src/loaded.mjs": "export const run = 1;\n",
    "src/index.mjs": `${KNIP_FIXTURE["src/index.mjs"]}import(process.env.NAME);\n`,
  };
  const blocked = knipAfter(KNIP_FIXTURE, (dir) => writeFiles(dir, script));
  assert.deepEqual(codes(blocked.result.blockingFindings), [
    "src/loaded.mjs files",
  ]);
  assert.match(
    blocked.result.blockingFindings[0].message,
    /name it in "entry" of the knip configuration/u,
  );
  const named = knipAfter(KNIP_FIXTURE, (dir) =>
    writeFiles(dir, {
      ...script,
      "knip.json": JSON.stringify({
        ...JSON.parse(KNIP_FIXTURE["knip.json"]),
        entry: ["src/index.mjs", "src/loaded.mjs"],
      }),
    }),
  );
  assert.deepEqual(named.result.blockingFindings, []);
});

test("a change can't hide tracked source files from knip with .gitignore", () => {
  assert.throws(
    () =>
      knipAfter(KNIP_FIXTURE, (dir) =>
        writeFiles(dir, {
          ".gitignore": "/src/lib.mjs\n",
          "src/lib.mjs": "export const used = 1;\nexport const planted = 2;\n",
        }),
      ),
    /\.gitignore rule matches 1 tracked file\(s\).*: src\/lib\.mjs\. Fix: change the rule/u,
  );
});

test("tracked source files that .gitignore already matched only warn in a later change", () => {
  const { dir, gitEnv } = initFixtureRepo(KNIP_FIXTURE);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  try {
    writeFiles(dir, { ".gitignore": "/src/lib.mjs\n" });
    git("add", ".gitignore");
    git("commit", "-q", "-m", "ignore a tracked file");
    writeFiles(dir, { "README.md": "docs\n" });
    git("add", "README.md");
    const logs = [];
    const result = checkKnip({
      rootDir: dir,
      env: gitEnv,
      mode: "auto",
      snapshot: createRepoSnapshot(dir, "HEAD"),
      log: (line) => logs.push(line),
    });
    assert.equal(result.ok, true);
    assert.match(
      logs.join("\n"),
      /^\[warn\] knip: a \.gitignore rule matches 1 tracked file/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip runs with an unchanged .knip.json as its only configuration", () => {
  const files = { ...KNIP_FIXTURE, ".knip.json": KNIP_FIXTURE["knip.json"] };
  delete files["knip.json"];
  const { result, logs } = knipAfter(files, (dir) => {
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
  });
  assert.deepEqual(logs, []);
  assert.equal(result.skipped, false);
  assert.ok(
    result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")),
  );
});

test("compareKnipConfig treats a symlinked knip configuration on the base branch as unreadable", () => {
  const { dir, gitEnv } = initFixtureRepo(KNIP_FIXTURE);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  try {
    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    git("add", ".knip.json");
    git("commit", "-q", "-m", "symlinked config");
    const reason =
      "the base branch's knip configuration could not be read as regular files";
    const refusal = () =>
      compareKnipConfig(dir, { resolvedBaseRef: "HEAD" }).refusal;
    assert.equal(refusal(), reason);
    fs.rmSync(path.join(dir, ".knip.json"));
    assert.equal(refusal(), reason, "deleted on the head");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip still runs when package.json changes outside its knip field", () => {
  const files = {
    ...KNIP_FIXTURE,
    "package.json": JSON.stringify({
      name: "knip-fixture",
      type: "module",
      knip: { entry: ["src/index.mjs"], project: ["src/**/*.mjs"] },
    }),
  };
  delete files["knip.json"];
  const { result, logs } = knipAfter(files, (dir) => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ ...pkg, description: "changed" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src", "lib.mjs"),
      "export const used = 1;\nexport const newlyUnusedExport = 2;\n",
      "utf8",
    );
  });
  assert.deepEqual(logs, []);
  assert.equal(result.skipped, false);
  assert.equal(result.ok, false);
  assert.ok(
    result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")),
  );
});

test("compareKnipConfig compares the working tree's knip configuration with the base branch", () => {
  const { dir, gitEnv } = initFixtureRepo({
    ...KNIP_FIXTURE,
    "sub/package.json": JSON.stringify({
      name: "sub",
      knip: { entry: ["a.mjs"] },
    }),
    "sub/knip.json": "{}",
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const change = (root = dir, resolvedBaseRef = "HEAD") => {
    const { edited, refusal } = compareKnipConfig(root, { resolvedBaseRef });
    return refusal ?? (edited.length > 0 ? edited.join(", ") : undefined);
  };
  try {
    assert.equal(change(dir, null), undefined);
    assert.equal(
      change(dir, "no-such-ref"),
      "the base branch's knip configuration could not be read as regular files",
      "a failed base read counts",
    );
    assert.equal(change(), undefined);
    assert.equal(change(path.join(dir, "sub")), undefined);

    fs.writeFileSync(
      path.join(dir, "src", "other.mjs"),
      "export {};\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "vite.config.ts"),
      "export default {};\n",
      "utf8",
    );
    assert.equal(change(), undefined, "other files are not knip configuration");

    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    assert.equal(
      change(),
      "this change edits knip.ts",
      "untracked config files count",
    );
    fs.rmSync(path.join(dir, "knip.ts"));

    git("mv", "knip.json", "renamed.json");
    assert.equal(change(), "knip.json", "a renamed config counts");
    git("mv", "renamed.json", "knip.json");

    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    assert.equal(
      change(),
      "this change edits .knip.json",
      "a symlinked config counts",
    );
    fs.rmSync(path.join(dir, ".knip.json"));

    fs.writeFileSync(
      path.join(dir, "sub", "knip.json"),
      '{"entry": 5}',
      "utf8",
    );
    assert.equal(change(path.join(dir, "sub")), "knip.json", "a nested root");
    assert.equal(change(), undefined);
    git("restore", "sub/knip.json");

    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ ...pkg, description: "changed" }, null, 2),
      "utf8",
    );
    assert.equal(
      change(),
      undefined,
      "a package.json edit outside the knip field",
    );
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `\uFEFF${JSON.stringify(pkg)}`,
      "utf8",
    );
    assert.equal(change(), undefined, "a byte-order mark is ignored");
    fs.renameSync(
      path.join(dir, "package.json"),
      path.join(dir, "package.real.json"),
    );
    fs.symlinkSync("package.real.json", path.join(dir, "package.json"));
    assert.equal(change(), "package.json is not a regular file");
    fs.rmSync(path.join(dir, "package.json"));
    fs.renameSync(
      path.join(dir, "package.real.json"),
      path.join(dir, "package.json"),
    );
    fs.writeFileSync(path.join(dir, "package.json"), "{", "utf8");
    assert.equal(
      change(),
      "package.json is not valid JSON here or on the base branch",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compareKnipConfig refuses a code configuration that imports anything but Node builtins and types", () => {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.ts": "export default {};\n",
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const reasonFor = (config) => {
    fs.writeFileSync(path.join(dir, "knip.ts"), config, "utf8");
    git("add", "knip.ts");
    git("commit", "-q", "--allow-empty", "-m", "config");
    return compareKnipConfig(dir, { resolvedBaseRef: "HEAD" }).refusal;
  };
  const refused = "the knip configuration imports modules, so it is not run";
  try {
    for (const config of [
      "export default {};\n",
      'import type { KnipConfig } from "knip";\nexport default {} satisfies KnipConfig;\n',
      'import path from "node:path";\nimport { readFileSync } from "node:fs";\nexport default { entry: [path.join("src", "a.ts")] };\n',
      'export type { KnipConfig } from "knip";\nexport default {};\n',
    ]) {
      assert.equal(reasonFor(config), undefined, config);
    }
    for (const config of [
      'import { entry } from "./config/entry.js";\nexport default { entry };\n',
      'import config from "../shared/knip.js";\nexport default config;\n',
      'import base from "some-package";\nexport default base;\n',
      'import "./side-effect.js";\nexport default {};\n',
      'export { default } from "./other.js";\n',
      'export * from "./other.js";\n',
      'const c = require("./config.cjs");\nmodule.exports = c;\n',
      'const name = "./config.js";\nexport default (await import(name)).default;\n',
      'import fs from "fs";\nexport default {};\n',
      'import { type A, b } from "./types.js";\nexport default { b };\n',
    ]) {
      assert.equal(reasonFor(config), refused, config);
    }
    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    git("add", "knip.ts");
    git("commit", "-q", "--allow-empty", "-m", "config");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knip-fixture" }),
      "utf8",
    );
    assert.equal(
      compareKnipConfig(dir, { resolvedBaseRef: "HEAD" }).refusal,
      "this change edits the type field of package.json",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compareKnipConfig ignores the package type for a JSON configuration", () => {
  const { dir } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
    "knip.json": "{}",
  });
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knip-fixture" }),
      "utf8",
    );
    const refusal = (snapshot) => compareKnipConfig(dir, snapshot).refusal;
    assert.equal(refusal({ resolvedBaseRef: "HEAD" }), undefined);
    assert.equal(
      refusal({ baseRef: "refs/heads/no-such-branch", resolvedBaseRef: "" }),
      "the base branch reference could not be resolved",
    );
    assert.equal(refusal({ baseRef: "", resolvedBaseRef: "" }), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knip configuration names that knip itself does not read are not configuration", () => {
  const files = {
    ...KNIP_FIXTURE,
    "knip.config.mjs": "export default {};\n",
  };
  delete files["knip.json"];
  const { result } = knipAfter(files, (dir) =>
    fs.writeFileSync(path.join(dir, "knip.config.mjs"), "export {};\n"),
  );
  assert.equal(
    result.report.summary,
    "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
  );
});

test("compareKnipConfig refuses a knip root that is reached through a symbolic link", () => {
  const { dir } = initFixtureRepo({
    "packages/app/package.json": "{}",
    "other/app/package.json": "{}",
  });
  const change = (rel) =>
    compareKnipConfig(path.join(dir, rel), { resolvedBaseRef: "HEAD" }).refusal;
  const reason = "the knip root is reached through a symbolic link";
  try {
    assert.equal(change("packages/app"), undefined);
    fs.symlinkSync("other/app", path.join(dir, "linked"));
    fs.symlinkSync("other", path.join(dir, "parent"));
    fs.symlinkSync(".", path.join(dir, "self"));
    assert.equal(change("linked"), reason);
    assert.equal(change("parent/app"), reason);
    assert.equal(change("self/packages/app"), reason);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
