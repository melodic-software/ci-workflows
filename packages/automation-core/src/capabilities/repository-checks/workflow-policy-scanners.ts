import type { RatchetMode } from "#shared/kernel/index.ts";

import type { FileContentInput } from "./param-scanner.ts";
import type { WorkflowStructuralFinding } from "./workflow-finding.ts";

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;
const LEGACY_GITHUB_JS_RE = /^\.github\/.+\.(?:[cm]?js)$/u;
const USES_LINE_RE = /^(\s*)(?:-\s+)?uses\s*:\s*['"]?([^'"\s#]+)['"]?/u;
const HEX_40_RE = /^[0-9a-f]{40}$/u;
const VERSION_TAG_RE = /^v\d+(?:\.\d+)*$/u;
const FIRST_PARTY_ORG_PREFIX = "melodic-software/";
const FIRST_PARTY_MAIN_PREFIX = "melodic-software/ci-workflows/.github/";
const PLATFORM_ACTION_OWNERS = new Set([
  "actions",
  "github",
  "anthropics",
  "dependabot",
  "microsoft",
  "azure",
  "openai",
  "google",
  "google-github-actions",
]);

function isPlatformActionOwner(owner: string): boolean {
  return PLATFORM_ACTION_OWNERS.has(owner.toLowerCase());
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isWorkflowFile(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath);
}

function isWorkflowOrAction(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath) || ACTION_FILE_RE.test(filePath);
}

function resolveSeverity(mode: RatchetMode): "error" | "warning" {
  return mode === "warn" ? "warning" : "error";
}

function isExemptUsesRef(usesTarget: string, strict: boolean): boolean {
  if (
    usesTarget.startsWith("./") ||
    usesTarget.startsWith("$/") ||
    usesTarget.startsWith("docker://")
  ) {
    return true;
  }
  const atIndex = usesTarget.lastIndexOf("@");
  if (atIndex <= 0) {
    return true;
  }
  const repoPath = usesTarget.slice(0, atIndex);
  const ref = usesTarget.slice(atIndex + 1);
  if (HEX_40_RE.test(ref)) {
    return true;
  }
  if (repoPath.startsWith(FIRST_PARTY_MAIN_PREFIX) && ref === "main") {
    return true;
  }
  if (strict) {
    return false;
  }
  if (repoPath.startsWith(FIRST_PARTY_ORG_PREFIX) && ref === "main") {
    return true;
  }
  const slashIndex = repoPath.indexOf("/");
  if (slashIndex > 0) {
    const owner = repoPath.slice(0, slashIndex);
    if (isPlatformActionOwner(owner) && VERSION_TAG_RE.test(ref)) {
      return true;
    }
  }
  return false;
}

function isReusableWorkflowCallRef(usesTarget: string): boolean {
  return usesTarget.includes("/.github/workflows/");
}

function findBlockEnd(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
): number {
  let index = startIndex;
  while (index < lines.length) {
    const raw = lines[index] ?? "";
    if (raw.trim().length > 0 && indentOf(raw) <= parentIndent) {
      break;
    }
    index += 1;
  }
  return index;
}

