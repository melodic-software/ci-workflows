import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { changeFixtureRepo, withTool, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const FINDS_DOUBLE_SPACES_UNLESS_CONFIGURED = `#!${process.execPath}
const { existsSync, readFileSync, statSync } = require("node:fs");
const config = process.argv[process.argv.indexOf("--config") + 1];
const [, given = "20000"] = /^large_file_skip_byte_limit = ([0-9]+)$/m.exec(readFileSync(config, "utf8")) ?? [];
const limit = Number(given);
const isSkipped = (file) => limit > 0 && statSync(file).size > limit;
const files = process.argv.slice(process.argv.indexOf("--") + 1);
const isIgnored = existsSync(".sqruff");
const findingsIn = (file) =>
  readFileSync(file, "utf8").split("\\n").flatMap((text, index) =>
    text.includes("  ") && !isIgnored && !isSkipped(file)
      ? [{ range: { start: { line: index + 1 } }, message: "Expected only single space.", code: "LT01" }]
      : [],
  );
const report = Object.fromEntries(files.map((file) => [file, findingsIn(file)]));
console.log(JSON.stringify(report));
process.exitCode = Object.values(report).some((found) => found.length > 0) ? 1 : 0;
`;

const describeModel = (parts) => JSON.stringify({ asset: { version: "2.0" }, ...parts });

function packModel(json) {
  const content = json.padEnd(Math.ceil(json.length / 4) * 4);
  const header = Buffer.alloc(20);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + content.length, 8);
  header.writeUInt32LE(content.length, 12);
  header.write("JSON", 16);
  return `${header.toString("latin1")}${content}`;
}

const branches = (count) =>
  Array.from(
    { length: count },
    (_, index) => `    if a == ${index}:\n        return ${index}\n`,
  ).join("");
const functionWith = (count, name = "choose") => `def ${name}(a):\n${branches(count)}`;
const COMPLEXITY_LIMIT = 15;
const TOO_COMPLEX = COMPLEXITY_LIMIT + 1;

const LANGUAGES = [
  {
    tool: "complexipy",
    extension: "py",
    code: "complexipy/cognitive-complexity",
    good: functionWith(COMPLEXITY_LIMIT),
    bad: functionWith(TOO_COMPLEX),
    badEdited: `VALUE = 1\n\n\n${functionWith(TOO_COMPLEX)}`,
    worse: `${functionWith(TOO_COMPLEX)}\n\n${functionWith(TOO_COMPLEX, "select")}`,
  },
  {
    tool: "complexipy",
    extension: "py",
    code: "syntax-error",
    good: "VALUE = 1\n",
    bad: "def (:\n",
    badEdited: "def ((:\n",
  },
  {
    tool: "tombi",
    extension: "toml",
    code: "format",
    good: "a = 1\n",
    bad: "a=1\n",
    badEdited: "a=1\nb = 2\n",
    fix: "tombi format --offline --no-cache -- 'new.toml'",
  },
  {
    tool: "gdscript",
    extension: "gd",
    code: "format",
    good: "extends Node\n",
    bad: "extends   Node\n",
    badEdited: "extends   Node2D\n",
    fix: "gdformat './new.gd'",
  },
  {
    tool: "gdscript",
    extension: "gd",
    code: "function-name",
    good: "extends Node\n",
    bad: "func Bad():\n\tpass\n",
    badEdited: "func Bad():\n\treturn 1\n",
    worse: "func Bad():\n\tpass\n\n\nfunc Worse():\n\tpass\n",
  },
  {
    tool: "gdscript",
    extension: "gd",
    code: "syntax-error",
    good: "extends Node\n",
    bad: "func (((\n",
    badEdited: "func ((((\n",
  },
  {
    tool: "sqruff",
    extension: "sql",
    code: "LT01",
    good: "SELECT 1;\n",
    bad: "SELECT  1;\n",
    badEdited: "SELECT  2;\n",
    worse: "SELECT  1;\nSELECT  2;\n",
    fix: `sqruff --config "$STANDARDS_DIR/components/lefthook/sqruff.cfg" fix -- 'new.sql'`,
  },
  {
    tool: "jq",
    extension: "jq",
    code: "syntax-error",
    good: ". as $item | $item + $extra\n",
    bad: ".a |\n",
    badEdited: ".b |\n",
  },
  {
    tool: "jq",
    extension: "jq",
    code: "undefined-name",
    good: "def helper: 1;\n",
    bad: "helper\n",
    badEdited: "helper | other_helper\n",
  },
  {
    tool: "gltf",
    extension: "gltf",
    code: "UNRESOLVED_REFERENCE",
    good: describeModel({}),
    bad: describeModel({ scene: 5 }),
    badEdited: describeModel({ scene: 6 }),
    worse: describeModel({ scene: 5, nodes: [{ mesh: 3 }] }),
  },
  {
    tool: "gltf",
    extension: "glb",
    code: "syntax-error",
    good: packModel(describeModel({})),
    bad: "nothing\n",
    badEdited: "nothing at all\n",
  },
];

