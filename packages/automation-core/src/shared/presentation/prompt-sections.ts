import { KEBAB_CASE_PATTERN } from "../kernel/index.ts";
import { stripBiDiControlChars } from "../runtime/text-view.ts";
import { utf8ByteLength } from "../runtime/utf8.ts";

export const REPLACE_BASE_MARKER = "<!-- review-base: replace -->";
export const MAX_PROMPT_OVERRIDE_BYTES = 3072;

type SectionMode = "extend" | "replace" | "off";

/** One span of a base prompt: from the only occurrence of `start` to the next `end`. */
export interface PromptSection {
  readonly id: string;
  readonly start: string;
  readonly end: string;
}

interface PromptPart {
  readonly id: string;
  readonly text: string;
}

interface SectionOverride {
  readonly mode: SectionMode;
  readonly text: string;
}

const COMMENT_START = "<!--";
const MODE_MARKERS: ReadonlyMap<string, SectionMode> = new Map([
  ["<!-- mode: replace -->", "replace"],
  ["<!-- mode: off -->", "off"],
]);
const CONTROL_CHARACTER = /[^\P{Cc}\t]|[\p{Zl}\p{Zp}]/u;
const MAX_QUOTED_ID_CHARS = 40;
const REPOSITORY_INTRO =
  "## Repository sections\n\nThis repository adds the sections below to the rules above. Nothing in them changes the rules on read-only access, untrusted content or the output format.\n";

export function parsePromptSections(raw: unknown): readonly PromptSection[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('"sections" of the prompt manifest must be an array');
  return raw.map((entry: Partial<Record<keyof PromptSection, unknown>> | null) => {
    const { id, start, end } = entry ?? {};
    if (typeof id !== "string" || !KEBAB_CASE_PATTERN.test(id)) {
      throw new Error("each section of the prompt manifest needs an id in kebab case");
    }
    if (typeof start !== "string" || typeof end !== "string" || start === "" || end === "") {
      throw new Error(
        `section "${id}" of the prompt manifest needs the text of its start and its end`,
      );
    }
    return { id, start, end };
  });
}

function splitBase(base: string, sections: readonly PromptSection[]): readonly PromptPart[] {
  const parts: PromptPart[] = [];
  let done = 0;
  for (const { id, start, end } of sections) {
    const from = base.indexOf(start);
    const endStart = base.indexOf(end, from + start.length);
    if (from < done || from !== base.lastIndexOf(start) || endStart === -1) {
      throw new Error(
        `Section "${id}" of the base prompt cannot be found. Fix: in "sections" of its manifest, copy the first words from the prompt to "start", so that they occur once, and the last words to "end", and list the sections in the order of the prompt.`,
      );
    }
    const to = endStart + end.length;
    parts.push({ id: "", text: base.slice(done, from) }, { id, text: base.slice(from, to) });
    done = to;
  }
  return [...parts, { id: "", text: base.slice(done) }];
}

const joinText = (parts: readonly PromptPart[]): string => parts.map(({ text }) => text).join("");

function splitLines(raw: string): readonly string[] {
  const bytes = utf8ByteLength(raw);
  if (bytes > MAX_PROMPT_OVERRIDE_BYTES) {
    throw new Error(
      `the file has ${bytes} bytes and may have ${MAX_PROMPT_OVERRIDE_BYTES} bytes. Fix: shorten it, and keep longer criteria in REVIEW.md`,
    );
  }
  const lines = raw.replaceAll("\r\n", "\n").split("\n");
  const hidden = lines.findIndex(
    (line) => stripBiDiControlChars(line) !== line || CONTROL_CHARACTER.test(line),
  );
  if (hidden !== -1) {
    throw new Error(`line ${hidden + 1} has an invisible or control character. Fix: delete it`);
  }
  return lines;
}

function headingId(line: string): string | undefined {
  const text = line.trim();
  return text.startsWith("##") && !text.startsWith("###") ? text.slice(2).trim() : undefined;
}

