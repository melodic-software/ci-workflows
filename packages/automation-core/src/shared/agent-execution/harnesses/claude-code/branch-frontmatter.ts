// Why: keys such as `allowed-tools` and `mcpServers` widen access or start programs: https://code.claude.com/docs/en/skills#frontmatter-reference
const KEPT_KEYS: ReadonlySet<string> = new Set([
  "agent",
  "argument-hint",
  "arguments",
  "background",
  "color",
  "compatibility",
  "context",
  "description",
  "disable-model-invocation",
  "disallowed-tools",
  "disallowedTools",
  "effort",
  "isolation",
  "keep-coding-instructions",
  "license",
  "maxTurns",
  "metadata",
  "model",
  "name",
  "paths",
  "skills",
  "tools",
  "user-invocable",
  "when_to_use",
]);
const FENCE = /^---\s*$/u;
const PLAIN_KEY = /^(?<key>[A-Za-z][\w-]*):(?:\s|$)/u;
const CONTINUATION = /^(?:\s|#|-\s|$)/u;

interface FilteredMarkdown {
  readonly text: string | undefined;
  readonly withheld: readonly string[];
}

const NOT_USABLE: FilteredMarkdown = { text: undefined, withheld: [] };

export function keepSafeFrontmatter(markdown: string): FilteredMarkdown {
  if (!markdown.trimStart().startsWith("---")) return { text: markdown, withheld: [] };
  const lines = markdown.split(/\r\n|\r|\n/u);
  const end = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (!FENCE.test(lines[0] ?? "") || end === -1) return NOT_USABLE;

  const kept: string[] = [];
  const withheld: string[] = [];
  let isKept: boolean | undefined;
  for (const line of lines.slice(1, end)) {
    const key = PLAIN_KEY.exec(line)?.groups?.key;
    if (key !== undefined) {
      isKept = KEPT_KEYS.has(key);
      if (!isKept) withheld.push(key);
    } else if (isKept === undefined || !CONTINUATION.test(line)) {
      return NOT_USABLE;
    }
    if (isKept) kept.push(line);
  }
  return { text: ["---", ...kept, ...lines.slice(end)].join("\n"), withheld };
}