function change(t, scenario) {
  const { dir, gitEnv, git } = changeFixtureRepo({
    ...scenario,
    base: { "README.md": "x\n", ...scenario.base },
  });
  git("add", "-A");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-language-bin-"));
  writePinnedTool(bin, "sqruff", FINDS_DOUBLE_SPACES_UNLESS_CONFIGURED);
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-language-std-"));
  writeStandards(standardsDir, {
    "components/complexipy/complexipy.toml": `max-complexity-allowed = ${COMPLEXITY_LIMIT}\n`,
    "components/lefthook/sqruff.cfg": "[sqruff]\nlarge_file_skip_byte_limit = 0\n",
  });
  t.after(() => {
    for (const folder of [dir, bin, standardsDir])
      fs.rmSync(folder, { recursive: true, force: true });
  });
  const env = { ...gitEnv, PATH: `${bin}${path.delimiter}${gitEnv.PATH ?? ""}` };
  const defaults = { rootDir: dir, baseRef: "main", mode: "enforcing", env, standardsDir };
  const check = (options) => runStaticAnalysisCheck({ ...defaults, ...options });
  return { dir, env, check };
}

const locate = (findings) => findings.map(({ file, code }) => [file, code]);

for (const { tool, extension, code, good, bad, badEdited, worse, fix } of LANGUAGES) {
  const old = `old.${extension}`;
  const added = `new.${extension}`;
  const base = { [old]: bad };

  for (const mode of ["enforcing", "auto"]) {
    test(`${tool} ${mode} mode blocks a new file with a ${code} finding`, withTool(tool), (t) => {
      const { check } = change(t, { base, edit: { [added]: bad } });
      const { ok, blockingFindings } = check({ tool, mode });
      assert.equal(ok, false);
      assert.deepEqual(locate(blockingFindings), [[added, code]]);
      if (fix !== undefined) {
        assert.ok(blockingFindings[0].message.includes(`Fix: run \`${fix}\``));
      }
    });

    test(
      `${tool} ${mode} mode passes an old ${code} finding in a file that the change edits`,
      withTool(tool),
      (t) => {
        const { check } = change(t, { base, edit: { [old]: badEdited, [added]: good } });
        const result = check({ tool, mode });
        assert.deepEqual(locate(result.blockingFindings), []);
        assert.equal(result.ok, true);
      },
    );
  }

  for (const [how, scenario, options] of [
    ["leaves alone", { edit: { "README.md": "y\n" } }, {}],
    ["renames", { rename: [[old, `moved.${extension}`]] }, withTool(tool)],
  ]) {
    test(`${tool} passes an old ${code} finding in a file that the change ${how}`, options, (t) => {
      const { check } = change(t, { base, ...scenario });
      assert.equal(check({ tool }).ok, true);
    });
  }

  test(
    `${tool} lists an old ${code} finding and passes on a run without a base branch`,
    withTool(tool),
    (t) => {
      const { check } = change(t, { base });
      const { ok, advisoryFindings } = check({ tool, baseRef: "" });
      assert.equal(ok, true);
      assert.deepEqual(locate(advisoryFindings), [[old, code]]);
    },
  );

  if (worse !== undefined) {
    test(`${tool} blocks a file that gains another ${code} finding`, withTool(tool), (t) => {
      const { check } = change(t, { base, edit: { [old]: worse } });
      const { remedy } = check({ tool });
      assert.ok(remedy.includes(`  ${old} [${code}]: 1 before, 2 now`), remedy.join("\n"));
    });
  }
}