function collectJobsInWorkflow(content: string): readonly {
  readonly name: string;
  readonly line: number;
  readonly hasUses: boolean;
  readonly hasTimeout: boolean;
}[] {
  const lines = content.split(/\r?\n/u);
  const jobs: {
    readonly name: string;
    readonly line: number;
    readonly hasUses: boolean;
    readonly hasTimeout: boolean;
  }[] = [];

  let jobsIndent = -1;
  let jobIndent = -1;
  let blockIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = indentOf(line);

    if (blockIndent >= 0) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }

    if (indent === 0) {
      jobsIndent = /^jobs\s*:\s*(?:#.*)?$/u.test(trimmed) ? 0 : -1;
      jobIndent = -1;
      continue;
    }

    if (jobsIndent < 0) continue;

    if (jobIndent < 0 && indent > jobsIndent) {
      jobIndent = indent;
    }

    if (indent === jobIndent) {
      const jobMatch = /^([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/u.exec(trimmed);
      if (!jobMatch) continue;
      const jobName = jobMatch[1] ?? "job";
      const endIndex = findBlockEnd(lines, i + 1, indent);
      let hasUses = false;
      let hasTimeout = false;
      let propIndent = -1;
      let nestedBlockIndent = -1;

      for (let j = i + 1; j < endIndex; j += 1) {
        const subLine = lines[j] ?? "";
        const subTrimmed = subLine.trim();
        if (subTrimmed.length === 0 || subTrimmed.startsWith("#")) continue;
        const subIndent = indentOf(subLine);
        if (nestedBlockIndent >= 0) {
          if (subIndent > nestedBlockIndent) continue;
          nestedBlockIndent = -1;
        }
        if (propIndent < 0 && subIndent > indent) {
          propIndent = subIndent;
        }
        if (
          subTrimmed.includes(":") &&
          /^[|>][-+]?\s*(?:#.*)?$/u.test(
            subTrimmed.slice(subTrimmed.indexOf(":") + 1).trim(),
          )
        ) {
          nestedBlockIndent = subIndent;
        }
        if (subIndent === propIndent) {
          if (/^uses\s*:/u.test(subTrimmed)) hasUses = true;
          if (/^timeout-minutes\s*:/u.test(subTrimmed)) hasTimeout = true;
        }
      }

      jobs.push({ name: jobName, line: i + 1, hasUses, hasTimeout });
      i = endIndex - 1;
    }
  }

  return jobs;
}

export function evaluateJobTimeouts(
  files: readonly FileContentInput[],
  mode: RatchetMode = "off",
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const severity = resolveSeverity(mode);
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowFile(normalized)) continue;
    for (const job of collectJobsInWorkflow(file.content)) {
      if (job.hasUses || job.hasTimeout) continue;
      findings.push(
        Object.freeze({
          rule: "require-job-timeout" as const,
          severity,
          file: normalized,
          line: job.line,
          actual: 1,
          limit: 0,
          name: job.name,
          message: `Job '${job.name}' is missing timeout-minutes; declare an explicit wall-clock timeout.`,
        }),
      );
    }
  }
  return Object.freeze(findings);
}

export interface ActionShaPinOptions {
  readonly strict?: boolean;
}

export function evaluateActionShaPins(
  files: readonly FileContentInput[],
  mode: RatchetMode = "off",
  options: ActionShaPinOptions = {},
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const strict = options.strict === true;
  const severity = resolveSeverity(mode);
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowOrAction(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);
    let blockIndent = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const indent = indentOf(line);

      if (blockIndent >= 0) {
        if (indent > blockIndent) continue;
        blockIndent = -1;
      }
      if (
        trimmed.includes(":") &&
        /^[|>][-+]?\s*(?:#.*)?$/u.test(
          trimmed.slice(trimmed.indexOf(":") + 1).trim(),
        )
      ) {
        blockIndent = indent;
        continue;
      }

      const match = USES_LINE_RE.exec(line);
      if (!match) continue;
      const usesTarget = match[2] ?? "";
      if (
        isReusableWorkflowCallRef(usesTarget) ||
        isExemptUsesRef(usesTarget, strict)
      ) {
        continue;
      }
      findings.push(
        Object.freeze({
          rule: "require-sha-pins" as const,
          severity,
          file: normalized,
          line: i + 1,
          actual: 1,
          limit: 0,
          name: usesTarget,
          message: `Action reference '${usesTarget}' must be pinned to a full 40-character commit SHA.`,
        }),
      );
    }
  }
  return Object.freeze(findings);
}

export function evaluateLegacyGithubJs(
  files: readonly FileContentInput[],
  mode: RatchetMode = "off",
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const severity = resolveSeverity(mode);
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!LEGACY_GITHUB_JS_RE.test(normalized)) continue;
    findings.push(
      Object.freeze({
        rule: "ban-legacy-github-js" as const,
        severity,
        file: normalized,
        line: 1,
        actual: 1,
        limit: 0,
        name: normalized,
        message: `New .github/ scripts must be authored in strict TypeScript (.ts) rather than '${normalized}'.`,
      }),
    );
  }
  return Object.freeze(findings);
}
