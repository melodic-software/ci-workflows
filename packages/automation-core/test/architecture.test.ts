import assert from "node:assert/strict";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { compareCodeUnits } from "#shared/kernel/index.ts";

const SRC_ROOT = path.resolve(import.meta.dirname, "..", "src");
const MAX_MODULE_LINES = 400;
const MAX_README_BYTES = 5120;
const BUILTIN_SET = new Set(builtinModules.map((name) => name.replace(/^node:/u, "")));
const PROD_SCAN_DIRS = Object.freeze(["packages", ".github", "evals", "scripts", "templates"]);
const IGNORED_WALK_DIRS = new Set(["node_modules", ".git", "fixtures"]);

const TEST_ONLY_MODULE_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  [
    "shared/agent-execution/middleware/otlp-receiver.ts",
    "Pending telemetry OTLP receiver production wiring.",
  ],
  [
    "shared/code-hosting/pr-snapshot-parser.ts",
    "Optional consumer contract slice (pr-snapshot) bundled by scripts/bundle-compiler.mjs for downstream consumers.",
  ],
]);

const EXPECTED_CAPABILITIES = [
  "ad-hoc",
  "architecture-scanning",
  "code-simplification",
  "code-tidying",
  "diff-partitioning",
  "exploration",
  "feedback-ingress",
  "main-health",
  "merge-risk-classifier",
  "merge-risk-policy",
  "mutation-testing",
  "policy-cascade",
  "preview-deploy",
  "pull-request-merging",
  "pull-request-review",
  "pull-request-unblocking",
  "red-main-recovery",
  "repository-checks",
  "research",
  "telemetry-analysis",
  "work-admission",
  "work-implementation",
  "work-triage",
];

const ZERO_IO_SHARED_DIRS = new Set(["kernel", "presentation", "configuration"]);

const IO_ALLOWED_CAPABILITIES = new Set(["telemetry-analysis"]);

const MUTABLE_INTERFACE_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  [
    "shared/agent-execution/middleware/types.ts#ExecutionContext",
    "Mutable per-invocation middleware pipeline state bag.",
  ],
  [
    "shared/agent-execution/stream-state.ts#MutableParseState",
    "Mutable streaming NDJSON parser accumulator.",
  ],
]);

const CONJUNCTION_FILENAME_PATTERN = /(?:^|[-_.])(?:and|or)(?:[-_.]|$)/iu;
const RETIRED_MONIKER = ["fac", "tory"].join("");
const RETIRED_FILENAME_PATTERN = new RegExp(`\\b${RETIRED_MONIKER}\\b`, "iu");
const RETIRED_SYMBOL_PATTERN = new RegExp(
  [
    `@${RETIRED_MONIKER}\\/core\\b`,
    `#${RETIRED_MONIKER}-core\\b`,
    `\\bDEFAULT_${RETIRED_MONIKER.toUpperCase()}_CONFIG\\b`,
    `\\bevaluate${RETIRED_MONIKER[0]?.toUpperCase() ?? ""}${RETIRED_MONIKER.slice(1)}Ratchets\\b`,
    `\\bbuild${RETIRED_MONIKER[0]?.toUpperCase() ?? ""}${RETIRED_MONIKER.slice(1)}SpanAttributes\\b`,
  ].join("|"),
  "u",
);

