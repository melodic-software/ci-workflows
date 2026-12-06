import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";

const SRC_ROOT = path.resolve(import.meta.dirname, "..", "src");
const SLICES_ROOT = path.join(SRC_ROOT, "slices");
const SHARED_ROOT = path.join(SRC_ROOT, "shared");
const MAX_MODULE_LINES = 400;
const MAX_README_BYTES = 5120;
const BUILTIN_SET = new Set(
  builtinModules.map((name) => name.replace(/^node:/u, "")),
);

const EXPECTED_SLICES = [
  "adapters",
  "auto-merge",
  "checks",
  "config",
  "dependabot-tier",
  "diff-partition",
  "dossier",
  "external-reviewers",
  "intake",
  "observability",
  "pr-pipeline",
  "sweep",
  "unblock",
  "work",
];

/**
 * @param {string} dir
 * @param {{ readonly includeTests?: boolean }} [options]
 * @returns {string[]}
 */
function walkFiles(dir, { includeTests = false } = {}) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { includeTests }));
    } else if (/\.(?:mjs|ts)$/u.test(entry.name)) {
      if (!includeTests && /\.test\.(?:mjs|ts)$/u.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out.sort();
}

/** @param {string} source @returns {string[]} */
function extractImports(source) {
  const staticMatches = [
    ...source.matchAll(
      /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu,
    ),
  ].map((m) => /** @type {string} */ (m[1]));
  const dynamicMatches = [
    ...source.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu),
  ].map((m) => /** @type {string} */ (m[1]));
  return [...staticMatches, ...dynamicMatches];
}

/** @param {string} spec @returns {boolean} */
function isNodeBuiltin(spec) {
  return spec.startsWith("node:") || BUILTIN_SET.has(spec.split("/")[0] ?? "");
}

/**
 * Resolve a relative or `#shared/*` subpath import from `fromFile` to an actual `.mjs` / `.ts` / `.d.ts` file path.
 * @param {string} fromFile
 * @param {string} spec
 * @returns {string | null}
 */
function resolveRelativeImport(fromFile, spec) {
  let candidate;
  if (spec.startsWith("#shared/")) {
    candidate = path.resolve(SHARED_ROOT, spec.slice("#shared/".length));
  } else if (spec.startsWith(".")) {
    candidate = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }
  if (existsSync(candidate)) return candidate;
  if (candidate.endsWith(".js")) {
    const tsFile = `${candidate.slice(0, -3)}.ts`;
    if (existsSync(tsFile)) return tsFile;
    const dtsFile = `${candidate.slice(0, -3)}.d.ts`;
    if (existsSync(dtsFile)) return dtsFile;
  }
  return candidate;
}

