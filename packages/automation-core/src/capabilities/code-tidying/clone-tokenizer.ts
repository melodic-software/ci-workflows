/**
 * Source path filtering and alpha-normalized tokenization for the D8 clone sensor.
 * Zero I/O.
 */

import { replaceDelimitedBlocks } from "#shared/runtime/index.ts";

export interface IndexedToken {
  readonly kind: "kw" | "op" | "id" | "lit";
  readonly text: string;
  readonly line: number;
}

const EXCLUDED_PATH_PATTERNS = [
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.git|fixtures|__tests__|__mocks__)\//iu,
  /\.(?:test|spec)\.[a-z0-9]+$/iu,
  /\.(?:md|mdx|json|ya?ml|toml|lock|snap|txt|csv|svg|png|d\.ts|min\.js|min\.mjs)$/iu,
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/iu,
];

const STRUCTURAL_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "def",
  "do",
  "elif",
  "else",
  "export",
  "finally",
  "for",
  "from",
  "func",
  "function",
  "if",
  "import",
  "in",
  "interface",
  "let",
  "match",
  "new",
  "of",
  "private",
  "public",
  "readonly",
  "return",
  "switch",
  "throw",
  "try",
  "type",
  "typeof",
  "var",
  "while",
  "with",
  "yield",
]);

const BOILERPLATE_HEAD_TOKENS = new Set([
  "import",
  "export",
  "from",
  "interface",
  "type",
  "readonly",
]);

const TOKEN_REGEX =
  /[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|===|!==|==|!=|<=|>=|=>|&&|\|\||[{}()[\].,:;+\-*/%<>=!&|^~?]/gu;

/** Return true if a repository path is eligible for clone scanning (skips tests/fixtures/docs). */
export function isCloneScanEligiblePath(filePath: string): boolean {
  const normalized = filePath.trim().replaceAll("\\", "/");
  if (normalized === "") return false;
  return !EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function stripCommentsPreserveLines(source: string): string {
  const withoutBlock = replaceDelimitedBlocks(source, "/*", "*/", (block) =>
    block.replace(/[^\n]/gu, " "),
  );
  return withoutBlock
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("//") || trimmed.startsWith("#")) return "";
      return line.replace(/\s+\/\/.*$/u, "");
    })
    .join("\n");
}

function classifyToken(raw: string): Omit<IndexedToken, "line"> {
  if (/^["'`\d]/u.test(raw)) return { kind: "lit", text: "$LIT" };
  if (STRUCTURAL_KEYWORDS.has(raw)) return { kind: "kw", text: raw };
  return { kind: /^[A-Za-z_$]/u.test(raw) ? "id" : "op", text: raw };
}

/** Tokenize source text preserving 1-based line numbers and normalizing literals. */
export function tokenizeSourceForClones(
  content: string,
): readonly IndexedToken[] {
  return stripCommentsPreserveLines(content)
    .split("\n")
    .flatMap((lineText, lineIdx) =>
      [...lineText.matchAll(TOKEN_REGEX)].map(([raw]) => ({
        ...classifyToken(raw),
        line: lineIdx + 1,
      })),
    );
}

/** Suppress import declarations, type signatures, and low-variety windows to keep FP <10%. */
export function isLowSignalCloneWindow(
  windowTokens: readonly IndexedToken[],
): boolean {
  let boilerplateHits = 0;
  let logicOpHits = 0;
  const distinctIds = new Set<string>();
  const distinctKws = new Set<string>();
  for (const tok of windowTokens) {
    if (tok.kind === "kw") {
      distinctKws.add(tok.text);
      if (BOILERPLATE_HEAD_TOKENS.has(tok.text)) boilerplateHits += 1;
      if (
        tok.text === "if" ||
        tok.text === "for" ||
        tok.text === "while" ||
        tok.text === "return" ||
        tok.text === "switch"
      ) {
        logicOpHits += 1;
      }
    } else if (tok.kind === "id") {
      distinctIds.add(tok.text);
    } else if (
      tok.kind === "op" &&
      (tok.text === "=>" ||
        tok.text === "===" ||
        tok.text === "!==" ||
        tok.text === "&&" ||
        tok.text === "||" ||
        tok.text === "=")
    ) {
      logicOpHits += 1;
    }
  }
  if (boilerplateHits >= 3 && logicOpHits <= 2) return true;
  if (distinctIds.size < 3 && distinctKws.size < 2) return true;
  return logicOpHits < 2;
}
