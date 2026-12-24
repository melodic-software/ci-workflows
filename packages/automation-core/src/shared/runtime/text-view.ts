import { replaceDelimitedBlocks } from "./string-scan.ts";

const INVISIBLE_CHARS =
  /(?:[\0\u{61c}\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{feff}\u{e0000}-\u{e007f}]|[\u{fe00}-\u{fe0f}]|[\u{e0100}-\u{e01ef}])/gu;
const EM_DASH = "\u2014";
const FORMAT_CHARS = /[\p{Cf}\p{Variation_Selector}]/gu;
const JSON_ESCAPE = /(?<!\\)\\+(u[\da-fA-F]{4}|[bfnrt])/gu;

export function stripBiDiControlChars(text: string): string {
  return text.replaceAll(INVISIBLE_CHARS, "");
}

export function normalizeEmDashes(text: string): string {
  return text.replaceAll(EM_DASH, "-");
}

export interface TextView {
  readonly text: string;
  readonly starts: Uint32Array;
  readonly ends: Uint32Array;
}

const nulls = (part: string): string => "\0".repeat(part.length);

function compact(view: TextView, text: string, textByEnds = text): TextView {
  if (!text.includes("\0")) return { ...view, text };
  return {
    text: text.replaceAll("\0", ""),
    starts: view.starts.filter((_, index) => text.charCodeAt(index) !== 0),
    ends: view.ends.filter((_, index) => textByEnds.charCodeAt(index) !== 0),
  };
}

export function viewWithoutInvisibleChars(view: TextView): TextView {
  return compact(view, normalizeEmDashes(view.text.replaceAll(INVISIBLE_CHARS, nulls)));
}

export function viewsOfDecodedText(view: TextView): readonly [TextView, TextView, TextView] {
  const decode = (part: string, code: string) =>
    (JSON.parse(`"\\${code}"`) as string).padEnd(part.length, "\0");
  const decodeByEnds = (part: string, code: string) =>
    (JSON.parse(`"\\${code}"`) as string).padStart(part.length, "\0");
  const decoded = compact(
    view,
    view.text.replaceAll(JSON_ESCAPE, decode),
    view.text.replaceAll(JSON_ESCAPE, decodeByEnds),
  );
  const stripped = viewWithoutInvisibleChars(decoded);
  const visible = compact(stripped, stripped.text.replaceAll(FORMAT_CHARS, nulls));
  const uncommented = compact(visible, replaceDelimitedBlocks(visible.text, "<!--", "-->", nulls));
  return [decoded, visible, uncommented];
}
