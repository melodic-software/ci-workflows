import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  findMarkdownlintCli2Dir,
  parseArgs,
  runMergedOverrides,
} from "./run-merged-overrides.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePkg(dir) {
  fs.mkdirSync(path.join(dir, "parsers"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "parsers", "jsonc-parse.mjs"),
    `export default function jsoncParse(text) {
  const stripped = text.replace(/^\\s*\\/\\/.*$/gmu, "");
  return JSON.parse(stripped);
}
`,
  );
  fs.writeFileSync(
    path.join(dir, "parsers", "yaml-parse.mjs"),
    `export default function yamlParse(text) {
  return JSON.parse(text);
}
`,
  );
  fs.writeFileSync(
    path.join(dir, "markdownlint-cli2.mjs"),
    `import fsNode from "node:fs";
import path from "node:path";

export async function main(params) {
  const fsApi = params.fs ?? fsNode;
  const rootJsonc = path.join(params.directory, ".markdownlint-cli2.jsonc");
  const rootYaml = path.join(params.directory, ".markdownlint-cli2.yaml");
  const subJsonc = path.join(params.directory, "sub", ".markdownlint-cli2.jsonc");
  let rootContent = null;
  const hasRootJsonc = await fsApi.promises.access(rootJsonc).then(() => true, () => false);
  if (hasRootJsonc) {
    rootContent = await fsApi.promises.readFile(rootJsonc, "utf8");
  } else if (fsNode.existsSync(rootYaml)) {
    rootContent = await fsApi.promises.readFile(rootYaml, "utf8");
  }
  const subContent = fsNode.existsSync(subJsonc)
    ? await fsApi.promises.readFile(subJsonc, "utf8")
    : null;
  params.logMessage(JSON.stringify({
    argv: params.argv,
    root: rootContent ? JSON.parse(rootContent) : null,
    sub: subContent ? JSON.parse(subContent) : null,
    optionsOverride: params.optionsOverride ?? null,
  }));
  return 0;
}
`,
  );
}

test("parseArgs separates --config and globs after --", () => {
  assert.deepEqual(
    parseArgs(["--config", "/tmp/std.jsonc", "--", "**/*.md", "!bad/**"]),
    {
      configPath: "/tmp/std.jsonc",
      globs: ["**/*.md", "!bad/**"],
    },
  );
  assert.throws(
    () => parseArgs(["--", "**/*.md"]),
    /missing required --config/u,
  );
});

