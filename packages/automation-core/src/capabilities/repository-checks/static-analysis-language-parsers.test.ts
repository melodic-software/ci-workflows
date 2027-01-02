import assert from "node:assert/strict";
import test from "node:test";

import {
  parseComplexipyFindings,
  parseGdformatFindings,
  parseGdlintFindings,
  parseGltfReport,
  parseJqCompileFindings,
  parseJsonLinesFindings,
  parseSqruffJsonFindings,
  parseTombiGithubFindings,
} from "./index.ts";

const UNREADABLE_SCRIPT = [
  "scripts/broken.gd:",
  "",
  "func (((",
  "     ^",
  "",
  "Unexpected token Token('LPAR', '(') at line 1, column 6.",
  "Expected one of: ",
  "\t* NAME",
  "",
].join("\n");
const SYNTAX_ERROR = {
  tool: "gdscript",
  file: "scripts/broken.gd",
  line: 1,
  code: "syntax-error",
  message: "Unexpected token Token('LPAR', '(') at line 1, column 6.",
};

test("complexipy measures each function, and reports files that it cannot read from stderr", () => {
  const rows = [
    {
      description: "Function 'Shop::price' has cognitive complexity 21 (max allowed: 15).",
      check_name: "complexipy/cognitive-complexity",
      location: { path: "shop/price list.py", lines: { begin: 7 } },
    },
  ];
  const stderr =
    "error: Failed to process shop/broken.py - Please check file/folder exists or check syntax\n";
  assert.deepEqual(parseComplexipyFindings({ stdout: JSON.stringify(rows), stderr }), [
    {
      tool: "complexipy",
      file: "shop/price list.py",
      line: 7,
      code: "complexipy/cognitive-complexity",
      message:
        "Function 'Shop::price' has cognitive complexity 21 (max allowed: 15). Fix: move one cohesive step into its own function.",
      measure: { subject: "Shop::price", value: 21 },
    },
    {
      tool: "complexipy",
      file: "shop/broken.py",
      code: "syntax-error",
      message: "Please check file/folder exists or check syntax",
    },
  ]);
});

test("tombi reports an unformatted file without a line", () => {
  assert.deepEqual(
    parseTombiGithubFindings(
      "::error file=/repo/a.toml,title=tombi (not-formatted)::a.toml: File is not formatted\n1 file failed to be formatted\n",
      "/repo",
    ),
    [
      {
        tool: "tombi",
        file: "a.toml",
        code: "not-formatted",
        message: "a.toml: File is not formatted",
      },
    ],
  );
});

test("gdlint reports rule findings on stdout and files that it cannot read on stderr", () => {
  const rows = [
    {
      description: 'Function name "Bad" is not valid',
      check_name: "function-name",
      location: { path: "./scripts/a.gd", lines: { begin: 2 } },
    },
  ];
  assert.deepEqual(
    parseGdlintFindings({ stdout: JSON.stringify(rows), stderr: UNREADABLE_SCRIPT }),
    [
      {
        tool: "gdscript",
        file: "scripts/a.gd",
        line: 2,
        code: "function-name",
        message: 'Function name "Bad" is not valid',
      },
      SYNTAX_ERROR,
    ],
  );
});

test("gdformat reports unformatted files, files that it cannot read and files that it cannot format", () => {
  assert.deepEqual(
    parseGdformatFindings(
      [
        "would reformat ./scripts/a.gd",
        UNREADABLE_SCRIPT,
        "./scripts/dedent.gd:",
        "",
        "Unexpected dedent to column 1. Expected dedent to 0",
        "scripts/unstable.gd: Failed to format, formatted code is unstable",
        "1 file would be reformatted, 3 files would be left unchanged.",
      ].join("\n"),
    ),
    [
      { tool: "gdscript", file: "scripts/a.gd", code: "format", message: "File is not formatted." },
      {
        tool: "gdscript",
        file: "scripts/unstable.gd",
        code: "format-failure",
        message: "Failed to format, formatted code is unstable",
      },
      SYNTAX_ERROR,
      {
        tool: "gdscript",
        file: "scripts/dedent.gd",
        code: "syntax-error",
        message: "Unexpected dedent to column 1. Expected dedent to 0",
      },
    ],
  );
});

