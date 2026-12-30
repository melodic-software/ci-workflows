import assert from "node:assert/strict";
import {
  existsSync,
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

const CONCRETE_HARNESS_DRIVER_PATTERN = /^shared\/agent-execution\/harnesses\/[^/]+\//u;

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
  { includeTests = false }: { readonly includeTests?: boolean } = {},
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
    ...source.matchAll(
      /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu,
    ),
  ].map((m) => m[1] ?? "");
  const dynamicMatches = [
    ...source.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu),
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
  const manifest: { readonly name: string; readonly exports: Readonly<Record<string, string>> } =
    JSON.parse(readFileSync(manifestFile, "utf8"));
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

interface ImportSite {
  readonly rel: string;
  readonly spec: string;
}

function auditSharedImport(
  { rel, spec }: ImportSite,
  resolved: string | null,
  srcRoot: string,
  capsRoot: string,
): string[] {
  const violations: string[] = [];
  const sharedDir = rel.split("/")[1] ?? "";
  if (ZERO_IO_SHARED_DIRS.has(sharedDir) && isNodeBuiltin(spec)) {
    violations.push(
      `${rel} must stay zero-I/O (imported ${spec}); move I/O to a thin .github/actions/ or .github/scripts/ adapter`,
    );
  }
  if (resolved?.startsWith(`${capsRoot}${path.sep}`)) {
    violations.push(`${rel} imported capability module ${spec}`);
  }
  if (resolved !== null) {
    const relTarget = toPosixRelative(srcRoot, resolved);
    if (ZERO_IO_SHARED_DIRS.has(sharedDir) && relTarget.startsWith("shared/agent-execution/")) {
      violations.push(
        `${rel} imported agent-execution module ${spec}; keep core policy, prompt, and reducer logic free of harness details`,
      );
    } else if (
      rel.startsWith("shared/agent-execution/") &&
      !rel.startsWith("shared/agent-execution/harnesses/") &&
      rel !== "shared/agent-execution/index.ts" &&
      CONCRETE_HARNESS_DRIVER_PATTERN.test(relTarget)
    ) {
      violations.push(
        `${rel} imported concrete harness driver ${spec}; go through harnesses/types.ts or harnesses/registry.ts`,
      );
    }
  }
  return violations;
}

function auditCapabilityBuiltin({ rel, spec }: ImportSite): string[] {
  return /\.test\.(?:mjs|ts)$/u.test(rel)
    ? []
    : [
        `${rel} must stay zero-I/O (imported ${spec}); move I/O to a thin .github/actions/ or .github/scripts/ adapter`,
      ];
}