test("Rule 1: slices/config is 100% pure JS (zero Node builtins or network fetch)", () => {
  const files = walkFiles(path.join(SLICES_ROOT, "config"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const forbidden = extractImports(text).filter(isNodeBuiltin);
    assert.deepEqual(
      forbidden,
      [],
      `${path.relative(SRC_ROOT, file)} must not import Node builtins (got ${forbidden.join(", ")})`,
    );
    assert.doesNotMatch(
      text,
      /\bfetch\s*\(/u,
      `${path.relative(SRC_ROOT, file)} must not perform network fetch()`,
    );
  }
});

test("Rule 2: shared/ never imports from slices/, and pure slices stay zero-I/O", () => {
  for (const file of walkFiles(SHARED_ROOT)) {
    const imports = extractImports(readFileSync(file, "utf8"));
    for (const spec of imports) {
      const resolved = resolveRelativeImport(file, spec);
      if (resolved !== null) {
        assert.equal(
          resolved.startsWith(`${SLICES_ROOT}${path.sep}`),
          false,
          `${path.relative(SRC_ROOT, file)} violated shared->slices rule by importing ${spec}`,
        );
      }
      assert.equal(
        isNodeBuiltin(spec),
        false,
        `${path.relative(SRC_ROOT, file)} must remain zero-I/O (imported ${spec})`,
      );
    }
  }

  const ioSlices = new Set(["adapters", "observability"]);
  for (const pureSlice of EXPECTED_SLICES.filter((s) => !ioSlices.has(s))) {
    for (const file of walkFiles(path.join(SLICES_ROOT, pureSlice))) {
      const imports = extractImports(readFileSync(file, "utf8"));
      for (const spec of imports) {
        assert.equal(
          isNodeBuiltin(spec),
          false,
          `${path.relative(SRC_ROOT, file)} must remain zero-I/O (imported ${spec})`,
        );
        const resolved = resolveRelativeImport(file, spec);
        if (resolved !== null) {
          const rel = path.relative(SRC_ROOT, resolved).replaceAll("\\", "/");
          if (rel.startsWith("slices/")) {
            const targetSlice = rel.split("/")[1] ?? "";
            assert.equal(
              ioSlices.has(targetSlice),
              false,
              `${path.relative(SRC_ROOT, file)} must remain zero-I/O and must not import I/O slice ${targetSlice} (${spec})`,
            );
          }
        }
      }
    }
  }
});

test("Rule 3: vertical slice isolation — production slice files never import other slices; tests only use slice barrels", () => {
  for (const sliceName of EXPECTED_SLICES) {
    const sliceDir = path.join(SLICES_ROOT, sliceName);
    for (const file of walkFiles(sliceDir, { includeTests: true })) {
      const isTestFile = /\.test\.(?:mjs|ts)$/u.test(file);
      for (const spec of extractImports(readFileSync(file, "utf8"))) {
        if (isNodeBuiltin(spec)) continue;
        const resolved = resolveRelativeImport(file, spec);
        if (resolved === null) continue;
        const rel = path.relative(SRC_ROOT, resolved).replaceAll("\\", "/");
        if (rel === "index.mjs" || rel === "index.d.ts") {
          assert.fail(
            `${path.relative(SRC_ROOT, file)} must not import root barrel ${spec}`,
          );
        }
        if (rel.startsWith("slices/")) {
          const parts = rel.split("/");
          const targetSlice = parts[1];
          if (targetSlice !== sliceName) {
            if (!isTestFile) {
              assert.fail(
                `${path.relative(SRC_ROOT, file)} imported sibling slice ${targetSlice} (${spec}); extract shared primitives to src/shared/ instead of sideways slice imports`,
              );
            }
            const targetLeaf = parts.slice(2).join("/");
            assert.ok(
              targetLeaf === "index.mjs" ||
                targetLeaf === "index.ts" ||
                targetLeaf === "index.js",
              `${path.relative(SRC_ROOT, file)} imported internal file ${rel}; cross-slice test imports must target slices/${targetSlice}/index.mjs or index.ts`,
            );
          }
        } else {
          assert.ok(
            rel.startsWith("shared/"),
            `${path.relative(SRC_ROOT, file)} may only import shared/ or slice barrels (got ${rel})`,
          );
        }
      }
    }
  }

  const claude = readFileSync(
    path.join(SLICES_ROOT, "adapters", "claude-adapter.mjs"),
    "utf8",
  );
  const custom = readFileSync(
    path.join(SLICES_ROOT, "adapters", "custom-command-adapter.mjs"),
    "utf8",
  );
  assert.deepEqual(
    extractImports(claude).filter((s) => s.includes("custom-command")),
    [],
  );
  assert.deepEqual(
    extractImports(custom).filter((s) => s.includes("claude")),
    [],
  );
});

test("Rule 4: zero circular imports across all factory-core modules", () => {
  const files = walkFiles(SRC_ROOT);
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  for (const file of files) {
    const deps = [];
    for (const spec of extractImports(readFileSync(file, "utf8"))) {
      const resolved = resolveRelativeImport(file, spec);
      if (resolved && existsSync(resolved) && !resolved.endsWith(".d.ts")) {
        deps.push(resolved);
      }
    }
    graph.set(file, deps);
  }

  /** @type {Map<string, 0 | 1 | 2>} */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[]} */
  const cycles = [];

  /** @param {string} node */
  function visit(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const start = stack.indexOf(next);
        cycles.push(
          [...stack.slice(start), next]
            .map((p) => path.relative(SRC_ROOT, p))
            .join(" -> "),
        );
      } else if (nextState === 0) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) {
      visit(file);
    }
  }
  assert.deepEqual(cycles, [], `circular imports found:\n${cycles.join("\n")}`);
});