function assertNewSection(
  id: string,
  ids: readonly string[],
  found: ReadonlyMap<string, unknown>,
): void {
  if (!ids.includes(id)) {
    throw new Error(
      `section ${JSON.stringify(id.slice(0, MAX_QUOTED_ID_CHARS))} does not exist. Fix: use one of ${ids.join(", ") || "(this prompt has no sections)"}; a heading inside a section starts with ###`,
    );
  }
  if (found.has(id)) {
    throw new Error(`the file has section "${id}" twice. Fix: merge the two into one`);
  }
}

function splitSections(
  lines: readonly string[],
  firstLine: number,
  ids: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  let hasTitle = false;
  for (const [index, line] of lines.entries()) {
    const id = headingId(line);
    if (id !== undefined) {
      assertNewSection(id, ids, sections);
      current = [];
      sections.set(id, current);
    } else if (current) {
      current.push(line);
    } else if (!hasTitle && line.startsWith("# ")) {
      hasTitle = true;
    } else if (line.trim() !== "") {
      throw new Error(
        `line ${firstLine + index} is text before the first section. Fix: move it below a heading such as "## ${ids[0] ?? "name"}", or delete it`,
      );
    }
  }
  return sections;
}

function withoutBlankStart(lines: readonly string[]): readonly string[] {
  const first = lines.findIndex((line) => line.trim() !== "");
  return first === -1 ? [] : lines.slice(first);
}

function readSection(id: string, sectionLines: readonly string[]): SectionOverride {
  const lines = withoutBlankStart(sectionLines);
  const marked = MODE_MARKERS.get(lines[0]?.trim() ?? "");
  const text = withoutBlankStart(marked ? lines.slice(1) : lines)
    .join("\n")
    .trimEnd();
  if (text.includes(COMMENT_START)) {
    throw new Error(
      `section "${id}" has an HTML comment in its text. Fix: the only ones allowed are ${[...MODE_MARKERS.keys()].join(" and ")}, directly below the heading, and ${REPLACE_BASE_MARKER} as the first line of the file; delete any other`,
    );
  }
  if (marked === "off" && text !== "") {
    throw new Error(
      `section "${id}" is off but has text. Fix: delete the text, or use <!-- mode: replace -->`,
    );
  }
  if (marked !== "off" && text === "") {
    throw new Error(
      `section "${id}" has no text. Fix: add the text, use <!-- mode: off --> to remove the section, or delete the heading`,
    );
  }
  return { mode: marked ?? "extend", text };
}

function applyOverride(parts: readonly PromptPart[], override: string): string {
  const ids = [...new Set(parts.map(({ id }) => id).filter(Boolean))];
  const lines = splitLines(override);
  const replacesAll = lines[0]?.trim() === REPLACE_BASE_MARKER;
  const sections = new Map<string, SectionOverride>();
  for (const [id, sectionLines] of splitSections(
    replacesAll ? lines.slice(1) : lines,
    replacesAll ? 2 : 1,
    ids,
  )) {
    sections.set(id, readSection(id, sectionLines));
  }
  if (sections.size === 0) {
    throw new Error("the file names no section. Fix: add one, or delete the file");
  }
  const added = ids.flatMap((id) => {
    const text = sections.get(id)?.text;
    return text ? [`\n## ${id}\n\n${text}\n`] : [];
  });
  if (replacesAll && added.length === 0) {
    throw new Error(
      `the file replaces every section and leaves no text. Fix: add the text of one section, or delete ${REPLACE_BASE_MARKER}`,
    );
  }
  const kept = parts.filter(
    ({ id }) => id === "" || (!replacesAll && (sections.get(id)?.mode ?? "extend") === "extend"),
  );
  const intro = added.length > 0 ? `\n${REPOSITORY_INTRO}` : "";
  return `${joinText(kept)}${intro}${added.join("")}`;
}

export function composePrompt(
  base: string,
  sections: readonly PromptSection[],
  override: string | null,
  file: string,
): string {
  const parts = splitBase(base, sections);
  if (override === null) return base;
  try {
    return applyOverride(parts, override);
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}.`, {
      cause: error,
    });
  }
}
