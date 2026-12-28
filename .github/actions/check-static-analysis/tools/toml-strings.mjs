function findClosingQuote(line, delim, from) {
  const escapes = delim.startsWith('"');
  for (let i = from; i <= line.length - delim.length; i += 1) {
    if (escapes && line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line.startsWith(delim, i)) return i;
  }
  return -1;
}

const isQuote = (ch) => ch === '"' || ch === "'";

function advanceMultilineState(line, openQuote) {
  if (openQuote) {
    const end = findClosingQuote(line, openQuote, 0);
    if (end < 0) return openQuote;
    return advanceMultilineState(line.slice(end + 3), "");
  }
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "#") return "";
    if (!isQuote(ch)) continue;
    const triple = ch.repeat(3);
    const delim = line.startsWith(triple, i) ? triple : ch;
    const end = findClosingQuote(line, delim, i + delim.length);
    if (end < 0) return delim === triple ? triple : "";
    i = end + delim.length - 1;
  }
  return "";
}

function unescapeTomlBasicString(raw) {
  return raw.replace(/\\(["\\])/gu, "$1");
}

const skipSpaces = (text, from) => from + /^\s*/u.exec(text.slice(from))[0].length;

function readTomlKeySegment(rawKey, start) {
  const quote = rawKey[start];
  if (isQuote(quote)) {
    const end = findClosingQuote(rawKey, quote, start + 1);
    if (end < 0) return null;
    const body = rawKey.slice(start + 1, end);
    return { segment: quote === '"' ? unescapeTomlBasicString(body) : body, next: end + 1 };
  }
  const bare = /^[A-Za-z0-9_-]+/u.exec(rawKey.slice(start));
  return bare && { segment: bare[0], next: start + bare[0].length };
}

function parseTomlKeyPath(rawKey) {
  const segments = [];
  let i = 0;
  while (i < rawKey.length) {
    const key = readTomlKeySegment(rawKey, skipSpaces(rawKey, i));
    if (key === null) return null;
    segments.push(key.segment);
    i = skipSpaces(rawKey, key.next);
    if (i < rawKey.length && rawKey[i] !== ".") return null;
    i += 1;
  }
  return segments.length > 0 ? segments.join(".") : null;
}

function parseTomlStringValue(rawValue) {
  const tripleBasic = /^"""((?:[^"\\]|\\.|"(?!""))*)"""\s*(?:#.*)?$/u.exec(rawValue);
  if (tripleBasic) return unescapeTomlBasicString(tripleBasic[1]);
  const tripleLiteral = /^'''((?:[^']|'(?!''))*)'''\s*(?:#.*)?$/u.exec(rawValue);
  if (tripleLiteral) return tripleLiteral[1];
  const basic = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/u.exec(rawValue);
  if (basic) return unescapeTomlBasicString(basic[1]);
  const literal = /^'([^']*)'\s*(?:#.*)?$/u.exec(rawValue);
  if (literal) return literal[1];
  return null;
}

function splitTomlAssignment(line) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "#") return null;
    if (ch === "=") return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    if (isQuote(ch)) {
      i = findClosingQuote(line, ch, i + 1);
      if (i < 0) return null;
    }
  }
  return null;
}

function parseTomlTableHeader(line) {
  const match = /^(\[\[?)([\s\S]+?)(\]\]?)\s*(?:#.*)?$/u.exec(line);
  if (!match || match[1].length !== match[3].length) return null;
  return parseTomlKeyPath(match[2].trim());
}

function addTomlStringEntry(entries, section, line) {
  const assignment = splitTomlAssignment(line);
  if (assignment === null) return;
  const keyPath = parseTomlKeyPath(assignment[0]);
  const value = parseTomlStringValue(assignment[1]);
  if (keyPath === null || value === null) return;
  const fullKey = section ? `${section}.${keyPath}` : keyPath;
  if (!entries.has(fullKey)) entries.set(fullKey, value);
}

export function parseTomlStringEntries(content) {
  const entries = new Map();
  let section = "";
  let openQuote = "";
  for (const rawLine of content.split(/\r?\n/u)) {
    if (openQuote) {
      openQuote = advanceMultilineState(rawLine, openQuote);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const header = parseTomlTableHeader(trimmed);
    if (header !== null) {
      section = header;
      continue;
    }
    addTomlStringEntry(entries, section, trimmed);
    openQuote = advanceMultilineState(trimmed, "");
  }
  return entries;
}