function walkFiles(
  dir: string,
  {
    includeTests = false,
  }: {
    readonly includeTests?: boolean;
  } = {},
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { includeTests }));
    } else if (/\.(?:mjs|mts|ts)$/u.test(entry.name)) {
      if (!includeTests && /\.test\.(?:mjs|mts|ts)$/u.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out.sort(compareCodeUnits);
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function toPosixRelative(root: string, file: string): string {
  return path.relative(root, file).replaceAll("\\", "/");
}

function extractImports(source: string): string[] {
  const staticMatches = [
    ...source.matchAll(/\b(?:import|export)\s*(?:[^"'`;]*?\bfrom\s*)?["']([^"']+)["']/gu),
  ].map((m) => m[1] ?? "");
  const dynamicMatches = [
    ...source.matchAll(/\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]/gu),
  ].map((m) => m[1] ?? "");
  return [...staticMatches, ...dynamicMatches].filter(Boolean);
}

function isNodeBuiltin(spec: string): boolean {
  const head = spec.split("/")[0] ?? "";
  return spec.startsWith("node:") || BUILTIN_SET.has(head);
}

function resolveSelfReference(packageRoot: string, spec: string): string | null {
  const manifestFile = path.join(packageRoot, "package.json");
  if (!existsSync(manifestFile)) return null;
  const manifest: {
    readonly name: string;
    readonly exports: Readonly<Record<string, string>>;
  } = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (spec !== manifest.name && !spec.startsWith(`${manifest.name}/`)) {
    return null;
  }
  const target = manifest.exports[`.${spec.slice(manifest.name.length)}`];
  return target === undefined ? null : path.resolve(packageRoot, target);
}

function resolveModuleImport(fromFile: string, spec: string, sharedRoot: string): string | null {
  let candidate: string;
  if (spec.startsWith("#shared/")) {
    candidate = path.resolve(sharedRoot, spec.slice("#shared/".length));
  } else if (spec.startsWith(".")) {
    candidate = path.resolve(path.dirname(fromFile), spec);
  } else {
    return resolveSelfReference(path.resolve(sharedRoot, "..", ".."), spec);
  }
  if (existsSync(candidate)) return candidate;
  if (candidate.endsWith(".js")) {
    const tsFile = `${candidate.slice(0, -3)}.ts`;
    if (existsSync(tsFile)) return tsFile;
  }
  return candidate;
}

interface ArchitectureAuditReport {
  readonly kernelViolations: readonly string[];
  readonly boundaryViolations: readonly string[];
  readonly circularChains: readonly string[];
  readonly hygieneViolations: readonly string[];
  readonly capabilityViolations: readonly string[];
  readonly mutableInterfaceViolations: readonly string[];
}

function auditKernelPurity(kernelRoot: string, srcRoot: string): string[] {
  const violations: string[] = [];
  for (const file of walkFiles(kernelRoot)) {
    const text = readFileSync(file, "utf8");
    const builtins = extractImports(text).filter(isNodeBuiltin);
    if (builtins.length > 0) {
      violations.push(
        `${path.relative(srcRoot, file)} imported Node builtins: ${builtins.join(", ")}`,
      );
    }
    if (/\bfetch\s*\(/u.test(text)) {
      violations.push(`${path.relative(srcRoot, file)} called fetch()`);
    }
  }
  return violations;
}

function auditModuleBoundaries(srcRoot: string, sharedRoot: string, capsRoot: string): string[] {
  const violations: string[] = [];
  for (const file of walkFiles(sharedRoot)) {
    const rel = toPosixRelative(srcRoot, file);
    const sharedDir = rel.split("/")[1] ?? "";
    for (const spec of extractImports(readFileSync(file, "utf8"))) {
      if (ZERO_IO_SHARED_DIRS.has(sharedDir) && isNodeBuiltin(spec)) {
        violations.push(`${rel} must stay zero-I/O (imported ${spec})`);
      }
      const resolved = resolveModuleImport(file, spec, sharedRoot);
      if (resolved?.startsWith(`${capsRoot}${path.sep}`)) {
        violations.push(`${rel} imported capability module ${spec}`);
      }
    }
  }

  for (const capName of listDirs(capsRoot)) {
    for (const file of walkFiles(path.join(capsRoot, capName), {
      includeTests: true,
    })) {
      const isTestFile = /\.test\.(?:mjs|ts)$/u.test(file);
      const relFile = toPosixRelative(srcRoot, file);
      for (const spec of extractImports(readFileSync(file, "utf8"))) {
        if (isNodeBuiltin(spec)) {
          if (!isTestFile && !IO_ALLOWED_CAPABILITIES.has(capName)) {
            violations.push(`${relFile} must stay zero-I/O (imported ${spec})`);
          }
          continue;
        }
        if (spec.startsWith("#shared/")) continue;
        const resolved = resolveModuleImport(file, spec, sharedRoot);
        if (resolved === null) continue;
        const relTarget = toPosixRelative(srcRoot, resolved);
        if (relTarget === "index.ts" || relTarget === "index.mjs") {
          violations.push(`${relFile} imported root barrel ${spec}`);
          continue;
        }
        if (relTarget.startsWith("capabilities/")) {
          const targetCap = relTarget.split("/")[1] ?? "";
          if (targetCap !== capName) {
            violations.push(
              `${relFile} imported sibling capability ${targetCap} (${spec}); move shared logic to #shared/* or a cross-capability test to test/`,
            );
          }
        } else if (!relTarget.startsWith("shared/")) {
          violations.push(`${relFile} imported disallowed path ${relTarget}`);
        }
      }
    }
  }
  return violations;
}

function auditCircularImports(srcRoot: string, sharedRoot: string): string[] {
  const files = walkFiles(srcRoot);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const deps: string[] = [];
    for (const spec of extractImports(readFileSync(file, "utf8"))) {
      const resolved = resolveModuleImport(file, spec, sharedRoot);
      if (resolved && existsSync(resolved)) deps.push(resolved);
    }
    graph.set(file, deps);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[] = [];

  function visit(node: string): void {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const start = stack.indexOf(next);
        cycles.push(
          [...stack.slice(start), next].map((p) => path.relative(srcRoot, p)).join(" -> "),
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
  return cycles;
}

function auditCodeHygiene(srcRoot: string, actionScriptsRoot: string): string[] {
  const violations: string[] = [];
  for (const file of walkFiles(srcRoot)) {
    const rel = toPosixRelative(srcRoot, file);
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n").length;
    if (lines >= MAX_MODULE_LINES) {
      violations.push(`${rel} is ${lines} lines (must be strictly < ${MAX_MODULE_LINES})`);
    }
    if (CONJUNCTION_FILENAME_PATTERN.test(path.basename(file))) {
      violations.push(`${rel} filename contains forbidden -and-/-or- conjunction`);
    }
    if (RETIRED_FILENAME_PATTERN.test(path.basename(file))) {
      violations.push(`${rel} filename contains forbidden '${RETIRED_MONIKER}' term`);
    }
    if (RETIRED_SYMBOL_PATTERN.test(text)) {
      violations.push(`${rel} references retired ${RETIRED_MONIKER}-core alias or symbol`);
    }
  }
  for (const file of walkFiles(actionScriptsRoot)) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n").length;
    if (lines >= MAX_MODULE_LINES) {
      violations.push(
        `${path.basename(file)} is ${lines} lines (must be strictly < ${MAX_MODULE_LINES})`,
      );
    }
  }
  return violations;
}

function auditCapabilities(capsRoot: string): string[] {
  const violations: string[] = [];
  if (!existsSync(capsRoot)) {
    return ["src/capabilities directory missing"];
  }
  const actual = listDirs(capsRoot);
  if (JSON.stringify(actual) !== JSON.stringify(EXPECTED_CAPABILITIES)) {
    violations.push(
      `capabilities mismatch: expected [${EXPECTED_CAPABILITIES.join(", ")}], got [${actual.join(", ")}]`,
    );
  }
  for (const capName of actual) {
    const capDir = path.join(capsRoot, capName);
    if (!existsSync(path.join(capDir, "index.ts"))) {
      violations.push(`capabilities/${capName} missing index.ts barrel`);
    }
    const readmePath = path.join(capDir, "README.md");
    if (existsSync(readmePath) && statSync(readmePath).size >= MAX_README_BYTES) {
      violations.push(`capabilities/${capName}/README.md exceeds 5KB budget`);
    }
    const hasTests = readdirSync(capDir).some((f) => /\.test\.ts$/u.test(f));
    if (!hasTests) {
      violations.push(`capabilities/${capName} missing co-located *.test.ts`);
    }
  }
  return violations;
}

function auditReadonlyInterfaces(
  srcRoot: string,
  allowlist: ReadonlyMap<string, string> = MUTABLE_INTERFACE_ALLOWLIST,
): string[] {
  const violations: string[] = [];
  const usedAllowlistKeys = new Set<string>();
  for (const file of walkFiles(srcRoot)) {
    if (!file.endsWith(".ts") && !file.endsWith(".mts")) continue;
    const rel = toPosixRelative(srcRoot, file);
    const lines = readFileSync(file, "utf8").split("\n");
    let currentInterface = "";
    let parenDepth = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const headerMatch = /^export interface\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line);
      if (headerMatch) {
        currentInterface = headerMatch[1] ?? "";
        parenDepth = 0;
        continue;
      }
      if (currentInterface === "") continue;
      if (/^\}/u.test(line)) {
        currentInterface = "";
        parenDepth = 0;
        continue;
      }
      const key = `${rel}#${currentInterface}`;
      if (
        parenDepth === 0 &&
        /^\s+[A-Za-z_][A-Za-z0-9_]*\??:/u.test(line) &&
        !/^\s+readonly\s/u.test(line)
      ) {
        if (allowlist.has(key)) {
          usedAllowlistKeys.add(key);
        } else {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
      for (const ch of line) {
        if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      }
    }
  }
  for (const key of allowlist.keys()) {
    if (!usedAllowlistKeys.has(key)) {
      violations.push(`stale MUTABLE_INTERFACE_ALLOWLIST entry: ${key}`);
    }
  }
  return violations;
}

function auditArchitecture({
  srcRoot,
  actionScriptsRoot,
  mutableInterfaceAllowlist = MUTABLE_INTERFACE_ALLOWLIST,
}: {
  readonly srcRoot: string;
  readonly actionScriptsRoot: string;
  readonly mutableInterfaceAllowlist?: ReadonlyMap<string, string>;
}): ArchitectureAuditReport {
  const sharedRoot = path.join(srcRoot, "shared");
  const capsRoot = path.join(srcRoot, "capabilities");
  const kernelRoot = path.join(sharedRoot, "kernel");
  return {
    kernelViolations: auditKernelPurity(kernelRoot, srcRoot),
    boundaryViolations: auditModuleBoundaries(srcRoot, sharedRoot, capsRoot),
    circularChains: auditCircularImports(srcRoot, sharedRoot),
    hygieneViolations: auditCodeHygiene(srcRoot, actionScriptsRoot),
    capabilityViolations: auditCapabilities(capsRoot),
    mutableInterfaceViolations: auditReadonlyInterfaces(srcRoot, mutableInterfaceAllowlist),
  };
}

test("Rule 1-8: automation-core preserves vertical slice boundaries, zero-I/O purity, <400 LOC, readonly interfaces, and clean naming", () => {
  const repoRoot = path.resolve(SRC_ROOT, "..", "..", "..");
  const report = auditArchitecture({
    srcRoot: SRC_ROOT,
    actionScriptsRoot: path.join(repoRoot, ".github", "actions", "run-automation-core"),
  });
  assert.deepEqual(report, {
    kernelViolations: [],
    boundaryViolations: [],
    circularChains: [],
    hygieneViolations: [],
    capabilityViolations: [],
    mutableInterfaceViolations: [],
  });
});

test("capabilities cannot import each other by path, by package name or from a co-located test", (t) => {
  const packageRoot = mkdtempSync(path.join(tmpdir(), "architecture-"));
  t.after(() => rmSync(packageRoot, { recursive: true, force: true }));
  const write = (relative: string, text: string) => {
    const file = path.join(packageRoot, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  write(
    "package.json",
    JSON.stringify({
      name: "@example/core",
      exports: {
        ".": "./src/index.ts",
        "./checks": "./src/capabilities/beta/index.ts",
        "./types": "./src/shared/kernel/index.ts",
      },
    }),
  );
  write("src/index.ts", "export {};\n");
  write("src/shared/kernel/index.ts", "export {};\n");
  write("src/shared/runtime/index.ts", 'export * from "@example/core/checks";\n');
  write("src/capabilities/beta/index.ts", "export {};\n");
  write(
    "src/capabilities/alpha/index.ts",
    [
      'import "../beta/index.ts";',
      'import "@example/core/checks";',
      'import "@example/core";',
      'import "@example/core/types";',
      'import "@example/core-extras/checks";',
      "",
    ].join("\n"),
  );
  write(
    "src/capabilities/alpha/alpha.test.ts",
    'import "../beta/index.ts";\nimport "./index.ts";\n',
  );

  const { boundaryViolations } = auditArchitecture({
    srcRoot: path.join(packageRoot, "src"),
    actionScriptsRoot: path.join(packageRoot, "scripts"),
    mutableInterfaceAllowlist: new Map(),
  });
  const sibling = (file: string, spec: string) =>
    `capabilities/alpha/${file} imported sibling capability beta (${spec}); move shared logic to #shared/* or a cross-capability test to test/`;
  assert.deepEqual(boundaryViolations, [
    "shared/runtime/index.ts imported capability module @example/core/checks",
    sibling("alpha.test.ts", "../beta/index.ts"),
    sibling("index.ts", "../beta/index.ts"),
    sibling("index.ts", "@example/core/checks"),
    "capabilities/alpha/index.ts imported root barrel @example/core",
  ]);
});

test("readonly interface audit catches non-allowlisted mutable fields in shared/agent-execution/ and ignores multi-line method params", (t) => {
  const packageRoot = mkdtempSync(path.join(tmpdir(), "arch-readonly-"));
  t.after(() => rmSync(packageRoot, { recursive: true, force: true }));
  const write = (relative: string, text: string) => {
    const file = path.join(packageRoot, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  write(
    "src/shared/agent-execution/sample.ts",
    [
      "export interface AllowedBag {",
      "  count: number;",
      "}",
      "export interface DisallowedMutable {",
      "  leakedMutable: string;",
      "}",
      "export interface ReadonlyDriver {",
      "  readonly id: string;",
      "  transform(",
      "    rawInput: unknown,",
      "    schema: Readonly<Record<string, unknown>>,",
      "  ): unknown;",
      "}",
      "",
    ].join("\n"),
  );
  const violations = auditReadonlyInterfaces(
    path.join(packageRoot, "src"),
    new Map([
      ["shared/agent-execution/sample.ts#AllowedBag", "Intentional mutable bag"],
      ["shared/agent-execution/missing.ts#StaleBag", "Should be flagged stale"],
    ]),
  );
  assert.deepEqual(violations, [
    "shared/agent-execution/sample.ts:5: leakedMutable: string;",
    "stale MUTABLE_INTERFACE_ALLOWLIST entry: shared/agent-execution/missing.ts#StaleBag",
  ]);
});

interface ReexportSpec {
  readonly target: string;
  readonly names: "*" | ReadonlyMap<string, string>;
}

interface ModuleExportGraphNode {
  readonly directExports: ReadonlySet<string>;
  readonly reexports: readonly ReexportSpec[];
  readonly isBarrel: boolean;
}

interface ResolverContext {
  readonly repoRoot: string;
  readonly srcRoot: string;
  readonly rootImports: Readonly<Record<string, string>>;
  readonly coreName: string;
  readonly coreExports: Readonly<Record<string, string>>;
  readonly coreRoot: string;
}

function walkRepoCodeFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_WALK_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepoCodeFiles(full, out);
    } else if (/\.(?:cjs|js|mjs|mts|ts)$/u.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function isTestOrFixtureFile(repoRoot: string, file: string): boolean {
  const rel = toPosixRelative(repoRoot, file);
  return (
    /\.(?:fixture|test)\.(?:[cm]?[jt]s|[jt]sx|md)$/u.test(rel) ||
    rel.split("/").includes("test") ||
    rel.split("/").includes("fixtures")
  );
}

const HARNESS_ROOT = "shared/agent-execution/harnesses";
const COMMON_DRIVER = `${HARNESS_ROOT}/driver-common.ts`;
const CLAUDE_DRIVER = `${HARNESS_ROOT}/claude-code/`;
const CAPABILITY_SOURCES = "capabilities/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx,md}";
const CLAUDE_DETAIL = /claude/iu;
const AGENT_PATH_OPTION = /(?<=^\s*\/.*[|:])claude(?=\||\(\?:)/iu;

// Repository paths and a documentation host are input data, independent of the active harness.
// https://github.com/melodic-software/ci-workflows/blob/main/docs/review/policy.md#architecture
const HARNESS_DATA_ALLOWLIST = new Map([
  ["capabilities/diff-partitioning/diff-classify.ts", AGENT_PATH_OPTION],
  ["capabilities/pull-request-review/security-review-skip.ts", AGENT_PATH_OPTION],
  ["capabilities/merge-risk-policy/blast-radius.ts", /"\.claude\/\*\*"/u],
  ["capabilities/ad-hoc/ad-hoc-prefetch.ts", /"code\.claude\.com"/u],
  ["capabilities/ad-hoc/ad-hoc.md", /`CLAUDE\.md`/u],
]);

function harnessSeamViolations(rel: string, source: string): string[] {
  const file = path.join(SRC_ROOT, rel);
  const violations: string[] = [];
  for (const spec of extractImports(source)) {
    const target = resolveModuleImport(file, spec, path.join(SRC_ROOT, "shared"));
    if (target && toPosixRelative(SRC_ROOT, target).startsWith(CLAUDE_DRIVER)) {
      violations.push(`${rel} imports ${spec}. Move shared logic out of the driver.`);
    }
  }
  if (rel === COMMON_DRIVER || isTestOrFixtureFile(SRC_ROOT, file)) return violations;
  const allowed = HARNESS_DATA_ALLOWLIST.get(rel);
  for (const [i, line] of source.split("\n").entries()) {
    if (CLAUDE_DETAIL.test(allowed ? line.replace(allowed, "") : line)) {
      violations.push(`${rel}:${i + 1}: use harness-neutral language in ${line.trim()}`);
    }
  }
  return violations;
}

test("Rule 10: capabilities and common driver code respect the harness seam", () => {
  const files = globSync(CAPABILITY_SOURCES, { cwd: SRC_ROOT }).sort(compareCodeUnits);
  assert.ok(files.length > 0);
  const violations = [...files, COMMON_DRIVER].flatMap((file) =>
    harnessSeamViolations(
      file.replaceAll("\\", "/"),
      readFileSync(path.join(SRC_ROOT, file), "utf8"),
    ),
  );
  assert.deepEqual(violations, []);
});

test("harness fixtures may name a harness but cannot import its driver", () => {
  const fixture = "capabilities/example/review.fixture.ts";
  const harness = 'export const harness = "claude-code";';
  assert.deepEqual(harnessSeamViolations(fixture, harness), []);
  const dependency = 'import "#shared/agent-execution/harnesses/claude-code/driver.ts";';
  const source = [harness, dependency, 'import { value } from "./value.ts";'].join("\n");
  assert.equal(harnessSeamViolations(fixture, source).length, 1);
  assert.equal(harnessSeamViolations(COMMON_DRIVER, 'import("./claude-code/driver.ts")').length, 1);
});

test("classified paths do not exempt adjacent policy from the harness seam", () => {
  const classifier = "capabilities/merge-risk-policy/blast-radius.ts";
  const glob = '".claude/**"';
  assert.deepEqual(harnessSeamViolations(classifier, glob), []);
  assert.equal(harnessSeamViolations(classifier, `const claudePaths = [${glob}];`).length, 1);
});

function readJsonIfExists<T>(filePath: string): T | null {
  return existsSync(filePath) ? (JSON.parse(readFileSync(filePath, "utf8")) as T) : null;
}

function buildResolverContext(repoRoot: string, srcRoot: string): ResolverContext {
  const coreRoot = path.resolve(srcRoot, "..");
  const rootPkg = readJsonIfExists<{ readonly imports?: Readonly<Record<string, string>> }>(
    path.join(repoRoot, "package.json"),
  );
  const corePkg = readJsonIfExists<{
    readonly name?: string;
    readonly exports?: Readonly<Record<string, string>>;
  }>(path.join(coreRoot, "package.json"));
  return {
    repoRoot,
    srcRoot,
    rootImports: rootPkg?.imports ?? {},
    coreName: corePkg?.name ?? "",
    coreExports: corePkg?.exports ?? {},
    coreRoot,
  };
}

function resolveWildcardRootImport(spec: string, ctx: ResolverContext): string | null {
  for (const [pattern, targetTemplate] of Object.entries(ctx.rootImports)) {
    const starIdx = pattern.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (spec.startsWith(prefix) && spec.endsWith(suffix)) {
      const wildcard = spec.slice(prefix.length, spec.length - suffix.length);
      return path.resolve(ctx.repoRoot, targetTemplate.replace("*", wildcard));
    }
  }
  return null;
}

function resolveRelativeTarget(fromFile: string, spec: string): string {
  const candidate = path.resolve(path.dirname(fromFile), spec);
  if (existsSync(candidate)) return candidate;
  if (candidate.endsWith(".js")) {
    const tsFile = `${candidate.slice(0, -3)}.ts`;
    if (existsSync(tsFile)) return tsFile;
  }
  return candidate;
}

function resolveCoreExport(spec: string, ctx: ResolverContext): string | null {
  if (ctx.coreName === "") return null;
  if (spec !== ctx.coreName && !spec.startsWith(`${ctx.coreName}/`)) return null;
  const target = ctx.coreExports[`.${spec.slice(ctx.coreName.length)}`];
  return target === undefined ? null : path.resolve(ctx.coreRoot, target);
}

function resolveRepoSpecifier(fromFile: string, spec: string, ctx: ResolverContext): string | null {
  if (spec.startsWith("#shared/")) {
    return path.resolve(ctx.srcRoot, "shared", spec.slice("#shared/".length));
  }
  const directRootImport = ctx.rootImports[spec];
  if (directRootImport !== undefined) {
    return path.resolve(ctx.repoRoot, directRootImport);
  }
  if (spec.startsWith(".")) {
    return resolveRelativeTarget(fromFile, spec);
  }
  return resolveWildcardRootImport(spec, ctx) ?? resolveCoreExport(spec, ctx);
}

function parseNamedList(clause: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const rawPart of clause.split(",")) {
    const cleaned = rawPart.replace(/\btype\b/gu, "").trim();
    if (cleaned === "") continue;
    const parts = cleaned.split(/\s+as\s+/u);
    const original = (parts[0] ?? "").trim();
    const exported = (parts[1] ?? original).trim();
    if (original !== "" && exported !== "") {
      names.set(exported, original);
    }
  }
  return names;
}

function extractDirectExports(text: string): Set<string> {
  const directExports = new Set<string>();
  const declPattern =
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function|class|type|interface|enum)\s+([A-Za-z0-9_]+)/gmu;
  for (const match of text.matchAll(declPattern)) {
    if (match[1] !== undefined) directExports.add(match[1]);
  }
  for (const match of text.matchAll(/^export\s+(?:type\s+)?\{([^}]+)\}\s*;/gmu)) {
    for (const exportedName of parseNamedList(match[1] ?? "").keys()) {
      directExports.add(exportedName);
    }
  }
  return directExports;
}

function extractReexports(file: string, text: string, ctx: ResolverContext): ReexportSpec[] {
  const reexports: ReexportSpec[] = [];
  for (const match of text.matchAll(/^export\s+(?:type\s+)?\*\s+from\s+["']([^"']+)["']/gmu)) {
    const target = resolveRepoSpecifier(file, match[1] ?? "", ctx);
    if (target !== null) reexports.push({ target, names: "*" });
  }
  for (const match of text.matchAll(
    /^export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/gmu,
  )) {
    const target = resolveRepoSpecifier(file, match[2] ?? "", ctx);
    if (target !== null) reexports.push({ target, names: parseNamedList(match[1] ?? "") });
  }
  return reexports;
}

function parseModuleExportGraphNode(file: string, ctx: ResolverContext): ModuleExportGraphNode {
  const text = readFileSync(file, "utf8");
  const directExports = extractDirectExports(text);
  const reexports = extractReexports(file, text, ctx);
  const base = path.basename(file);
  const isBarrel =
    base === "index.ts" ||
    base === "index.mts" ||
    (directExports.size === 0 && reexports.length > 0);
  return { directExports, reexports, isBarrel };
}

function mergeReexportOwners(
  owners: Map<string, string>,
  names: ReexportSpec["names"],
  targetOwners: ReadonlyMap<string, string>,
): void {
  if (names === "*") {
    for (const [sym, owner] of targetOwners.entries()) {
      if (!owners.has(sym)) owners.set(sym, owner);
    }
    return;
  }
  for (const [exportedName, originalName] of names.entries()) {
    const owner = targetOwners.get(originalName);
    if (owner !== undefined) owners.set(exportedName, owner);
  }
}

function collectBarrelExportOwners(
  barrelFile: string,
  graph: ReadonlyMap<string, ModuleExportGraphNode>,
  cache: Map<string, ReadonlyMap<string, string>>,
  visiting: Set<string> = new Set(),
): ReadonlyMap<string, string> {
  const cached = cache.get(barrelFile);
  if (cached !== undefined) return cached;
  if (visiting.has(barrelFile)) return new Map();

  visiting.add(barrelFile);
  const owners = new Map<string, string>();
  const node = graph.get(barrelFile);
  if (node !== undefined) {
    for (const sym of node.directExports) owners.set(sym, barrelFile);
    for (const reexport of node.reexports) {
      const targetOwners = collectBarrelExportOwners(reexport.target, graph, cache, visiting);
      mergeReexportOwners(owners, reexport.names, targetOwners);
    }
  }
  visiting.delete(barrelFile);
  cache.set(barrelFile, owners);
  return owners;
}

interface UsageTracker {
  readonly ctx: ResolverContext;
  readonly graph: ReadonlyMap<string, ModuleExportGraphNode>;
  readonly barrelOwnersCache: Map<string, ReadonlyMap<string, string>>;
  readonly referencedModules: Set<string>;
}

function markBarrelNamedImports(target: string, namedClause: string, tracker: UsageTracker): void {
  const owners = collectBarrelExportOwners(target, tracker.graph, tracker.barrelOwnersCache);
  for (const originalName of parseNamedList(namedClause).values()) {
    const owner = owners.get(originalName);
    if (owner !== undefined) tracker.referencedModules.add(owner);
  }
}

function markBarrelWholeFileImports(target: string, text: string, tracker: UsageTracker): void {
  const owners = collectBarrelExportOwners(target, tracker.graph, tracker.barrelOwnersCache);
  for (const [sym, owner] of owners.entries()) {
    if (new RegExp(`\\b${sym}\\b`, "u").test(text)) {
      tracker.referencedModules.add(owner);
    }
  }
}

function markResolvedTarget(
  target: string | null,
  text: string,
  tracker: UsageTracker,
  namedClause?: string,
): void {
  if (target === null) return;
  const targetNode = tracker.graph.get(target);
  if (targetNode === undefined) return;
  if (!targetNode.isBarrel) {
    tracker.referencedModules.add(target);
    return;
  }
  if (namedClause !== undefined) {
    markBarrelNamedImports(target, namedClause, tracker);
    return;
  }
  markBarrelWholeFileImports(target, text, tracker);
}

const WHOLE_IMPORT_PATTERNS = Object.freeze([
  /\bimport\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z0-9_]+|[A-Za-z0-9_]+)\s+from\s+["']([^"']+)["']/gu,
  /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu,
  /\bexport\s+(?:type\s+)?(?:\*|\{[^}]+\})\s+from\s+["']([^"']+)["']/gu,
]);

function scanProductionFileImports(prodFile: string, tracker: UsageTracker): void {
  const text = readFileSync(prodFile, "utf8");
  for (const match of text.matchAll(
    /\bimport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/gu,
  )) {
    const target = resolveRepoSpecifier(prodFile, match[2] ?? "", tracker.ctx);
    markResolvedTarget(target, text, tracker, match[1] ?? "");
  }
  for (const pattern of WHOLE_IMPORT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const target = resolveRepoSpecifier(prodFile, match[1] ?? "", tracker.ctx);
      markResolvedTarget(target, text, tracker);
    }
  }
}

function classifyDeadModuleFindings(
  graph: ReadonlyMap<string, ModuleExportGraphNode>,
  referencedModules: ReadonlySet<string>,
  srcRoot: string,
  allowlist: ReadonlyMap<string, string>,
): {
  readonly unreferencedModules: readonly string[];
  readonly staleAllowlistEntries: readonly string[];
} {
  const nonBarrelRelSet = new Set<string>();
  const unreferencedModules: string[] = [];
  for (const [file, node] of graph.entries()) {
    if (node.isBarrel) continue;
    const rel = toPosixRelative(srcRoot, file);
    nonBarrelRelSet.add(rel);
    if (!referencedModules.has(file) && !allowlist.has(rel)) {
      unreferencedModules.push(rel);
    }
  }
  const staleAllowlistEntries = [...allowlist.keys()].filter(
    (rel) => !nonBarrelRelSet.has(rel) || referencedModules.has(path.join(srcRoot, rel)),
  );
  return {
    unreferencedModules: unreferencedModules.sort(compareCodeUnits),
    staleAllowlistEntries: staleAllowlistEntries.sort(compareCodeUnits),
  };
}

function auditDeadSourceModules({
  repoRoot,
  srcRoot,
  allowlist,
}: {
  readonly repoRoot: string;
  readonly srcRoot: string;
  readonly allowlist: ReadonlyMap<string, string>;
}): {
  readonly unreferencedModules: readonly string[];
  readonly staleAllowlistEntries: readonly string[];
} {
  const ctx = buildResolverContext(repoRoot, srcRoot);
  const srcFiles = walkFiles(srcRoot).filter((file) => !isTestOrFixtureFile(repoRoot, file));
  const graph = new Map<string, ModuleExportGraphNode>();
  for (const file of srcFiles) {
    graph.set(file, parseModuleExportGraphNode(file, ctx));
  }

  const tracker: UsageTracker = {
    ctx,
    graph,
    barrelOwnersCache: new Map(),
    referencedModules: new Set(),
  };
  const prodFiles = PROD_SCAN_DIRS.flatMap((dir) => walkRepoCodeFiles(path.join(repoRoot, dir)))
    .filter((file) => !isTestOrFixtureFile(repoRoot, file))
    .filter((file) => !(graph.get(file)?.isBarrel ?? false));
  for (const prodFile of prodFiles) {
    scanProductionFileImports(prodFile, tracker);
  }
  return classifyDeadModuleFindings(graph, tracker.referencedModules, srcRoot, allowlist);
}

test("Rule 9: every non-barrel automation-core/src module has at least one production caller across the repo", () => {
  const repoRoot = path.resolve(SRC_ROOT, "..", "..", "..");
  const report = auditDeadSourceModules({
    repoRoot,
    srcRoot: SRC_ROOT,
    allowlist: TEST_ONLY_MODULE_ALLOWLIST,
  });
  assert.deepEqual(report, {
    unreferencedModules: [],
    staleAllowlistEntries: [],
  });
});

test("dead-module audit catches barrel-re-exported test-only modules and accepts production callers", (t) => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "dead-module-audit-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const write = (relative: string, text: string) => {
    const file = path.join(repoRoot, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  write(
    "package.json",
    JSON.stringify({
      imports: {
        "#automation-core": "./packages/automation-core/src/index.ts",
      },
    }),
  );
  write("packages/automation-core/package.json", JSON.stringify({ name: "@example/core" }));
  write(
    "packages/automation-core/src/index.ts",
    'export { liveFn } from "./live.ts";\nexport { deadFn } from "./dead.ts";\n',
  );
  write("packages/automation-core/src/live.ts", "export function liveFn(): number { return 1; }\n");
  write("packages/automation-core/src/dead.ts", "export function deadFn(): number { return 2; }\n");
  write(
    "packages/automation-core/src/dead.test.ts",
    'import { deadFn } from "./index.ts";\nvoid deadFn;\n',
  );
  write(".github/scripts/prod.mjs", 'import { liveFn } from "#automation-core";\nvoid liveFn;\n');

  const report = auditDeadSourceModules({
    repoRoot,
    srcRoot: path.join(repoRoot, "packages/automation-core/src"),
    allowlist: new Map([["stale.ts", "old entry"]]),
  });
  assert.deepEqual(report, {
    unreferencedModules: ["dead.ts"],
    staleAllowlistEntries: ["stale.ts"],
  });
});
