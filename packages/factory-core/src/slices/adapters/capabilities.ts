/**
 * Provider-agnostic canonical capability vocabulary (`read`, `search`, `edit`, `write`, `shell`, `web`)
 * with bidirectional mapping to/from legacy Claude and native Gemini tool names.
 */

import type { AgentInvocation } from "../../shared/types.ts";

export const CANONICAL_CAPABILITIES = Object.freeze([
  "read",
  "search",
  "edit",
  "write",
  "shell",
  "web",
] as const);

export type CanonicalCapability = (typeof CANONICAL_CAPABILITIES)[number];

const CANONICAL_SET: ReadonlySet<string> = new Set(CANONICAL_CAPABILITIES);

const TOOL_TO_CAPABILITY: Readonly<Record<string, CanonicalCapability>> =
  Object.freeze({
    read: "read",
    search: "search",
    edit: "edit",
    write: "write",
    shell: "shell",
    web: "web",
    Read: "read",
    Grep: "search",
    Glob: "search",
    Edit: "edit",
    Write: "write",
    Bash: "shell",
    WebFetch: "web",
    WebSearch: "web",
    read_file: "read",
    glob: "search",
    search_file_content: "search",
    replace: "edit",
    write_file: "write",
    run_shell_command: "shell",
    web_fetch: "web",
    google_web_search: "web",
  });

const CAPABILITY_TO_CLAUDE_TOOLS: Readonly<
  Record<CanonicalCapability, readonly string[]>
> = Object.freeze({
  read: Object.freeze(["Read"]),
  search: Object.freeze(["Grep", "Glob"]),
  edit: Object.freeze(["Edit"]),
  write: Object.freeze(["Write"]),
  shell: Object.freeze(["Bash"]),
  web: Object.freeze(["WebFetch", "WebSearch"]),
});

const CAPABILITY_TO_GEMINI_TOOLS: Readonly<
  Record<CanonicalCapability, readonly string[]>
> = Object.freeze({
  read: Object.freeze(["read_file"]),
  search: Object.freeze(["glob", "search_file_content"]),
  edit: Object.freeze(["replace"]),
  write: Object.freeze(["write_file"]),
  shell: Object.freeze(["run_shell_command"]),
  web: Object.freeze(["web_fetch", "google_web_search"]),
});

const EXACT_CLAUDE_TO_GEMINI: Readonly<Record<string, string>> = Object.freeze({
  Bash: "run_shell_command",
  Edit: "replace",
  Write: "write_file",
  WebFetch: "web_fetch",
  WebSearch: "google_web_search",
  Read: "read_file",
  Glob: "glob",
  Grep: "search_file_content",
});

/**
 * Extract the base tool identifier from a rule such as `Bash(git status)` or plain `Read`.
 */
function extractBaseToolName(raw: string): string {
  const trimmed = raw.trim();
  const parenIndex = trimmed.indexOf("(");
  return parenIndex >= 0 ? trimmed.slice(0, parenIndex).trim() : trimmed;
}

function isScopedToolRule(raw: string): boolean {
  return raw.includes("(");
}

/**
 * Map a single canonical capability, Claude tool rule, or native Gemini tool name
 * to its canonical capability, or `null` when unrecognized.
 */
export function toCanonicalCapability(raw: string): CanonicalCapability | null {
  const base = extractBaseToolName(raw);
  if (base === "") return null;
  if (Object.hasOwn(TOOL_TO_CAPABILITY, base)) {
    return TOOL_TO_CAPABILITY[base] ?? null;
  }
  const lower = base.toLowerCase();
  if (CANONICAL_SET.has(lower)) {
    return lower as CanonicalCapability;
  }
  return null;
}

/**
 * Normalize a list of canonical capabilities or provider tool names into
 * deduplicated canonical capabilities.
 */
export function normalizeCapabilities(
  tools: readonly string[] | undefined,
): readonly CanonicalCapability[] {
  const out = new Set<CanonicalCapability>();
  for (const raw of tools ?? []) {
    const cap = toCanonicalCapability(raw);
    if (cap !== null) {
      out.add(cap);
    }
  }
  return Object.freeze([...out]);
}

