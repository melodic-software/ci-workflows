import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";

const SRC_ROOT = path.resolve(import.meta.dirname, "..", "src");
const PKG_ROOT = path.resolve(import.meta.dirname, "..");
const SLICES_ROOT = path.join(SRC_ROOT, "slices");
const SHARED_ROOT = path.join(SRC_ROOT, "shared");
const AUTOMATION_CORE_PACKAGE = "@melodic-software/automation-core";
const MAX_MODULE_LINES = 400;
const MAX_README_BYTES = 5120;
const BUILTIN_SET = new Set(
  builtinModules.map((name) => name.replace(/^node:/u, "")),
);

const EXPECTED_SLICES = [
  "bottlenecks",
  "daemon",
  "dashboard",
  "status",
  "trace",
  "watch-pr",
  "web-ui",
  "worktree-audit",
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
 * @param {string} fromFile
 * @param {string} spec
 * @returns {string | null}
 */
function resolveRelativeImport(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const candidate = path.resolve(path.dirname(fromFile), spec);
  if (existsSync(candidate)) return candidate;
  if (candidate.endsWith(".js")) {
    const tsFile = `${candidate.slice(0, -3)}.ts`;
    if (existsSync(tsFile)) return tsFile;
    const dtsFile = `${candidate.slice(0, -3)}.d.ts`;
    if (existsSync(dtsFile)) return dtsFile;
  }
  return candidate;
}

test("Rule 1: shared/ never imports from slices/, and pure slices stay zero-I/O", () => {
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

  const ioSlices = new Set(["daemon", "web-ui", "worktree-audit"]);
  for (const pureSlice of [
    "watch-pr",
    "status",
    "bottlenecks",
    "dashboard",
    "trace",
  ]) {
    for (const file of walkFiles(path.join(SLICES_ROOT, pureSlice))) {
      const text = readFileSync(file, "utf8");
      assert.doesNotMatch(
        text,
        /\bfetch\s*\(/u,
        `${path.relative(SRC_ROOT, file)} must not call fetch()`,
      );
      for (const spec of extractImports(text)) {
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
              `${path.relative(SRC_ROOT, file)} must not import I/O slice ${targetSlice} (${spec})`,
            );
          }
        }
      }
    }
  }
});

test("Rule 2: vertical slice isolation — slices/<A> may only import shared/, slices/<B>/index.mjs, or @melodic-software/automation-core", () => {
  const violations = [];
  for (const sliceName of EXPECTED_SLICES) {
    const sliceDir = path.join(SLICES_ROOT, sliceName);
    for (const file of walkFiles(sliceDir, { includeTests: true })) {
      for (const spec of extractImports(readFileSync(file, "utf8"))) {
        if (isNodeBuiltin(spec)) continue;
        if (
          spec === AUTOMATION_CORE_PACKAGE ||
          spec.startsWith(`${AUTOMATION_CORE_PACKAGE}/`)
        ) {
          continue;
        }
        const resolved = resolveRelativeImport(file, spec);
        if (resolved === null) continue;
        const rel = path.relative(SRC_ROOT, resolved).replaceAll("\\", "/");
        if (rel.startsWith("slices/")) {
          const parts = rel.split("/");
          const targetSlice = parts[1];
          if (targetSlice !== sliceName) {
            const targetLeaf = parts.slice(2).join("/");
            if (
              targetLeaf !== "index.mjs" &&
              targetLeaf !== "index.ts" &&
              targetLeaf !== "index.js"
            ) {
              violations.push(
                `${path.relative(SRC_ROOT, file)} imported internal file ${rel}; cross-slice imports must target slices/${targetSlice}/index.mjs or index.ts`,
              );
            }
          }
        } else if (!rel.startsWith("shared/")) {
          violations.push(
            `${path.relative(SRC_ROOT, file)} may only import shared/, slice barrels, or ${AUTOMATION_CORE_PACKAGE} (got ${spec})`,
          );
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("Rule 3: zero circular imports across all automation-console modules", () => {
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
    if ((state.get(file) ?? 0) === 0) visit(file);
  }
  assert.deepEqual(cycles, [], `circular imports found:\n${cycles.join("\n")}`);
});

test("Rule 4: every module <400 LOC, zero MediatR hops, zero v1/v2 paths, zero hardcoded org names/IDs", () => {
  for (const file of walkFiles(SRC_ROOT)) {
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
    const textWithoutWorkspacePkg = text.replaceAll(
      AUTOMATION_CORE_PACKAGE,
      "@workspace/automation-core",
    );
    assert.doesNotMatch(
      textWithoutWorkspacePkg,
      /\b(?:melodic-software|claude-code-plugins)\b/u,
      `${rel} must not hardcode consumer org/repository names`,
    );
    assert.doesNotMatch(
      text,
      /@automation\/core\b/u,
      `${rel} must not reference stale @automation/core alias; use ${AUTOMATION_CORE_PACKAGE}`,
    );
    assert.doesNotMatch(
      text,
      /\b\d{8,12}\b/u,
      `${rel} must not embed bare magic GitHub numeric IDs`,
    );
  }
});

test("Rule 5: every vertical slice provides index.mjs, unit tests, and keeps any optional README.md <5KB", () => {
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

test("Rule 6: zero relative cross-package ../../automation-core imports anywhere in automation-console", () => {
  const dirs = [
    SRC_ROOT,
    path.join(PKG_ROOT, "bin"),
    path.join(PKG_ROOT, "test"),
  ];
  for (const dir of dirs) {
    for (const file of walkFiles(dir, { includeTests: true })) {
      const rel = path.relative(PKG_ROOT, file).replaceAll("\\", "/");
      for (const spec of extractImports(readFileSync(file, "utf8"))) {
        assert.doesNotMatch(
          spec,
          /(?:\.\.\/)+automation-core(?:\/|$)/u,
          `${rel} must import ${AUTOMATION_CORE_PACKAGE} via workspace exports instead of relative path "${spec}"`,
        );
        const resolved = resolveRelativeImport(file, spec);
        if (resolved !== null) {
          assert.ok(
            resolved === PKG_ROOT ||
              resolved.startsWith(`${PKG_ROOT}${path.sep}`),
            `${rel} must not use relative import "${spec}" escaping packages/automation-console`,
          );
        }
      }
    }
  }
});