test(
  "complexipy blocks an old function over the limit that the change makes more complex",
  withTool("complexipy"),
  (t) => {
    const { check } = change(t, {
      base: { "old.py": functionWith(TOO_COMPLEX) },
      edit: { "old.py": functionWith(TOO_COMPLEX + 1) },
    });
    assert.ok(
      check({ tool: "complexipy" }).remedy.includes(
        "  old.py:1 [complexipy/cognitive-complexity]: choose was 16 before, choose is 17 now",
      ),
    );
  },
);

test(
  "complexipy keeps the shared limit when the repository sets a higher one",
  withTool("complexipy"),
  (t) => {
    const { check } = change(t, {
      edit: {
        "complexipy.toml": "max-complexity-allowed = 99\n",
        ".github/new.py": functionWith(TOO_COMPLEX),
      },
    });
    assert.deepEqual(locate(check({ tool: "complexipy" }).blockingFindings), [
      [".github/new.py", "complexipy/cognitive-complexity"],
    ]);
  },
);

test("complexipy leaves no cache in the repository", withTool("complexipy"), (t) => {
  const { dir, check } = change(t, { edit: { "new.py": functionWith(1) } });
  assert.equal(check({ tool: "complexipy" }).ok, true);
  assert.equal(fs.existsSync(path.join(dir, ".complexipy_cache")), false);
});

test(
  "tombi still blocks an old lint finding in a file that the change edits",
  withTool("tombi"),
  (t) => {
    const { check } = change(t, { base: { "a.toml": "a =\n" }, edit: { "a.toml": "a =\n\n" } });
    assert.deepEqual(locate(check({ tool: "tombi" }).blockingFindings), [
      ["a.toml", "syntax/expected-value"],
    ]);
  },
);

test(
  "tombi does not ask to format a configuration that leaves itself out, as in the commit hook",
  withTool("tombi"),
  (t) => {
    const { check } = change(t, {
      base: { "tombi.toml": '[files]\nexclude = ["tombi.toml"]\n' },
      edit: { "tombi.toml": '[files]\nexclude=["tombi.toml"]\n' },
    });
    assert.equal(check({ tool: "tombi" }).ok, true);
  },
);

test("sqruff blocks a finding that the change hides with a .sqruff file", (t) => {
  const { check } = change(t, { edit: { ".sqruff": "[sqruff]\n", "new.sql": "SELECT  1;\n" } });
  assert.deepEqual(locate(check({ tool: "sqruff" }).blockingFindings), [["new.sql", "LT01"]]);
});

test("sqruff checks a file over its default size limit with the shared setting", (t) => {
  const { check } = change(t, { edit: { "new.sql": `-- ${"x".repeat(20_000)}\nSELECT  1;\n` } });
  assert.deepEqual(locate(check({ tool: "sqruff" }).blockingFindings), [["new.sql", "LT01"]]);
});

test("a .sqruff file merges alone although the base branch has findings without it", (t) => {
  const { check } = change(t, {
    base: { "old.sql": "SELECT  1;\n" },
    edit: { ".sqruff": "[sqruff]\n" },
  });
  assert.equal(check({ tool: "sqruff" }).ok, true);
});

const loadModule = (name, folder) => `include ${JSON.stringify(name)} {"search": "${folder}"};`;

test("jq reads a module from the folder of the file that includes it", (t) => {
  const { check } = change(t, {
    edit: {
      "lib/helpers.jq": "def helper: 1;\n",
      "lib/program.jq": `${loadModule("helpers", "./")} helper\n`,
    },
  });
  assert.equal(check({ tool: "jq" }).ok, true);
});

for (const mode of ["auto", "enforcing"]) {
  test(`${mode} fails an unchanged jq program whose module lost a definition`, (t) => {
    const { check } = change(t, {
      base: {
        "shared/helpers.jq": "def helper: 1;\n",
        "shared/rows.jq": `${loadModule("helpers", "./")} def rows: helper;\n`,
        "report/program.jq": `${loadModule("rows", "../shared")} rows\n`,
        "report/broken-before.jq": "absent\n",
      },
      edit: { "shared/helpers.jq": "def renamed: 1;\n" },
    });
    const { blockingFindings } = check({ tool: "jq", mode });
    assert.deepEqual(locate(blockingFindings), [["report/program.jq", "undefined-name"]]);
  });
}

