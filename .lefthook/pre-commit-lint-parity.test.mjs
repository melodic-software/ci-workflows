import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  parseAstGrepFindings,
  main as runAstGrepMain,
} from "./ast-grep-staged.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBin(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env bash\n${body}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test("parseAstGrepFindings parses compact JSON array cleanly", () => {
  const findings = parseAstGrepFindings(
    JSON.stringify([
      {
        ruleId: "no-boolean-literal-equality-ts",
        file: "src/x.ts",
        range: { start: { line: 41 } },
        message: "Avoid comparing boolean expressions against true/false",
      },
    ]),
  );
  assert.deepEqual(findings, [
    {
      ruleId: "no-boolean-literal-equality-ts",
      file: "src/x.ts",
      line: 42,
      message: "Avoid comparing boolean expressions against true/false",
    },
  ]);
});

test("ast-grep-staged blocks newly introduced findings and skips when binary is absent", () => {
  assert.equal(
    runAstGrepMain(["src/a.ts"], { HOOK_AST_GREP_ENABLED: "false" }),
    0,
  );
  const tmp = makeTempDir("lh-sg-test-");
  try {
    execFileSync("git", ["init", "-q", tmp]);
    fs.writeFileSync(path.join(tmp, "sgconfig.yaml"), "ruleDirs: [rules]\n");
    fs.writeFileSync(path.join(tmp, "sample.ts"), "export const a = 1;\n");
    const fakeSg = writeFakeBin(
      tmp,
      "ast-grep",
      'if [[ "$1" == "--version" ]]; then echo "0.51.4"; exit 0; fi\necho \'[{"ruleId":"no-boolean-literal-equality-ts","file":"sample.ts","range":{"start":{"line":0}},"message":"bad bool"}]\'\nexit 1',
    );
    const prev = process.cwd();
    process.chdir(tmp);
    try {
      assert.equal(
        runAstGrepMain(["sample.ts"], {
          AST_GREP_BIN: path.join(tmp, "missing-sg"),
        }),
        0,
      );
      assert.equal(
        runAstGrepMain(["sample.ts"], {
          AST_GREP_BIN: fakeSg,
          AST_GREP_CONFIG: path.join(tmp, "sgconfig.yaml"),
        }),
        1,
      );
    } finally {
      process.chdir(prev);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
