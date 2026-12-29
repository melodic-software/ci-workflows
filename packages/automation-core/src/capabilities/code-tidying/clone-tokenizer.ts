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

export function tokenizeSourceForClones(content: string): readonly IndexedToken[] {
  return stripCommentsPreserveLines(content)
    .split("\n")
    .flatMap((lineText, lineIdx) =>
      [...lineText.matchAll(TOKEN_REGEX)].map(([raw]) => ({
        ...classifyToken(raw),
        line: lineIdx + 1,
      })),
    );
}

const LOGIC_KEYWORDS = new Set(["if", "for", "while", "return", "switch"]);
const LOGIC_OPERATORS = new Set(["=>", "===", "!==", "&&", "||", "="]);

function isLogicToken({ kind, text }: IndexedToken): boolean {
  return (
    (kind === "kw" && LOGIC_KEYWORDS.has(text)) || (kind === "op" && LOGIC_OPERATORS.has(text))
  );
}

export function isLowSignalCloneWindow(windowTokens: readonly IndexedToken[]): boolean {
  const keywords = windowTokens.filter(({ kind }) => kind === "kw").map(({ text }) => text);
  const identifiers = windowTokens.filter(({ kind }) => kind === "id").map(({ text }) => text);
  const boilerplateHits = keywords.filter((text) => BOILERPLATE_HEAD_TOKENS.has(text)).length;
  const logicOpHits = windowTokens.filter(isLogicToken).length;
  if (boilerplateHits >= 3 && logicOpHits <= 2) return true;
  if (new Set(identifiers).size < 3 && new Set(keywords).size < 2) return true;
  return logicOpHits < 2;
}
