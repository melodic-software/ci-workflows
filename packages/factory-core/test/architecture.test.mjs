import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";

const SRC_ROOT = path.resolve(import.meta.dirname, "..", "src");
const MAX_MODULE_LINES = 400;
const BUILTIN_SET = new Set(
  builtinModules.map((name) => name.replace(/^node:/u, "")),
);

/** @param {string} dir @returns {string[]} */
function walkFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (/\.(?:mjs|ts)$/u.test(entry.name)) {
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

test("Rule 1: config-resolver is 100% pure JS (zero FS, child_process, or network imports)", () => {
  const files = walkFiles(path.join(SRC_ROOT, "config-resolver"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const imports = extractImports(text);
    const forbidden = imports.filter(isNodeBuiltin);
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

test("Rule 2: pure IR and policy passes never import frontends, backends, or adapters", () => {
  for (const layer of ["ir", "passes"]) {
    for (const file of walkFiles(path.join(SRC_ROOT, layer))) {
      const imports = extractImports(readFileSync(file, "utf8"));
      for (const spec of imports) {
        assert.doesNotMatch(
          spec,
          /(?:^|\/)(?:frontends|backends|adapters)(?:\/|$)/u,
          `${path.relative(SRC_ROOT, file)} violated layer boundary by importing ${spec}`,
        );
        assert.equal(
          spec.startsWith("node:"),
          false,
          `${path.relative(SRC_ROOT, file)} must remain zero-I/O (imported ${spec})`,
        );
      }
    }
  }
});

test("Rule 3: concrete adapters stay isolated (no cross-adapter runtime imports)", () => {
  const claude = readFileSync(
    path.join(SRC_ROOT, "adapters", "claude.mjs"),
    "utf8",
  );
  const custom = readFileSync(
    path.join(SRC_ROOT, "adapters", "custom-command.mjs"),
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

test("Rule 4: every module stays under 400 LOC and carries zero hardcoded org/repo names or magic GitHub IDs", () => {
  const files = walkFiles(SRC_ROOT);
  for (const file of files) {
    const rel = path.relative(SRC_ROOT, file);
    const text = readFileSync(file, "utf8");
    const lineCount = text.split("\n").length;
    assert.ok(
      lineCount <= MAX_MODULE_LINES,
      `${rel} is ${lineCount} lines, exceeding the ${MAX_MODULE_LINES}-LOC ceiling`,
    );
    assert.doesNotMatch(
      text,
      /\b(?:melodic-software|claude-code-plugins)\b/u,
      `${rel} must not hardcode consumer org/repository names`,
    );
    assert.doesNotMatch(
      text,
      /\b\d{8,12}\b/u,
      `${rel} must not embed bare magic GitHub numeric IDs`,
    );
  }
});
