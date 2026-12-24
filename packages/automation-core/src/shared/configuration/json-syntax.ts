const BYTE_ORDER_MARK = "\uFEFF";

const QUOTES_THE_FILE = /is not valid JSON$/u;

const REASON_WITHOUT_FILE_TEXT =
  /^(?:Unexpected end of JSON input|[^"]+ JSON at position \d+ \(line \d+ column \d+\))$/u;

const syntaxErrorOf = (text: string): string => {
  try {
    JSON.parse(text);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
};

function placeOfUnexpectedCharacter(text: string): string {
  let valid = 0;
  let broken = text.length;
  while (broken - valid > 1) {
    const middle = Math.floor((valid + broken) / 2);
    if (QUOTES_THE_FILE.test(syntaxErrorOf(text.slice(0, middle)))) broken = middle;
    else valid = middle;
  }
  const lines = text.slice(0, broken).split("\n");
  return `line ${lines.length} column ${lines.at(-1)?.length}`;
}

function describeSyntaxError(text: string, emptyDocument: string): { found: string; fix: string } {
  if (text.trim() === "") {
    return {
      found: "an empty file",
      fix: `write ${emptyDocument} and the settings that the repository needs`,
    };
  }
  if (text.startsWith(BYTE_ORDER_MARK)) {
    return {
      found: "a byte order mark, an invisible character, at the start",
      fix: "save the file as UTF-8 without a byte order mark",
    };
  }
  const message = syntaxErrorOf(text);
  return {
    found: REASON_WITHOUT_FILE_TEXT.test(message)
      ? `a syntax error: ${message}`
      : `a syntax error: Unexpected character at ${placeOfUnexpectedCharacter(text)}`,
    fix: "correct the syntax at that place",
  };
}

export function invalidJsonMessage(text: string, emptyDocument = '{"schemaVersion": 1}'): string {
  const { found, fix } = describeSyntaxError(text, emptyDocument);
  return `Expected valid JSON, found ${found}. Fix: ${fix}. Not a fix: deleting the file, because the defaults then apply`;
}