test("Rule 5: every module <400 LOC, zero MediatR hops, zero v1/v2 paths, zero hardcoded org names/IDs", () => {
  const files = walkFiles(SRC_ROOT);
  for (const file of files) {
    const rel = path.relative(SRC_ROOT, file);
    const text = readFileSync(file, "utf8");
    const lineCount = text.split("\n").length;
    assert.ok(
      lineCount < MAX_MODULE_LINES,
      `${rel} is ${lineCount} lines, must stay strictly < ${MAX_MODULE_LINES} LOC`,
    );
    assert.doesNotMatch(
      rel,
      /(?:^|[-_./])v[12](?:\.|$)/iu,
      `${rel} must not introduce internal v1/v2 parallel paths`,
    );
    assert.doesNotMatch(
      text,
      /\b(?:MediatR|IMediator|IRequestHandler|sendCommand)\b/u,
      `${rel} must not embed MediatR single-handler indirection`,
    );
    assert.doesNotMatch(
      text,
      /\b(?:melodic-software|claude-code-plugins)\b/u,
      `${rel} must not hardcode consumer org/repository names`,
    );
    assert.doesNotMatch(
      text,
      /@factory\/core\b/u,
      `${rel} must not reference stale @factory/core alias; use @melodic-software/factory-core`,
    );
    if (rel !== "shared/github-bots.ts") {
      assert.doesNotMatch(
        text,
        /\b\d{8,12}\b/u,
        `${rel} must not embed bare magic GitHub numeric IDs (use shared/github-bots.ts)`,
      );
    }
  }
});

test("Rule 6: every vertical slice provides index.mjs, unit tests, and keeps any optional README.md <5KB", () => {
  const actualSlices = readdirSync(SLICES_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(actualSlices, EXPECTED_SLICES);

  for (const sliceName of actualSlices) {
    const sliceDir = path.join(SLICES_ROOT, sliceName);
    assert.ok(
      existsSync(path.join(sliceDir, "index.mjs")) ||
        existsSync(path.join(sliceDir, "index.ts")),
      `slices/${sliceName} missing index.mjs or index.ts barrel`,
    );
    const readmePath = path.join(sliceDir, "README.md");
    if (existsSync(readmePath)) {
      assert.ok(
        statSync(readmePath).size < MAX_README_BYTES,
        `slices/${sliceName}/README.md exceeds 5KB budget`,
      );
    }
    const tests = readdirSync(sliceDir).filter((f) =>
      /\.test\.(?:mjs|ts)$/u.test(f),
    );
    assert.ok(
      tests.length > 0,
      `slices/${sliceName} must co-locate at least one *.test.mjs or *.test.ts file`,
    );
  }
});

test("Rule 7: factory composite action scripts under .github/actions stay strictly <400 LOC", () => {
  const repoRoot = path.resolve(SRC_ROOT, "..", "..", "..");
  const guardedActions = [
    ".github/actions/run-factory-core",
    ".github/actions/check-static-analysis",
    ".github/actions/publish-verified-commit",
  ];
  for (const relDir of guardedActions) {
    const absDir = path.join(repoRoot, relDir);
    const files = walkFiles(absDir, { includeTests: false }).filter((f) =>
      f.endsWith(".mjs"),
    );
    assert.ok(
      files.length > 0,
      `${relDir} must contain at least one non-test .mjs module`,
    );
    for (const file of files) {
      const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
      const lineCount = readFileSync(file, "utf8").split("\n").length;
      assert.ok(
        lineCount < MAX_MODULE_LINES,
        `${rel} is ${lineCount} lines, must stay strictly < ${MAX_MODULE_LINES} LOC`,
      );
    }
  }
});

test("Rule 8: exported interfaces in shared/ and pure slices declare readonly properties", () => {
  const excludedRelPaths = new Set(["slices/diff-partition/diff-summary.ts"]);
  const ioSlices = new Set(["adapters"]);
  const files = walkFiles(SRC_ROOT, { includeTests: false }).filter((f) =>
    f.endsWith(".ts"),
  );
  const violations = [];
  for (const file of files) {
    const rel = path.relative(SRC_ROOT, file).replaceAll("\\", "/");
    if (excludedRelPaths.has(rel)) continue;
    if (rel.startsWith("slices/") && ioSlices.has(rel.split("/")[1] ?? "")) {
      continue;
    }
    const lines = readFileSync(file, "utf8").split("\n");
    let inExportedInterface = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (/^export interface\s+/u.test(line)) {
        inExportedInterface = true;
      } else if (inExportedInterface && /^\}/u.test(line)) {
        inExportedInterface = false;
      } else if (
        inExportedInterface &&
        /^\s+[A-Za-z_][A-Za-z0-9_]*\??:/u.test(line) &&
        !/^\s+readonly\s/u.test(line)
      ) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `mutable fields in exported pure interfaces:\n${violations.join("\n")}`,
  );
});
