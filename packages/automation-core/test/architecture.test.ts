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

const SRC_ROOT = path.resolve(import.meta.dirname, "..", "src");
const MAX_MODULE_LINES = 400;
const MAX_README_BYTES = 5120;
const BUILTIN_SET = new Set(
  builtinModules.map((name) => name.replace(/^node:/u, "")),
);

export const EXPECTED_CAPABILITIES = [
  "architecture-scanning",
  "code-simplification",
  "code-tidying",
  "diff-partitioning",
  "exploration",
  "merge-risk-classifier",
  "mutation-testing",
  "policy-cascade",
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

const ZERO_IO_SHARED_DIRS = new Set([
  "kernel",
  "presentation",
  "configuration",
]);

const IO_ALLOWED_CAPABILITIES = new Set(["telemetry-analysis"]);
const SYNCED_STANDARDS_DIR_REL = path.join(
  "capabilities",
  "repository-checks",
  "standards",
);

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
    skipDirs = [],
  }: {
    readonly includeTests?: boolean;
    readonly skipDirs?: readonly string[];
  } = {},
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.includes(full)) continue;
      out.push(...walkFiles(full, { includeTests, skipDirs }));
    } else if (/\.(?:mjs|mts|ts)$/u.test(entry.name)) {
      if (!includeTests && /\.test\.(?:mjs|mts|ts)$/u.test(entry.name))
        continue;
      out.push(full);
    }
  }
  return out.sort();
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

function resolveSelfReference(
  packageRoot: string,
  spec: string,
): string | null {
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

function resolveModuleImport(
  fromFile: string,
  spec: string,
  sharedRoot: string,
): string | null {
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

export interface ArchitectureAuditReport {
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

function auditModuleBoundaries(
  srcRoot: string,
  sharedRoot: string,
  capsRoot: string,
): string[] {
  const syncedStandardsRoot = path.join(srcRoot, SYNCED_STANDARDS_DIR_REL);
  const skipDirs = [syncedStandardsRoot];
  const violations: string[] = [];
  for (const file of walkFiles(sharedRoot, { skipDirs })) {
    const rel = path.relative(srcRoot, file).replaceAll("\\", "/");
    const sharedDir = rel.split("/")[1] ?? "";
    for (const spec of extractImports(readFileSync(file, "utf8"))) {
      if (ZERO_IO_SHARED_DIRS.has(sharedDir) && isNodeBuiltin(spec)) {
        violations.push(`${rel} must stay zero-I/O (imported ${spec})`);
      }
      const resolved = resolveModuleImport(file, spec, sharedRoot);
      const isSyncedStandardsJson = Boolean(
        resolved?.endsWith(".json") &&
          resolved.startsWith(`${syncedStandardsRoot}${path.sep}`),
      );
      if (
        resolved?.startsWith(`${capsRoot}${path.sep}`) &&
        !isSyncedStandardsJson
      ) {
        violations.push(`${rel} imported capability module ${spec}`);
      }
    }
  }

  const capDirs = existsSync(capsRoot)
    ? readdirSync(capsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    : [];
  for (const capName of capDirs) {
    for (const file of walkFiles(path.join(capsRoot, capName), {
      includeTests: true,
      skipDirs,
    })) {
      const isTestFile = /\.test\.(?:mjs|ts)$/u.test(file);
      const relFile = path.relative(srcRoot, file).replaceAll("\\", "/");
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
        const relTarget = path
          .relative(srcRoot, resolved)
          .replaceAll("\\", "/");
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
  const skipDirs = [path.join(srcRoot, SYNCED_STANDARDS_DIR_REL)];
  const files = walkFiles(srcRoot, { skipDirs });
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
          [...stack.slice(start), next]
            .map((p) => path.relative(srcRoot, p))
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
  return cycles;
}

function auditCodeHygiene(
  srcRoot: string,
  actionScriptsRoot: string,
): string[] {
  const skipDirs = [path.join(srcRoot, SYNCED_STANDARDS_DIR_REL)];
  const violations: string[] = [];
  for (const file of walkFiles(srcRoot, { skipDirs })) {
    const rel = path.relative(srcRoot, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n").length;
    if (lines >= MAX_MODULE_LINES) {
      violations.push(
        `${rel} is ${lines} lines (must be strictly < ${MAX_MODULE_LINES})`,
      );
    }
    if (CONJUNCTION_FILENAME_PATTERN.test(path.basename(file))) {
      violations.push(
        `${rel} filename contains forbidden -and-/-or- conjunction`,
      );
    }
    if (RETIRED_FILENAME_PATTERN.test(path.basename(file))) {
      violations.push(
        `${rel} filename contains forbidden '${RETIRED_MONIKER}' term`,
      );
    }
    if (RETIRED_SYMBOL_PATTERN.test(text)) {
      violations.push(
        `${rel} references retired ${RETIRED_MONIKER}-core alias or symbol`,
      );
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
  const actual = readdirSync(capsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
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
    if (
      existsSync(readmePath) &&
      statSync(readmePath).size >= MAX_README_BYTES
    ) {
      violations.push(`capabilities/${capName}/README.md exceeds 5KB budget`);
    }
    const hasTests = readdirSync(capDir).some((f) => /\.test\.ts$/u.test(f));
    if (!hasTests) {
      violations.push(`capabilities/${capName} missing co-located *.test.ts`);
    }
  }
  return violations;
}

function auditReadonlyInterfaces(srcRoot: string): string[] {
  const skipDirs = [path.join(srcRoot, SYNCED_STANDARDS_DIR_REL)];
  const violations: string[] = [];
  for (const file of walkFiles(srcRoot, { includeTests: false, skipDirs })) {
    if (!file.endsWith(".ts") && !file.endsWith(".mts")) continue;
    const rel = path.relative(srcRoot, file).replaceAll("\\", "/");
    if (rel.startsWith("shared/agent-execution/")) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    let inExportedInterface = false;
    for (let i = 0; i < lines.length; i += 1) {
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
  return violations;
}

export function auditArchitecture({
  srcRoot,
  actionScriptsRoot,
}: {
  readonly srcRoot: string;
  readonly actionScriptsRoot: string;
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
    mutableInterfaceViolations: auditReadonlyInterfaces(srcRoot),
  };
}

test("Rule 1-8: automation-core preserves vertical slice boundaries, zero-I/O purity, <400 LOC, readonly interfaces, and clean naming", () => {
  const repoRoot = path.resolve(SRC_ROOT, "..", "..", "..");
  const report = auditArchitecture({
    srcRoot: SRC_ROOT,
    actionScriptsRoot: path.join(
      repoRoot,
      ".github",
      "actions",
      "run-automation-core",
    ),
  });
  assert.deepEqual(
    report.kernelViolations,
    [],
    report.kernelViolations.join("\n"),
  );
  assert.deepEqual(
    report.boundaryViolations,
    [],
    report.boundaryViolations.join("\n"),
  );
  assert.deepEqual(report.circularChains, [], report.circularChains.join("\n"));
  assert.deepEqual(
    report.hygieneViolations,
    [],
    report.hygieneViolations.join("\n"),
  );
  assert.deepEqual(
    report.capabilityViolations,
    [],
    report.capabilityViolations.join("\n"),
  );
  assert.deepEqual(
    report.mutableInterfaceViolations,
    [],
    report.mutableInterfaceViolations.join("\n"),
  );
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
  write(
    "src/shared/runtime/index.ts",
    'export * from "@example/core/checks";\n',
  );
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