function auditZeroIoFetch(rel: string, text: string): string[] {
  if (/\.test\.(?:mjs|ts)$/u.test(rel) || !/\bfetch\s*\(/u.test(text)) {
    return [];
  }
  return [
    `${rel} must stay zero-I/O (called fetch()); move network I/O to a thin .github/actions/ or .github/scripts/ adapter`,
  ];
}

function auditCapabilityTarget(
  { rel, spec }: ImportSite,
  relTarget: string,
  capName: string,
): string[] {
  if (relTarget === "index.ts" || relTarget === "index.mjs") {
    return [`${rel} imported root barrel ${spec}`];
  }
  if (!/\.test\.(?:mjs|ts)$/u.test(rel) && relTarget.startsWith("shared/agent-execution/")) {
    return [
      `${rel} imported agent-execution module ${spec}; keep core policy, prompt, and reducer logic free of harness details`,
    ];
  }
  const [area, targetCap = ""] = relTarget.split("/");
  if (area === "shared" || (area === "capabilities" && targetCap === capName)) return [];
  return area === "capabilities"
    ? [
        `${rel} imported sibling capability ${targetCap} (${spec}); move shared logic to #shared/* or a cross-capability test to test/`,
      ]
    : [`${rel} imported disallowed path ${relTarget}`];
}

function auditModuleBoundaries(srcRoot: string, sharedRoot: string, capsRoot: string): string[] {
  const sharedViolations = walkFiles(sharedRoot).flatMap((file) => {
    const rel = toPosixRelative(srcRoot, file);
    const text = readFileSync(file, "utf8");
    const sharedDir = rel.split("/")[1] ?? "";
    const fetchViolations =
      sharedDir !== "kernel" && ZERO_IO_SHARED_DIRS.has(sharedDir)
        ? auditZeroIoFetch(rel, text)
        : [];
    const importViolations = extractImports(text).flatMap((spec) =>
      auditSharedImport(
        { rel, spec },
        resolveModuleImport(file, spec, sharedRoot),
        srcRoot,
        capsRoot,
      ),
    );
    return [...fetchViolations, ...importViolations];
  });
  const auditCapabilityFile = (file: string, capName: string) => {
    const rel = toPosixRelative(srcRoot, file);
    const text = readFileSync(file, "utf8");
    const importViolations = extractImports(text).flatMap((spec) => {
      if (isNodeBuiltin(spec)) return auditCapabilityBuiltin({ rel, spec });
      const resolved = resolveModuleImport(file, spec, sharedRoot);
      if (resolved === null) return [];
      return auditCapabilityTarget({ rel, spec }, toPosixRelative(srcRoot, resolved), capName);
    });
    return [...auditZeroIoFetch(rel, text), ...importViolations];
  };
  const capabilityViolations = listDirs(capsRoot).flatMap((capName) =>
    walkFiles(path.join(capsRoot, capName), { includeTests: true }).flatMap((file) =>
      auditCapabilityFile(file, capName),
    ),
  );
  return [...sharedViolations, ...capabilityViolations];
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

interface MutableMember {
  readonly interfaceName: string;
  readonly lineNumber: number;
  readonly text: string;
}

function countOpenParens(line: string, openBefore: number): number {
  let open = openBefore;
  for (const ch of line) {
    if (ch === "(") open += 1;
    else if (ch === ")") open = Math.max(0, open - 1);
  }
  return open;
}

function listMutableMembers(line: string, openBefore: number): string[] {
  const members: string[] = [];
  let openParens = openBefore;
  for (const part of line.replace(/\/\/.*$/u, "").split(/(?<=[{;])/u)) {
    if (openParens === 0 && /^\s+[A-Za-z_][A-Za-z0-9_]*\??:/u.test(part)) members.push(part.trim());
    openParens = countOpenParens(part, openParens);
  }
  return members;
}

function findMutableMembers(source: string): MutableMember[] {
  const members: MutableMember[] = [];
  let interfaceName = "";
  let openParens = 0;
  for (const [index, line] of source.split("\n").entries()) {
    const opened = /^export interface\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)?.[1];
    if (opened !== undefined || line.startsWith("}")) {
      interfaceName = opened ?? "";
      openParens = 0;
    } else if (interfaceName !== "") {
      for (const text of listMutableMembers(line, openParens)) {
        members.push({ interfaceName, lineNumber: index + 1, text });
      }
      openParens = countOpenParens(line, openParens);
    }
  }
  return members;
}

function auditReadonlyInterfaces(
  srcRoot: string,
  allowlist: ReadonlyMap<string, string> = MUTABLE_INTERFACE_ALLOWLIST,
): string[] {
  const violations: string[] = [];
  const usedAllowlistKeys = new Set<string>();
  const sourceFiles = walkFiles(srcRoot).filter((file) => /\.m?ts$/u.test(file));
  for (const file of sourceFiles) {
    const rel = toPosixRelative(srcRoot, file);
    for (const { interfaceName, lineNumber, text } of findMutableMembers(
      readFileSync(file, "utf8"),
    )) {
      const key = `${rel}#${interfaceName}`;
      if (allowlist.has(key)) usedAllowlistKeys.add(key);
      else violations.push(`${rel}:${lineNumber}: ${text}`);
    }
  }
  const staleKeys = [...allowlist.keys()].filter((key) => !usedAllowlistKeys.has(key));
  return [
    ...violations,
    ...staleKeys.map((key) => `stale MUTABLE_INTERFACE_ALLOWLIST entry: ${key}`),
  ];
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

test("zero-I/O fetch() and harness seam audits catch violations across capabilities, zero-I/O shared slices, and agent-execution", (t) => {
  const packageRoot = mkdtempSync(path.join(tmpdir(), "arch-purity-seam-"));
  t.after(() => rmSync(packageRoot, { recursive: true, force: true }));
  const write = (relative: string, text: string) => {
    const file = path.join(packageRoot, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  write(
    "package.json",
    JSON.stringify({ name: "@example/core", exports: { ".": "./src/index.ts" } }),
  );
  write("src/index.ts", "export {};\n");
  write("src/shared/kernel/index.ts", "export {};\n");
  write("src/shared/agent-execution/harnesses/types.ts", "export interface Driver {}\n");
  write("src/shared/agent-execution/harnesses/registry.ts", "export const REGISTRY = {};\n");
  write("src/shared/agent-execution/harnesses/claude-code/driver.ts", "export const claude = 1;\n");
  write(
    "src/shared/agent-execution/index.ts",
    'export { claude } from "./harnesses/claude-code/driver.ts";\n',
  );
  write(
    "src/shared/agent-execution/pipeline.ts",
    [
      'import { REGISTRY } from "./harnesses/registry.ts";',
      'import { claude } from "./harnesses/claude-code/driver.ts";',
      "export const used = [REGISTRY, claude];",
      "",
    ].join("\n"),
  );
  write(
    "src/shared/presentation/index.ts",
    [
      'import { claude } from "#shared/agent-execution/index.ts";',
      'export const ping = () => fetch("https://example.invalid") ?? claude;',
      "",
    ].join("\n"),
  );
  write(
    "src/capabilities/telemetry-analysis/index.ts",
    'import fs from "node:fs";\nexport const read = fs.readFileSync;\n',
  );
  write(
    "src/capabilities/alpha/index.ts",
    [
      'import { claude } from "#shared/agent-execution/harnesses/claude-code/driver.ts";',
      'import { claude as fromBarrel } from "#shared/agent-execution/index.ts";',
      'export const run = () => fetch("https://example.invalid") ?? claude ?? fromBarrel;',
      "",
    ].join("\n"),
  );

  const { boundaryViolations } = auditArchitecture({
    srcRoot: path.join(packageRoot, "src"),
    actionScriptsRoot: path.join(packageRoot, "scripts"),
    mutableInterfaceAllowlist: new Map(),
  });
  assert.deepEqual(boundaryViolations, [
    "shared/agent-execution/pipeline.ts imported concrete harness driver ./harnesses/claude-code/driver.ts; go through harnesses/types.ts or harnesses/registry.ts",
    "shared/presentation/index.ts must stay zero-I/O (called fetch()); move network I/O to a thin .github/actions/ or .github/scripts/ adapter",
    "shared/presentation/index.ts imported agent-execution module #shared/agent-execution/index.ts; keep core policy, prompt, and reducer logic free of harness details",
    "capabilities/alpha/index.ts must stay zero-I/O (called fetch()); move network I/O to a thin .github/actions/ or .github/scripts/ adapter",
    "capabilities/alpha/index.ts imported agent-execution module #shared/agent-execution/harnesses/claude-code/driver.ts; keep core policy, prompt, and reducer logic free of harness details",
    "capabilities/alpha/index.ts imported agent-execution module #shared/agent-execution/index.ts; keep core policy, prompt, and reducer logic free of harness details",
    "capabilities/telemetry-analysis/index.ts must stay zero-I/O (imported node:fs); move I/O to a thin .github/actions/ or .github/scripts/ adapter",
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
      "  readonly nested: { readonly kept: string; leakedInner: string };",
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
    "shared/agent-execution/sample.ts:6: leakedInner: string };",
    "stale MUTABLE_INTERFACE_ALLOWLIST entry: shared/agent-execution/missing.ts#StaleBag",
  ]);
});
