const JSON_STRING = String.raw`("(?:\\.|[^"\\])*")`;
const COMMENTS_PATTERN = new RegExp(
  String.raw`${JSON_STRING}|\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
  "gu",
);
const TRAILING_COMMAS_PATTERN = new RegExp(
  String.raw`${JSON_STRING}|,(?=\s*[}\]])`,
  "gu",
);

export function parseJsonConfig(content) {
  return parseManifest(
    content
      .toString()
      .replace(COMMENTS_PATTERN, "$1")
      .replace(TRAILING_COMMAS_PATTERN, "$1"),
  );
}

export function parseManifest(content) {
  return JSON.parse(content.toString().replace(/^\uFEFF/u, ""));
}
