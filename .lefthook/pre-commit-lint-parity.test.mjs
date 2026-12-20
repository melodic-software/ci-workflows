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
import {
  evaluateComplexityRatchet,
  extractComplexityDiagnostics,
  main as runBiomeComplexityMain,
} from "./biome-complexity-staged.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBin(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env bash\n${body}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test("extractComplexityDiagnostics filters to complexity rules only", () => {
  const payload = JSON.stringify({
    diagnostics: [
      {
        category: "lint/complexity/noExcessiveCognitiveComplexity",
        location: { path: { file: "src/a.ts" } },
        description: "Complexity 19 exceeds 15",
      },
      {
        category: "lint/style/useConst",
        location: { path: { file: "src/a.ts" } },
        description: "Use const",
      },
      {
        category: "lint/complexity/useMaxParams",
        location: { path: { file: "src/b.ts" } },
        description: "6 parameters exceeds 5",
      },
    ],
  });
  assert.deepEqual(extractComplexityDiagnostics(payload), [
    {
      rule: "lint/complexity/noExcessiveCognitiveComplexity",
      file: "src/a.ts",
      message: "Complexity 19 exceeds 15",
    },
    {
      rule: "lint/complexity/useMaxParams",
      file: "src/b.ts",
      message: "6 parameters exceeds 5",
    },
  ]);
});

test("evaluateComplexityRatchet allows unchanged legacy count and flags regressions", () => {
  const rootDir = "/repo";
  const headDiagnostics = [
    {
      rule: "lint/complexity/noExcessiveCognitiveComplexity",
      file: "src/legacy.ts",
      message: "m1",
    },
    {
      rule: "lint/complexity/noExcessiveCognitiveComplexity",
      file: "src/new.ts",
      message: "m2",
    },
  ];
  const baseCounts = new Map([["src/legacy.ts", 1]]);
  assert.deepEqual(
    evaluateComplexityRatchet({ headDiagnostics, baseCounts, rootDir }),
    [{ file: "src/new.ts", baseCount: 0, headCount: 1 }],
  );
});

test("biome-complexity-staged honors kill switch and skips cleanly when biome is absent", () => {
  assert.equal(
    runBiomeComplexityMain(["src/a.ts"], {
      HOOK_BIOME_COMPLEXITY_ENABLED: "false",
    }),
    0,
  );
  assert.equal(runBiomeComplexityMain([], {}), 0);

  const tmp = makeTempDir("lh-biome-test-");
  try {
    execFileSync("git", ["init", "-q", tmp]);
    fs.writeFileSync(path.join(tmp, "sample.ts"), "export const x = 1;\n");
    const prev = process.cwd();
    process.chdir(tmp);
    try {
      const code = runBiomeComplexityMain(["sample.ts"], {
        BIOME_BIN: path.join(tmp, "missing-biome"),
      });
      assert.equal(code, 0);
    } finally {
      process.chdir(prev);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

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

test("biome-complexity-staged fails closed when biome exits 1 without JSON output", () => {
  const tmp = makeTempDir("lh-biome-failclosed-");
  try {
    execFileSync("git", ["init", "-q", tmp]);
    fs.writeFileSync(path.join(tmp, "sample.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(tmp, "complexity.json"), "{}\n");
    const fakeBiome = writeFakeBin(
      tmp,
      "biome",
      'if [[ "$1" == "--version" ]]; then echo "2.6.11"; exit 0; fi\necho "unsupported preset option" >&2\nexit 1',
    );
    const prev = process.cwd();
    process.chdir(tmp);
    try {
      assert.throws(
        () =>
          runBiomeComplexityMain(["sample.ts"], {
            BIOME_BIN: fakeBiome,
            BIOME_COMPLEXITY_CONFIG: path.join(tmp, "complexity.json"),
          }),
        /biome exited 1 without JSON diagnostics: unsupported preset option/u,
      );
    } finally {
      process.chdir(prev);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
