import { extractMarkdownHeading } from "../runtime/string-scan.ts";
import {
  sanitizeInlineText,
  stripCodeFences,
  stripHtmlComments,
} from "./sanitizer.ts";

/**
 * Split Markdown into the text under each heading from level 2 to `maxLevel`,
 * ignoring comments and fenced blocks. The last of several equal headings wins.
 */
export function parseMarkdownSections(
  markdown: string,
  maxLevel: number,
): ReadonlyMap<string, string> {
  const stripped = stripCodeFences(stripHtmlComments(markdown));
  const sections = new Map<string, string>();
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  for (const line of stripped.split(/\r?\n/)) {
    const heading = extractMarkdownHeading(line.trim(), 2, maxLevel);
    if (heading !== null) {
      if (currentHeading !== undefined) {
        sections.set(currentHeading, buffer.join("\n").trim());
      }
      currentHeading = sanitizeInlineText(heading);
      buffer = [];
      continue;
    }
    if (currentHeading !== undefined) {
      buffer.push(line);
    }
  }
  if (currentHeading !== undefined) {
    sections.set(currentHeading, buffer.join("\n").trim());
  }
  return sections;
}