const HELPERS = JSON.stringify("helpers");
const SEARCHES = { "one folder": '"./"', "a list of folders": '["./lib", "./"]' };
const MODULE_FILES = ["helpers.jq", "helpers/helpers.jq"];
const MODULE_REMOVALS = [
  ["is deleted", (module) => ({ remove: [module] })],
  ["is renamed", (module) => ({ rename: [[module, "moved.jq"]] })],
];

for (const [where, search] of Object.entries(SEARCHES)) {
  for (const module of MODULE_FILES) {
    for (const [how, removal] of MODULE_REMOVALS) {
      test(`an unchanged jq program that searches ${where} fails when ${module} ${how}`, (t) => {
        const { check } = change(t, {
          base: {
            [module]: "def helper: 1;\n",
            "program.jq": `include ${HELPERS} {"search": ${search}}; helper\n`,
          },
          ...removal(module),
        });
        const { blockingFindings } = check({ tool: "jq" });
        assert.deepEqual(locate(blockingFindings), [["program.jq", "undefined-name"]]);
      });
    }
  }
}

test("a jq fragment that already lacks its helpers fails once its own syntax breaks", (t) => {
  const { check } = change(t, {
    base: { "fragment.jq": "helper\n" },
    edit: { "fragment.jq": "helper |\n" },
  });
  assert.deepEqual(locate(check({ tool: "jq" }).blockingFindings), [
    ["fragment.jq", "syntax-error"],
  ]);
});

test("jq gives no value to $ENV and $__loc__, which it defines itself", (t) => {
  const { check } = change(t, { edit: { "a.jq": "$ENV.HOME, $__loc__, $given\n" } });
  assert.equal(check({ tool: "jq" }).ok, true);
});

test("a runner without jq says to install it", (t) => {
  const { dir, check } = change(t, { edit: { "a.jq": ".\n" } });
  const bin = path.join(dir, "only-git");
  fs.mkdirSync(bin);
  const git = process.env.PATH.split(path.delimiter)
    .map((folder) => path.join(folder, "git"))
    .find((file) => fs.existsSync(file));
  fs.symlinkSync(git, path.join(bin, "git"));
  assert.throws(
    () => check({ tool: "jq", env: { ...process.env, PATH: bin } }),
    /jq is needed, but PATH has no such tool\. Fix: install jq .*Not a fix: /u,
  );
});

test("gltf reads the files that a model names, but none outside the repository", (t) => {
  const withBuffer = (uri) => describeModel({ buffers: [{ uri, byteLength: 4 }] });
  const outside = path.join(os.tmpdir(), `sa-gltf-${process.pid}.bin`);
  fs.writeFileSync(outside, "1234");
  t.after(() => fs.rmSync(outside));
  const { check } = change(t, {
    edit: {
      "shared/four bytes.bin": "1234",
      "models/reads.gltf": withBuffer("../shared/four%20bytes.bin"),
      "models/lacks.gltf": withBuffer("absent.bin"),
      "models/leaves.gltf": withBuffer(`../../${path.basename(outside)}`),
    },
  });
  assert.deepEqual(locate(check({ tool: "gltf" }).blockingFindings).sort(), [
    ["models/lacks.gltf", "IO_ERROR"],
    ["models/leaves.gltf", "IO_ERROR"],
  ]);
});

for (const mode of ["enforcing", "auto"]) {
  test(`gltf ${mode} mode blocks an edited model whose buffer the change deletes or cuts off, but not one whose buffer was already absent`, (t) => {
    const withBuffer = (uri, scene = {}) =>
      describeModel({ buffers: [{ uri, byteLength: 4 }], ...scene });
    const edited = { scenes: [{}] };
    const { dir, check } = change(t, {
      base: {
        "models/deleted.bin": "1234",
        "models/cut.bin": "1234",
        "models/deleted.gltf": withBuffer("deleted.bin"),
        "models/cut.gltf": withBuffer("cut.bin"),
        "models/old.gltf": withBuffer("absent.bin"),
      },
      remove: ["models/deleted.bin"],
      edit: {
        "models/cut.bin": "1",
        "models/deleted.gltf": withBuffer("deleted.bin", edited),
        "models/cut.gltf": withBuffer("cut.bin", edited),
        "models/old.gltf": withBuffer("absent.bin", edited),
      },
    });
    for (const [folder, prefix] of [
      ["", "models/"],
      ["models", ""],
    ]) {
      const { blockingFindings } = check({ tool: "gltf", mode, rootDir: path.join(dir, folder) });
      assert.deepEqual(locate(blockingFindings).sort(), [
        [`${prefix}cut.gltf`, "BUFFER_BYTE_LENGTH_MISMATCH"],
        [`${prefix}deleted.gltf`, "IO_ERROR"],
      ]);
    }
  });
}