/**
 * Compute effective allowed canonical capabilities after subtracting `disallowedTools`
 * and enforcing read-only `permissionMode === "plan"`.
 * Path- or domain-scoped allow rules (for example `Edit(docs/**)`) fail closed and never
 * grant unrestricted workspace edit/write or web capabilities.
 */
export function resolveEffectiveCapabilities(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): ReadonlySet<CanonicalCapability> {
  const unscopedAllowed = request.allowedTools.filter(
    (tool) => !isScopedToolRule(tool),
  );
  const allowed = new Set<CanonicalCapability>(
    normalizeCapabilities(unscopedAllowed),
  );
  for (const disallowed of normalizeCapabilities(request.disallowedTools)) {
    allowed.delete(disallowed);
  }
  if (request.permissionMode === "plan") {
    allowed.delete("edit");
    allowed.delete("write");
  }
  return allowed;
}

/**
 * Return `true` when the invocation permits workspace edits (`edit` or `write` capability).
 */
export function canEditWorkspace(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): boolean {
  const effective = resolveEffectiveCapabilities(request);
  return effective.has("edit") || effective.has("write");
}

/**
 * Return `true` when the invocation permits web lookup (`web` capability).
 */
export function canUseWeb(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): boolean {
  return resolveEffectiveCapabilities(request).has("web");
}

/**
 * Expand canonical capabilities into Claude Code CLI tool identifiers.
 */
export function capabilitiesToClaudeTools(
  capabilities: readonly CanonicalCapability[],
): readonly string[] {
  const out = new Set<string>();
  for (const cap of capabilities) {
    for (const tool of CAPABILITY_TO_CLAUDE_TOOLS[cap] ?? []) {
      out.add(tool);
    }
  }
  return Object.freeze([...out]);
}

/**
 * Expand canonical capabilities into native Gemini CLI tool identifiers.
 */
export function capabilitiesToGeminiTools(
  capabilities: readonly CanonicalCapability[],
): readonly string[] {
  const out = new Set<string>();
  for (const cap of capabilities) {
    for (const tool of CAPABILITY_TO_GEMINI_TOOLS[cap] ?? []) {
      out.add(tool);
    }
  }
  return Object.freeze([...out]);
}

/**
 * Translate canonical capability names into Claude Code tool names while preserving
 * explicit Claude tool rules (for example `Bash(git status)` or `mcp__*`) verbatim.
 */
export function mapToolsToClaude(
  tools: readonly string[] | undefined,
): readonly string[] {
  const out = new Set<string>();
  for (const raw of tools ?? []) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    if (CANONICAL_SET.has(trimmed)) {
      for (const tool of CAPABILITY_TO_CLAUDE_TOOLS[
        trimmed as CanonicalCapability
      ]) {
        out.add(tool);
      }
    } else {
      out.add(trimmed);
    }
  }
  return Object.freeze([...out]);
}

/**
 * Translate canonical capabilities or legacy Claude tool names into native Gemini CLI
 * tool names while preserving unrecognized native names verbatim.
 */
export function mapDisallowedToolsToGemini(
  tools: readonly string[] | undefined,
): readonly string[] {
  const mapped = new Set<string>();
  for (const raw of tools ?? []) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const baseName = extractBaseToolName(trimmed);
    if (Object.hasOwn(EXACT_CLAUDE_TO_GEMINI, baseName)) {
      const exact = EXACT_CLAUDE_TO_GEMINI[baseName];
      if (exact !== undefined) {
        mapped.add(exact);
      }
    } else if (CANONICAL_SET.has(baseName)) {
      for (const tool of CAPABILITY_TO_GEMINI_TOOLS[
        baseName as CanonicalCapability
      ]) {
        mapped.add(tool);
      }
    } else {
      mapped.add(trimmed);
    }
  }
  return Object.freeze([...mapped]);
}