test("sqruff findings carry the rule, and a syntax error where sqruff names no rule", () => {
  const at = (line: number) => ({ start: { line, character: 1 }, end: { line, character: 1 } });
  assert.deepEqual(
    parseSqruffJsonFindings(
      JSON.stringify({
        "good.sql": [],
        "db/bad.sql": [
          { range: at(1), message: "Expected only single space.", code: "LT01" },
          { range: at(3), message: "Unparsable section", code: null },
        ],
      }),
    ),
    [
      {
        tool: "sqruff",
        file: "db/bad.sql",
        line: 1,
        code: "LT01",
        message: "Expected only single space.",
      },
      {
        tool: "sqruff",
        file: "db/bad.sql",
        line: 3,
        code: "syntax-error",
        message: "Unparsable section",
      },
    ],
  );
  assert.deepEqual(parseSqruffJsonFindings(""), []);
});

test("jq gives one finding for each kind of error in a file, with the first line and the number of others", () => {
  const undefinedNames = [
    "jq: error: lane_runs/1 is not defined at <top-level>, line 2, column 21:",
    "    lane_runs($wf)",
    "jq: error: records/0 is not defined at <top-level>, line 3, column 38:",
    "jq: 2 compile errors",
  ].join("\n");
  assert.deepEqual(parseJqCompileFindings(undefinedNames, "lib/a.jq"), [
    {
      tool: "jq",
      file: "lib/a.jq",
      line: 2,
      code: "undefined-name",
      message: "lane_runs/1 is not defined (and 1 more)",
    },
  ]);
  assert.deepEqual(
    parseJqCompileFindings(
      "jq: error: syntax error, unexpected '}' (Unix shell quoting issues?) at <top-level>, line 4:\njq: 1 compile error\n",
      "a.jq",
    ),
    [
      {
        tool: "jq",
        file: "a.jq",
        line: 4,
        code: "syntax-error",
        message: "syntax error, unexpected '}' (Unix shell quoting issues?)",
      },
    ],
  );
  assert.deepEqual(parseJqCompileFindings("jq: error: module not found: zz\n\n", "a.jq"), [
    { tool: "jq", file: "a.jq", code: "undefined-name", message: "module not found: zz" },
  ]);
});

test("JSON Lines findings carry the line, and only the file when jq could not read it", () => {
  const fix = "Fix: write one complete JSON value on each line, with no blank line.";
  assert.deepEqual(
    parseJsonLinesFindings(
      "a:1.jsonl:12: 01 is not valid in JSON\na:1.jsonl: jq: failed\n",
      "a:1.jsonl",
    ),
    [
      {
        tool: "jq",
        file: "a:1.jsonl",
        line: 12,
        code: "syntax-error",
        message: `01 is not valid in JSON. ${fix}`,
      },
      { tool: "jq", file: "a:1.jsonl", code: "syntax-error", message: `jq: failed. ${fix}` },
    ],
  );
});

test("gltf keeps errors and extensions that it cannot check, and says where they are", () => {
  const issues = [
    { severity: 0, code: "UNRESOLVED_REFERENCE", message: "Unresolved.", pointer: "/scene" },
    { severity: 2, code: "UNSUPPORTED_EXTENSION", message: "Cannot validate.", pointer: "" },
    { severity: 2, code: "UNUSED_OBJECT", message: "Unused.", pointer: "/nodes/0" },
    { severity: 0, message: "Not a model." },
  ];
  assert.deepEqual(parseGltfReport(JSON.stringify({ "a.glb": issues, "b.glb": [] })), [
    {
      tool: "gltf",
      file: "a.glb",
      code: "UNRESOLVED_REFERENCE",
      message: "Unresolved. (at /scene)",
    },
    { tool: "gltf", file: "a.glb", code: "UNSUPPORTED_EXTENSION", message: "Cannot validate." },
    { tool: "gltf", file: "a.glb", code: "syntax-error", message: "Not a model." },
  ]);
  assert.deepEqual(parseGltfReport(""), []);
});