for (const mode of ["enforcing", "auto"]) {
  test(`gltf ${mode} mode blocks an unchanged model when the change deletes, moves or damages a file that it names`, (t) => {
    const onePixel = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const withBuffer = (uri) => describeModel({ buffers: [{ uri, byteLength: 4 }] });
    const withTexture = (uri) => describeModel({ images: [{ uri }] });
    const { dir, check } = change(t, {
      base: {
        "models/deleted.bin": "1234",
        "models/moved.bin": "123456789",
        "models/four bytes.bin": "1234",
        "models/kept.bin": "1234",
        "models/skin.png": onePixel,
        "models/deleted.gltf": withBuffer("deleted.bin"),
        "models/moved.gltf": withBuffer("moved.bin"),
        "models/packed.glb": packModel(withBuffer("four%20bytes.bin")),
        "models/kept.gltf": withBuffer("kept.bin"),
        "models/painted.gltf": withTexture("skin.png"),
        "models/old.gltf": withBuffer("absent.bin"),
        "models/broken.gltf": "{",
      },
      remove: ["models/deleted.bin"],
      rename: [["models/moved.bin", "models/other.bin"]],
      edit: {
        "models/four bytes.bin": "1",
        "models/kept.bin": "4321",
        "models/skin.png": onePixel.subarray(0, 20),
      },
    });
    for (const [folder, prefix] of [
      ["", "models/"],
      ["models", ""],
    ]) {
      const { blockingFindings } = check({ tool: "gltf", mode, rootDir: path.join(dir, folder) });
      assert.deepEqual(locate(blockingFindings).sort(), [
        [`${prefix}deleted.gltf`, "IO_ERROR"],
        [`${prefix}moved.gltf`, "IO_ERROR"],
        [`${prefix}packed.glb`, "BUFFER_BYTE_LENGTH_MISMATCH"],
        [`${prefix}painted.gltf`, "IMAGE_UNEXPECTED_EOS"],
      ]);
    }
  });
}

test("gltf reports an extension that it cannot check, and passes", (t) => {
  const { check } = change(t, {
    edit: { "new.gltf": describeModel({ extensionsUsed: ["ACME_x"] }) },
  });
  const { ok, advisoryFindings } = check({ tool: "gltf" });
  assert.equal(ok, true);
  assert.deepEqual(locate(advisoryFindings), [["new.gltf", "UNSUPPORTED_EXTENSION"]]);
});

for (const { tool, extension, code, bad } of LANGUAGES) {
  test(`${tool} leaves an excluded file with a ${code} finding out`, (t) => {
    const file = `template.${extension}`;
    const { check, env } = change(t, { edit: { [file]: bad } });
    const exclusions = JSON.stringify([{ glob: file, reason: "a template" }]);
    const excludingEnv = { ...env, [`STATIC_ANALYSIS_EXCLUDE_${tool.toUpperCase()}`]: exclusions };
    assert.equal(check({ tool, env: excludingEnv }).ok, true);
  });
}

test("an unchanged jq program in a checked subfolder fails when its module loses a definition", (t) => {
  const { dir, check } = change(t, {
    base: {
      "app/helpers.jq": "def helper: 1;\n",
      "app/program.jq": `include ${HELPERS} {"search": "./"}; helper\n`,
    },
    edit: { "app/helpers.jq": "def other: 1;\n" },
  });
  const { blockingFindings } = check({ tool: "jq", rootDir: path.join(dir, "app") });
  assert.deepEqual(locate(blockingFindings), [["program.jq", "undefined-name"]]);
});

test("an old finding in a jq program that moves into a new checked subfolder passes", (t) => {
  const { dir, check } = change(t, {
    base: { "lib/program.jq": "absent\n" },
    remove: ["lib/program.jq"],
    edit: { "app/program.jq": "absent\n" },
  });
  assert.equal(check({ tool: "jq", rootDir: path.join(dir, "app") }).ok, true);
});
