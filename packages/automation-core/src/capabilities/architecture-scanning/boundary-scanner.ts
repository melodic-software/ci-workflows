export interface ModuleImportEdge {
  readonly sourcePath: string;
  readonly targetSpecifier: string;
  readonly line: number;
}

export interface ArchitectureBoundaryViolation {
  readonly rule:
    | "cross-slice-import"
    | "deep-parent-traversal"
    | "legacy-package-import"
    | "oversized-module";
  readonly sourcePath: string;
  readonly detail: string;
  readonly line?: number;
}

export interface ModuleSizeEntry {
  readonly path: string;
  readonly lineCount: number;
}

export interface ArchitectureScanInput {
  readonly importEdges: readonly ModuleImportEdge[];
  readonly moduleSizes?: readonly ModuleSizeEntry[];
  readonly maxModuleLines?: number;
}

export interface ArchitectureScanResult {
  readonly passed: boolean;
  readonly violations: readonly ArchitectureBoundaryViolation[];
  readonly scannedEdges: number;
  readonly scannedModules: number;
}

const DEFAULT_MAX_MODULE_LINES = 400;
const DEEP_PARENT_PATTERN = /(?:\.\.\/){3,}/;

function extractCapabilityName(filePath: string): string | undefined {
  const match = /(?:^|\/)capabilities\/([a-z0-9-]+)\//.exec(filePath);
  return match?.[1];
}

function isTestFile(filePath: string): boolean {
  return filePath.endsWith(".test.ts") || filePath.endsWith(".test.mjs");
}

function collectEdgeViolations(
  edge: ModuleImportEdge,
  violations: ArchitectureBoundaryViolation[],
): void {
  if (DEEP_PARENT_PATTERN.test(edge.targetSpecifier)) {
    violations.push({
      rule: "deep-parent-traversal",
      sourcePath: edge.sourcePath,
      line: edge.line,
      detail: `Disallowed deep relative traversal "${edge.targetSpecifier}" (use #shared/* alias)`,
    });
  }
  if (
    /(?:^|\/)packages\/(?!automation-core(?:\/|$))[^/]+/u.test(
      edge.targetSpecifier,
    )
  ) {
    violations.push({
      rule: "legacy-package-import",
      sourcePath: edge.sourcePath,
      line: edge.line,
      detail: `automation-core must not import external workspace package "${edge.targetSpecifier}"`,
    });
  }
  const sourceCap = extractCapabilityName(edge.sourcePath);
  if (sourceCap !== undefined && !isTestFile(edge.sourcePath)) {
    const targetCap = extractCapabilityName(edge.targetSpecifier);
    if (targetCap !== undefined && targetCap !== sourceCap) {
      violations.push({
        rule: "cross-slice-import",
        sourcePath: edge.sourcePath,
        line: edge.line,
        detail: `Capability "${sourceCap}" cannot import sibling capability "${targetCap}" directly`,
      });
    } else if (edge.targetSpecifier.startsWith("../")) {
      violations.push({
        rule: "cross-slice-import",
        sourcePath: edge.sourcePath,
        line: edge.line,
        detail: `Capability "${sourceCap}" cannot use parent directory import "${edge.targetSpecifier}"`,
      });
    }
  }
}

/**
 * Purely evaluate architecture boundary rules (slice isolation, zero deep parent
 * traversals, zero legacy workspace package links, and `< 400 LOC` ceiling) over
 * extracted edges and line counts.
 */
export function evaluateArchitectureBoundaries(
  input: ArchitectureScanInput,
): ArchitectureScanResult {
  const maxLines = Math.max(
    1,
    Math.trunc(input.maxModuleLines ?? DEFAULT_MAX_MODULE_LINES),
  );
  const violations: ArchitectureBoundaryViolation[] = [];

  for (const edge of input.importEdges) {
    collectEdgeViolations(edge, violations);
  }
  for (const mod of input.moduleSizes ?? []) {
    if (mod.lineCount > maxLines) {
      violations.push({
        rule: "oversized-module",
        sourcePath: mod.path,
        detail: `Module has ${mod.lineCount} lines (limit: ${maxLines})`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    scannedEdges: input.importEdges.length,
    scannedModules: input.moduleSizes?.length ?? 0,
  };
}
