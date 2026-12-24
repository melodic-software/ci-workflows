import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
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
    "src/index.mjs": 'import { used } from "./lib.mjs";\nexport const out = used;\n',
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
    assert.ok(knipRegressed.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")));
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
  "src/index.mjs": 'import { used } from "./lib.mjs";\nexport const out = used;\n',
};

test("knip fails when a tool configuration ends it before its report is complete", () => {
  const files = {
    ...KNIP_FIXTURE,
    "package.json": JSON.stringify({ type: "module", devDependencies: { vite: "1.0.0" } }),
    "src/planted.mjs": "export {};\n",
  };
  const run = (code) => {
    const { dir, gitEnv } = initFixtureRepo({ ...files, "vite.config.mjs": code });
    try {
      return runStaticAnalysisCheck({ tool: "knip", rootDir: dir, mode: "enforcing", env: gitEnv });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const output of ["", "{}", "[]", "note {}", '{"issues":[']) {
    assert.throws(
      () => run(`process.stdout.write(${JSON.stringify(output)});\nprocess.exit(0);\n`),
      /knip did not finish its report for the repository root, .* Fix: .*process\.exit\(\).* Not a fix: /u,
      output,
    );
  }
  for (const output of ["note {}\n", "loading config..."]) {
    const { blockingFindings } = run(
      `process.stdout.write(${JSON.stringify(output)});\nexport default {};\n`,
    );
    assert.ok(
      blockingFindings.some(({ file }) => file === "src/planted.mjs"),
      output,
    );
  }
});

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
        "node_modules/demo-preset/index.js": 'export const reporter = "demo-reporter";\n',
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
const withKnipField = (knip) => JSON.stringify({ name: "knip-fixture", type: "module", knip });

const CODE_CONFIG_PLANTED = {
  "knip.ts": 'throw new Error("knip.ts ran");\n',
  "src/lib.mjs": "export const used = 1;\nexport const planted = 2;\n",
};

test("a change that edits a code configuration fails without running it, and knip.json clears that", () => {
  const { "knip.json": _config, ...withoutConfig } = KNIP_FIXTURE;
  for (const base of [KNIP_FIXTURE, { ...withoutConfig, "knip.ts": "export default {};\n" }]) {
    assert.throws(
      () => knipAfter(base, (dir) => writeFiles(dir, CODE_CONFIG_PLANTED)),
      /this change edits knip\.ts, .*Fix: delete the code configuration and write its settings to knip\.json\. Not a fix: /u,
    );
  }
  const { result } = knipAfter(
    {
      ...withoutConfig,
      "knip.ts": `export default ${KNIP_FIXTURE["knip.json"]};\n`,
    },
    (dir) => {
      fs.rmSync(path.join(dir, "knip.ts"));
      writeFiles(dir, { "knip.json": KNIP_FIXTURE["knip.json"] });
    },
  );
  assert.equal(result.skipped, false);
  assert.deepEqual(result.blockingFindings, []);
});

for (const [how, config] of [
  ["ignores the file", { ignore: ["src/lib.mjs"] }],
  ["leaves the file out of project", { project: ["src/index.mjs"] }],
  ["names the file with a wildcard entry", { entry: ["src/*.mjs"] }],
  ["names the file with a range entry", { entry: ["src/{a..z}ib.mjs"] }],
  [
    "ignores the file and names it",
    { entry: ["src/index.mjs", "src/lib.mjs"], ignore: ["src/lib.mjs"] },
  ],
]) {
  test(`a finding still blocks when the same change ${how} in the knip configuration`, () => {
    const { result } = knipAfter(KNIP_FIXTURE, (dir) =>
      writeFiles(dir, {
        "src/index.mjs": "export const out = 1;\n",
        "knip.json": JSON.stringify({
          ...JSON.parse(KNIP_FIXTURE["knip.json"]),
          ...config,
        }),
      }),
    );
    assert.deepEqual(codes(result.blockingFindings), ["src/lib.mjs files"]);
    assert.match(result.blockingFindings[0].message, /\(with knip\.json as on HEAD\)$/u);
  });
}

test("a change can't turn the base run off with a tool configuration that fails", () => {
  const files = {
    ...KNIP_FIXTURE,
    ".gitignore": "node_modules\n",
    "package.json": JSON.stringify({
      name: "knip-fixture",
      type: "module",
      devDependencies: { vite: "1.0.0" },
    }),
    "vite.config.mjs": 'import { defineConfig } from "vite";\nexport default defineConfig({});\n',
  };
  const installed = {
    "node_modules/vite/package.json": JSON.stringify({
      name: "vite",
      version: "1.0.0",
      type: "module",
      main: "index.js",
    }),
    "node_modules/vite/index.js": "export const defineConfig = (config) => config;\n",
  };
  assert.throws(
    () =>
      knipAfter(files, (dir) =>
        writeFiles(dir, {
          ...installed,
          "src/dead.mjs": "export const dead = 1;\n",
          "vite.config.mjs": 'throw new Error("broken on purpose");\n',
          "knip.json": JSON.stringify({
            ...JSON.parse(KNIP_FIXTURE["knip.json"]),
            ignore: ["src/dead.mjs"],
            ignoreDependencies: ["vite"],
            vite: false,
          }),
        }),
      ),
    /with knip\.json as on HEAD: /u,
  );
});

test("a change that deletes the knip configuration is judged by the one it deletes", () => {
  const { result } = knipAfter(KNIP_FIXTURE, (dir) => {
    fs.rmSync(path.join(dir, "knip.json"));
    writeFiles(dir, { "src/index.mjs": "export const out = 1;\n" });
  });
  assert.equal(result.skipped, false);
  assert.deepEqual(codes(result.blockingFindings), ["src/lib.mjs files"]);
});

test("a change to a JSON knip configuration is judged with the changed configuration and with the base one", () => {
  const EXTRA = { "extra/old.mjs": "export const old = 1;\n" };
  const widened = {
    entry: ["src/index.mjs"],
    project: ["{src,extra}/**/*.mjs"],
  };
  for (const [edited, config] of [
    ["knip.json", { "knip.json": JSON.stringify(widened) }],
    ["the knip field of package.json", { "package.json": withKnipField(widened) }],
  ]) {
    const base =
      edited === "knip.json"
        ? KNIP_FIXTURE
        : {
            ...KNIP_FIXTURE,
            "knip.json": undefined,
            "package.json": withKnipField(JSON.parse(KNIP_FIXTURE["knip.json"])),
          };
    const files = Object.fromEntries(
      Object.entries({ ...base, ...EXTRA }).filter(([, text]) => text),
    );
    const clean = knipAfter(files, (dir) => writeFiles(dir, config));
    assert.equal(clean.result.skipped, false, edited);
    assert.deepEqual(clean.result.blockingFindings, [], edited);
    assert.deepEqual(codes(clean.result.advisoryFindings), ["extra/old.mjs files"]);
    assert.ok(clean.result.report.summary.includes(`with ${edited} as on HEAD`));

    const planted = knipAfter(files, (dir) =>
      writeFiles(dir, {
        ...config,
        "src/lib.mjs": "export const used = 1;\nexport const planted = 2;\n",
      }),
    );
    assert.deepEqual(codes(planted.result.blockingFindings), ["src/lib.mjs exports"]);
  }
});

test("a change that adds the first knip configuration is judged by it", () => {
  const { "knip.json": config, ...files } = KNIP_FIXTURE;
  const { result } = knipAfter({ ...files, "src/old.mjs": "export const old = 1;\n" }, (dir) =>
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
    () => knipAfter(KNIP_FIXTURE, (dir) => writeFiles(dir, { "knip.json": '{"entry": 5}' })),
    /knip exited unexpectedly with status 2/u,
  );
});

test("naming a file that knip can't follow as an entry, as the finding says, clears it", () => {
  const script = {
    "src/loaded.mjs": "export const run = 1;\n",
    "src/index.mjs": `${KNIP_FIXTURE["src/index.mjs"]}import(process.env.NAME);\n`,
  };
  const blocked = knipAfter(KNIP_FIXTURE, (dir) => writeFiles(dir, script));
  assert.deepEqual(codes(blocked.result.blockingFindings), ["src/loaded.mjs files"]);
  assert.match(
    blocked.result.blockingFindings[0].message,
    /name its path, without wildcards, in "entry" of the knip configuration/u,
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
  const inProduction = knipAfter(KNIP_FIXTURE, (dir) =>
    writeFiles(dir, {
      ...script,
      "knip.json": JSON.stringify({
        ...JSON.parse(KNIP_FIXTURE["knip.json"]),
        entry: ["src/index.mjs", "src/loaded.mjs!"],
      }),
    }),
  );
  assert.deepEqual(inProduction.result.blockingFindings, []);

  const inWorkspace = {
    ...KNIP_FIXTURE,
    "knip.json": `{
      // the package itself
      "workspaces": { ".": ${KNIP_FIXTURE["knip.json"]} },
    }`,
  };
  const { result } = knipAfter(inWorkspace, (dir) =>
    writeFiles(dir, {
      "src/loaded.mjs": 'import { help } from "./help.mjs";\nhelp();\n',
      "src/help.mjs": "export const help = () => 1;\n",
      "knip.json": inWorkspace["knip.json"].replace('"src/index.mjs"', '"src/{index,loaded}.mjs"'),
    }),
  );
  assert.deepEqual(result.blockingFindings, []);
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
    assert.match(logs.join("\n"), /^\[warn\] knip: a \.gitignore rule matches 1 tracked file/u);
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
  assert.ok(result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")));
});

test("a knip configuration that is a link fails, and a change that makes it a file passes", () => {
  const { dir, gitEnv } = initFixtureRepo(KNIP_FIXTURE);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  try {
    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    git("add", ".knip.json");
    git("commit", "-q", "-m", "symlinked config");
    const logs = [];
    const check = () =>
      checkKnip({
        rootDir: dir,
        env: gitEnv,
        mode: "auto",
        snapshot: createRepoSnapshot(dir, "HEAD"),
        log: (line) => logs.push(line),
      });
    assert.throws(check, /\.knip\.json is not a regular file\. Fix: /u);
    fs.rmSync(path.join(dir, ".knip.json"));
    assert.equal(check().ok, true);
    assert.match(
      logs.join("\n"),
      /the configuration on HEAD cannot be used in the repository root, so only the configuration of this change applies/u,
    );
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
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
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
  assert.ok(result.blockingFindings.some((f) => f.file.endsWith("src/lib.mjs")));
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
    const { edited, cannotCompare, refusal } = compareKnipConfig(root, {
      resolvedBaseRef,
    });
    if (cannotCompare) return "cannot compare";
    const names = edited.map(({ name }) => name).join(", ");
    return refusal?.split(/, (?:and|which) |\. Fix/u)[0] ?? (names || undefined);
  };
  try {
    assert.equal(change(dir, null), undefined);
    assert.equal(change(dir, "no-such-ref"), "cannot compare", "a failed base read counts");
    assert.equal(change(), undefined);
    assert.equal(change(path.join(dir, "sub")), undefined);

    fs.writeFileSync(path.join(dir, "src", "other.mjs"), "export {};\n", "utf8");
    fs.writeFileSync(path.join(dir, "vite.config.ts"), "export default {};\n", "utf8");
    assert.equal(change(), undefined, "other files are not knip configuration");

    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    assert.equal(change(), "this change edits knip.ts", "untracked config files count");
    fs.rmSync(path.join(dir, "knip.ts"));

    git("mv", "knip.json", "renamed.json");
    assert.equal(change(), "knip.json", "a renamed config counts");
    git("mv", "renamed.json", "knip.json");

    fs.symlinkSync("knip.json", path.join(dir, ".knip.json"));
    assert.equal(change(), ".knip.json is not a regular file", "a symlinked config counts");
    fs.rmSync(path.join(dir, ".knip.json"));

    fs.writeFileSync(path.join(dir, "sub", "knip.json"), '{"entry": 5}', "utf8");
    assert.equal(change(path.join(dir, "sub")), "knip.json", "a nested root");
    assert.equal(change(), undefined);
    git("restore", "sub/knip.json");

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ ...pkg, description: "changed" }, null, 2),
      "utf8",
    );
    assert.equal(change(), undefined, "a package.json edit outside the knip field");
    fs.writeFileSync(path.join(dir, "package.json"), `\uFEFF${JSON.stringify(pkg)}`, "utf8");
    assert.equal(change(), undefined, "a byte-order mark is ignored");
    fs.renameSync(path.join(dir, "package.json"), path.join(dir, "package.real.json"));
    fs.symlinkSync("package.real.json", path.join(dir, "package.json"));
    assert.equal(change(), "package.json is not a regular file");
    fs.rmSync(path.join(dir, "package.json"));
    fs.renameSync(path.join(dir, "package.real.json"), path.join(dir, "package.json"));
    fs.writeFileSync(path.join(dir, "package.json"), "{", "utf8");
    assert.equal(change(), "package.json is not valid JSON");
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
  const refused = /^the knip configuration imports modules, .*Fix: /u;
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
      assert.match(reasonFor(config), refused, config);
    }
    fs.writeFileSync(path.join(dir, "knip.ts"), "export default {};\n", "utf8");
    git("add", "knip.ts");
    git("commit", "-q", "--allow-empty", "-m", "config");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knip-fixture" }),
      "utf8",
    );
    assert.match(
      compareKnipConfig(dir, { resolvedBaseRef: "HEAD" }).refusal,
      /^this change edits the type field of package\.json, .*Fix: /u,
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
    assert.match(
      refusal({ baseRef: "no-such-branch", resolvedBaseRef: "" }),
      /^the base branch no-such-branch is not in this clone\. Fix: /u,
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
  const reason = "the checked folder is reached through a symbolic link. Fix: pass its real path";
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

test("knip disables raw transfer by default for slim runners and surfaces stderr on empty output", () => {
  const { dir, gitEnv } = initFixtureRepo(KNIP_FIXTURE);
  const binDir = path.join(dir, ".fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  writePinnedTool(
    binDir,
    "knip",
    '#!/usr/bin/env bash\necho "raw=$KNIP_DISABLE_RAW_TRANSFER" >&2\nexit 1\n',
  );
  try {
    assert.throws(
      () =>
        checkKnip({
          rootDir: dir,
          env: { ...gitEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` },
          mode: "enforcing",
          snapshot: createRepoSnapshot(dir, "HEAD", gitEnv),
        }),
      /knip did not finish its report for the repository root \(raw=1\)/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