test("findMarkdownlintCli2Dir resolves symlinked package dir and skips non-package binaries", () => {
  const tmp = makeTempDir("ml-find-");
  try {
    const fakeBin = path.join(tmp, "shim-bin");
    const realBin = path.join(tmp, "real-bin");
    const pkgDir = path.join(tmp, "pkg");
    fs.mkdirSync(fakeBin);
    fs.mkdirSync(realBin);
    fs.mkdirSync(pkgDir);
    fs.writeFileSync(path.join(fakeBin, "markdownlint-cli2"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(pkgDir, "markdownlint-cli2.mjs"), "");
    fs.writeFileSync(path.join(pkgDir, "markdownlint-cli2-bin.mjs"), "");
    fs.symlinkSync(
      path.join(pkgDir, "markdownlint-cli2-bin.mjs"),
      path.join(realBin, "markdownlint-cli2"),
    );

    const resolved = findMarkdownlintCli2Dir({
      env: { PATH: `${fakeBin}${path.delimiter}${realBin}` },
    });
    assert.equal(resolved, fs.realpathSync(pkgDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("appends standards overrides after root jsonc overrides without touching disk or subdirs", async () => {
  const tmp = makeTempDir("ml-merge-");
  try {
    const pkgDir = path.join(tmp, "pkg");
    makeFakePkg(pkgDir);
    const stdPath = path.join(tmp, "standards.jsonc");
    fs.writeFileSync(
      stdPath,
      `{
  // comment
  "config": { "MD013": false },
  "overrides": [
    { "filter": ["CLAUDE.md", "**/CLAUDE.md"], "config": { "MD041": false }, "combine": "merge" }
  ]
}
`,
    );
    const callerDir = path.join(tmp, "caller");
    fs.mkdirSync(path.join(callerDir, "sub"), { recursive: true });
    const originalRoot = `{
  // repo comment
  "overrides": [
    { "filter": ["docs/special.md"], "config": { "MD041": false }, "combine": "merge" }
  ]
}
`;
    const rootFile = path.join(callerDir, ".markdownlint-cli2.jsonc");
    const subFile = path.join(callerDir, "sub", ".markdownlint-cli2.jsonc");
    fs.writeFileSync(rootFile, originalRoot);
    fs.writeFileSync(
      subFile,
      JSON.stringify({
        overrides: [
          { filter: ["notes.md"], config: { MD041: false }, combine: "merge" },
        ],
      }),
    );

    const messages = [];
    const rc = await runMergedOverrides({
      configPath: stdPath,
      globs: ["**/*.md"],
      cwd: callerDir,
      pkgDir,
      logMessage: (m) => messages.push(m),
      logError: (m) => messages.push(m),
    });
    assert.equal(rc, 0);
    const report = JSON.parse(messages[0]);
    assert.deepEqual(report.root.overrides, [
      {
        filter: ["docs/special.md"],
        config: { MD041: false },
        combine: "merge",
      },
      {
        filter: ["CLAUDE.md", "**/CLAUDE.md"],
        config: { MD041: false },
        combine: "merge",
      },
    ]);
    assert.deepEqual(report.sub.overrides, [
      { filter: ["notes.md"], config: { MD041: false }, combine: "merge" },
    ]);
    assert.equal(report.optionsOverride, null);
    assert.equal(fs.readFileSync(rootFile, "utf8"), originalRoot);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("leaves root config untouched when root config has no overrides", async () => {
  const tmp = makeTempDir("ml-no-ov-");
  try {
    const pkgDir = path.join(tmp, "pkg");
    makeFakePkg(pkgDir);
    const stdPath = path.join(tmp, "standards.jsonc");
    fs.writeFileSync(
      stdPath,
      JSON.stringify({
        overrides: [
          { filter: ["CLAUDE.md"], config: { MD041: false }, combine: "merge" },
        ],
      }),
    );
    const callerDir = path.join(tmp, "caller");
    fs.mkdirSync(callerDir);
    fs.writeFileSync(
      path.join(callerDir, ".markdownlint-cli2.jsonc"),
      JSON.stringify({ config: { MD013: true } }),
    );

    const messages = [];
    const rc = await runMergedOverrides({
      configPath: stdPath,
      globs: ["**/*.md"],
      cwd: callerDir,
      pkgDir,
      logMessage: (m) => messages.push(m),
      logError: (m) => messages.push(m),
    });
    assert.equal(rc, 0);
    const report = JSON.parse(messages[0]);
    assert.equal(report.root.overrides, undefined);
    assert.deepEqual(report.root.config, { MD013: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("merges standards overrides with .markdownlint-cli2.mjs at root only, preserving subdir overrides", async () => {
  const tmp = makeTempDir("ml-mjs-");
  try {
    const pkgDir = path.join(tmp, "pkg");
    makeFakePkg(pkgDir);
    const stdPath = path.join(tmp, "standards.jsonc");
    fs.writeFileSync(
      stdPath,
      JSON.stringify({
        overrides: [
          { filter: ["CLAUDE.md"], config: { MD041: false }, combine: "merge" },
        ],
      }),
    );
    const callerDir = path.join(tmp, "caller");
    fs.mkdirSync(path.join(callerDir, "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(callerDir, ".markdownlint-cli2.mjs"),
      `export default {
  overrides: [{ filter: ["custom.md"], config: { MD041: false }, combine: "merge" }]
};
`,
    );
    fs.writeFileSync(
      path.join(callerDir, "sub", ".markdownlint-cli2.jsonc"),
      JSON.stringify({
        overrides: [
          {
            filter: ["sub-only.md"],
            config: { MD041: false },
            combine: "merge",
          },
        ],
      }),
    );

    const messages = [];
    const rc = await runMergedOverrides({
      configPath: stdPath,
      globs: ["**/*.md"],
      cwd: callerDir,
      pkgDir,
      logMessage: (m) => messages.push(m),
      logError: (m) => messages.push(m),
    });
    assert.equal(rc, 0);
    const report = JSON.parse(messages[0]);
    assert.equal(report.optionsOverride, null);
    assert.deepEqual(report.root.overrides, [
      { filter: ["custom.md"], config: { MD041: false }, combine: "merge" },
      { filter: ["CLAUDE.md"], config: { MD041: false }, combine: "merge" },
    ]);
    assert.deepEqual(report.sub.overrides, [
      { filter: ["sub-only.md"], config: { MD041: false }, combine: "merge" },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("warns and falls back cleanly when .markdownlint-cli2.mjs exports non-JSON values with overrides", async () => {
  const tmp = makeTempDir("ml-mjs-fn-");
  try {
    const pkgDir = path.join(tmp, "pkg");
    makeFakePkg(pkgDir);
    const stdPath = path.join(tmp, "standards.jsonc");
    fs.writeFileSync(
      stdPath,
      JSON.stringify({
        overrides: [
          { filter: ["CLAUDE.md"], config: { MD041: false }, combine: "merge" },
        ],
      }),
    );
    const callerDir = path.join(tmp, "caller");
    fs.mkdirSync(callerDir);
    fs.writeFileSync(
      path.join(callerDir, ".markdownlint-cli2.mjs"),
      `export default {
  customRules: [{ names: ["custom"], function: () => {} }],
  overrides: [{ filter: ["custom.md"], config: { MD041: false }, combine: "merge" }]
};
`,
    );

    const messages = [];
    const errors = [];
    const rc = await runMergedOverrides({
      configPath: stdPath,
      globs: ["**/*.md"],
      cwd: callerDir,
      pkgDir,
      logMessage: (m) => messages.push(m),
      logError: (m) => errors.push(m),
    });
    assert.equal(rc, 0);
    assert.match(errors.join("\n"), /^::warning::.*non-JSON values/u);
    const report = JSON.parse(messages[0]);
    assert.equal(report.root, null);
    assert.equal(report.optionsOverride, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function tryFindMarkdownlintCli2Dir() {
  try {
    return findMarkdownlintCli2Dir();
  } catch {
    return "";
  }
}

const LIVE_MARKDOWNLINT_PKG_DIR = tryFindMarkdownlintCli2Dir();
const LIVE_MARKDOWNLINT_OPTIONS = {
  skip:
    LIVE_MARKDOWNLINT_PKG_DIR === "" &&
    "markdownlint-cli2 package not directly on PATH",
};

test(
  "live markdownlint-cli2 preserves standards overrides behind repo overrides when installed",
  LIVE_MARKDOWNLINT_OPTIONS,
  async () => {
    const pkgDir = LIVE_MARKDOWNLINT_PKG_DIR;

    const tmp = makeTempDir("ml-live-");
    try {
      const stdPath = path.join(tmp, "standards.jsonc");
      fs.writeFileSync(
        stdPath,
        JSON.stringify({
          config: { MD013: false },
          overrides: [
            {
              filter: ["CLAUDE.md", "**/CLAUDE.md"],
              config: { MD041: false },
              combine: "merge",
            },
          ],
        }),
      );

      const callerDir = path.join(tmp, "caller");
      fs.mkdirSync(path.join(callerDir, "docs"), { recursive: true });
      fs.mkdirSync(path.join(callerDir, "nested"), { recursive: true });
      fs.writeFileSync(
        path.join(callerDir, ".markdownlint-cli2.jsonc"),
        JSON.stringify({
          overrides: [
            {
              filter: ["docs/other.md"],
              config: { MD041: false },
              combine: "merge",
            },
          ],
        }),
      );
      fs.writeFileSync(path.join(callerDir, "CLAUDE.md"), "@AGENTS.md\n");
      fs.writeFileSync(
        path.join(callerDir, "nested", "CLAUDE.md"),
        "@AGENTS.md\n",
      );
      fs.writeFileSync(
        path.join(callerDir, "docs", "other.md"),
        "No heading.\n",
      );
      fs.writeFileSync(path.join(callerDir, "README.md"), "# Valid\n");

      const passErrors = [];
      const passRc = await runMergedOverrides({
        configPath: stdPath,
        globs: ["**/*.md"],
        cwd: callerDir,
        pkgDir,
        logMessage: () => {},
        logError: (m) => passErrors.push(m),
      });
      assert.equal(passRc, 0, passErrors.join("\n"));

      fs.writeFileSync(path.join(callerDir, "README.md"), "Missing heading.\n");
      const failErrors = [];
      const failRc = await runMergedOverrides({
        configPath: stdPath,
        globs: ["**/*.md"],
        cwd: callerDir,
        pkgDir,
        logMessage: () => {},
        logError: (m) => failErrors.push(m),
      });
      assert.equal(failRc, 1);
      assert.match(failErrors.join("\n"), /README\.md:1.*MD041/u);
      assert.doesNotMatch(failErrors.join("\n"), /CLAUDE\.md/u);

      fs.writeFileSync(path.join(callerDir, "README.md"), "# Valid\n");
      fs.writeFileSync(
        path.join(callerDir, ".markdownlint-cli2.jsonc"),
        JSON.stringify({
          overrides: [
            {
              filter: ["CLAUDE.md"],
              config: { MD041: true },
              combine: "merge",
            },
            {
              filter: ["docs/other.md"],
              config: { MD041: false },
              combine: "merge",
            },
          ],
        }),
      );
      const precErrors = [];
      const precRc = await runMergedOverrides({
        configPath: stdPath,
        globs: ["**/*.md"],
        cwd: callerDir,
        pkgDir,
        logMessage: () => {},
        logError: (m) => precErrors.push(m),
      });
      assert.equal(precRc, 1);
      assert.match(precErrors.join("\n"), /^CLAUDE\.md:1.*MD041/mu);
      assert.doesNotMatch(precErrors.join("\n"), /nested\/CLAUDE\.md/u);

      const mjsDir = path.join(tmp, "mjs-caller");
      fs.mkdirSync(path.join(mjsDir, "sub"), { recursive: true });
      fs.writeFileSync(
        path.join(mjsDir, ".markdownlint-cli2.mjs"),
        `export default {
  overrides: [{ filter: ["root-exempt.md"], config: { MD041: false }, combine: "merge" }]
};
`,
      );
      fs.writeFileSync(
        path.join(mjsDir, "sub", ".markdownlint-cli2.jsonc"),
        JSON.stringify({
          overrides: [
            {
              filter: ["sub-exempt.md"],
              config: { MD041: false },
              combine: "merge",
            },
          ],
        }),
      );
      fs.writeFileSync(path.join(mjsDir, "CLAUDE.md"), "@AGENTS.md\n");
      fs.writeFileSync(path.join(mjsDir, "root-exempt.md"), "No heading.\n");
      fs.writeFileSync(
        path.join(mjsDir, "sub", "sub-exempt.md"),
        "No heading.\n",
      );
      const mjsErrors = [];
      const mjsRc = await runMergedOverrides({
        configPath: stdPath,
        globs: ["**/*.md"],
        cwd: mjsDir,
        pkgDir,
        logMessage: () => {},
        logError: (m) => mjsErrors.push(m),
      });
      assert.equal(mjsRc, 0, mjsErrors.join("\n"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
