import { extractMarkdownHeading } from "../runtime/string-scan.ts";
import { sanitizeInlineText, textOutsideFences } from "./sanitizer.ts";

export function parseMarkdownSections(
  markdown: string,
  maxLevel: number,
): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  for (const line of textOutsideFences(markdown).split(/\r?\n/)) {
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
