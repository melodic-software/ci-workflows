"use strict";

class WorkflowYamlError extends Error {
  constructor(message, lineNumber) {
    super(
      lineNumber === undefined ? message : `line ${lineNumber}: ${message}`,
    );
    this.name = "WorkflowYamlError";
    this.lineNumber = lineNumber;
  }
}

const ANCHOR_INDICATOR = "&";
const ALIAS_INDICATOR = "*";
const MERGE_KEY_LITERAL = "<<";
const UNSUPPORTED_INDICATOR = /^[!%?@`]/u;
const ANCHOR_TOKEN_BEFORE_SPACE = /^&[^\s,[\]{}]+(?=\s)/u;
const ANCHOR_PREFIX = /^&([^\s,[\]{}]+)(?:\s+(.*))?$/u;
const ALIAS_NODE = /^\*([^\s,[\]{}]+)$/u;
const DOCUMENT_MARKER = /^(?:---|\.\.\.)(?:\s|$)/u;
const SEQUENCE_ITEM = /^-(?:\s|$)/u;
const QUOTE = /^["']/u;
const FLOW_START = /^[[{]/u;
const FLOW_END = /^[\]}]/u;
const FLOW_TOKEN_START = /[[{,]/u;
const FLOW_VALUE_COLON = /^:(?:[\s,[\]{}]|$)/u;
const MERGE_KEY = /^<<\s*:(?:\s|$)/u;
const QUOTED_KEY_COLON = /^\s*:(?:\s|$)/u;
const PLAIN_KEY = /^([^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/u;
const BLOCK_SCALAR_HEADER = /^([|>])((?:[+-]|[1-9])*)$/u;
const INTEGER = /^[+-]?(?:[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$/u;
const FLOAT = /^[+-]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][+-]?[0-9]+)?$/u;

class ScalarAnchorRegistry {
  constructor() {
    this.anchors = new Map();
  }

  define(name, value, lineNumber) {
    if (this.anchors.has(name)) {
      throw new WorkflowYamlError(
        `duplicate anchor '${ANCHOR_INDICATOR}${name}'`,
        lineNumber,
      );
    }
    this.anchors.set(name, value);
    return value;
  }

  resolve(name, lineNumber) {
    if (this.anchors.has(name)) {
      return this.anchors.get(name);
    }
    throw new WorkflowYamlError(
      `undefined alias '${ALIAS_INDICATOR}${name}'`,
      lineNumber,
    );
  }
}

/**
 * Resolve a plain scalar with the YAML 1.2 core schema, which is the schema the
 * Actions runner applies — notably leaving `on`, `off`, `yes` and `no` strings.
 */
function resolvePlain(text) {
  if (text === "" || text === "~" || /^(?:null|Null|NULL)$/u.test(text)) {
    return null;
  }
  if (/^(?:true|True|TRUE)$/u.test(text)) return true;
  if (/^(?:false|False|FALSE)$/u.test(text)) return false;
  if (INTEGER.test(text) || FLOAT.test(text)) return Number(text);
  return text;
}

function unescapeDoubleQuoted(text, lineNumber) {
  const escapes = { n: "\n", t: "\t", r: "\r", 0: "\0", "\\": "\\", '"': '"' };
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\\") {
      result += text[index];
      continue;
    }
    index += 1;
    const replacement = escapes[text[index]];
    if (replacement === undefined) {
      throw new WorkflowYamlError(
        `unsupported escape '\\${text[index]}'`,
        lineNumber,
      );
    }
    result += replacement;
  }
  return result;
}

/** Index of the closing quote of a quoted span opening at index 0, or -1. */
function closingQuote(text) {
  const quote = text[0];
  for (let index = 1; index < text.length; index += 1) {
    if (quote === '"' && text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] !== quote) continue;
    if (quote === "'" && text[index + 1] === "'") {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

function anchorPrefixLength(text, index) {
  if (text[index] !== ANCHOR_INDICATOR) return 0;
  const match = ANCHOR_TOKEN_BEFORE_SPACE.exec(text.slice(index));
  return match === null ? 0 : match[0].length;
}

function quotedSpanEnd(text, index) {
  return QUOTE.test(text[index]) ? closingQuote(text.slice(index)) : 0;
}

function opensFlowToken(text, index, afterJsonNode) {
  if (text[index] !== ":") return FLOW_TOKEN_START.test(text[index]);
  return afterJsonNode || FLOW_VALUE_COLON.test(text.slice(index, index + 2));
}

/** Each character outside quoted spans, with its index. A quote that never closes comes last, marked `true`. */
function* unquoted(text, inFlow = true) {
  let atTokenStart = true;
  let afterJsonNode = false;
  for (let index = 0; index < text.length; index += 1) {
    const anchorLength = atTokenStart ? anchorPrefixLength(text, index) : 0;
    if (anchorLength > 0) {
      index += anchorLength - 1;
      continue;
    }
    const char = text[index];
    const end = atTokenStart ? quotedSpanEnd(text, index) : 0;
    if (end <= 0) yield [index, char, end < 0];
    if (end < 0) return;
    if (/\S/u.test(char)) {
      atTokenStart = inFlow && opensFlowToken(text, index, afterJsonNode);
      afterJsonNode = end > 0 || FLOW_END.test(char);
    }
    index += end;
  }
}

/** Cut a trailing `#` comment, ignoring one inside a quoted span. */
function stripComment(text, inFlow) {
  for (const [index, char] of unquoted(text, inFlow)) {
    if (char === "#" && (index === 0 || /\s/u.test(text[index - 1]))) {
      return text.slice(0, index);
    }
  }
  return text;
}

/** Split a flow collection's body at top-level commas. */
function splitFlowEntries(body) {
  const entries = [];
  let depth = 0;
  let start = 0;
  for (const [index, char] of unquoted(body)) {
    if (FLOW_START.test(char)) depth += 1;
    else if (FLOW_END.test(char)) depth -= 1;
    else if (char === "," && depth === 0) {
      entries.push(body.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(body.slice(start));
  return entries.filter((entry) => entry.trim() !== "");
}

/** Index of the bracket that closes the flow collection opening `text`, or -1. */
function closingBracket(text, lineNumber) {
  const open = [];
  for (const [index, char, isUnterminated] of unquoted(text)) {
    if (isUnterminated) {
      throw new WorkflowYamlError("unterminated quote", lineNumber);
    }
    if (FLOW_START.test(char)) open.push(char === "[" ? "]" : "}");
    if (!FLOW_END.test(char)) continue;
    if (open.pop() !== char) {
      throw new WorkflowYamlError("unbalanced flow collection", lineNumber);
    }
    if (open.length === 0) return index;
  }
  return -1;
}

function splitAnchorPrefix(text, lineNumber) {
  const match = ANCHOR_PREFIX.exec(text);
  if (match === null) {
    throw new WorkflowYamlError(`invalid anchor '${text}'`, lineNumber);
  }
  const name = match[1];
  const valueText = (match[2] ?? "").trim();
  if (valueText === "") {
    throw new WorkflowYamlError(
      `non-scalar anchor '${ANCHOR_INDICATOR}${name}' is not supported`,
      lineNumber,
    );
  }
  return { name, valueText };
}

function validateAnchoredScalarTarget(anchorName, valueText, lineNumber) {
  if (FLOW_START.test(valueText)) {
    throw new WorkflowYamlError(
      `non-scalar anchor '${ANCHOR_INDICATOR}${anchorName}' is not supported`,
      lineNumber,
    );
  }
  if (valueText.startsWith(ANCHOR_INDICATOR)) {
    throw new WorkflowYamlError(
      "multiple anchors on a single scalar are not supported",
      lineNumber,
    );
  }
  if (valueText.startsWith(ALIAS_INDICATOR)) {
    const aliasMatch = ALIAS_NODE.exec(valueText);
    const aliasName = aliasMatch === null ? valueText : aliasMatch[1];
    if (aliasName === anchorName) {
      throw new WorkflowYamlError(
        `circular alias '${ALIAS_INDICATOR}${anchorName}' in anchor '${ANCHOR_INDICATOR}${anchorName}'`,
        lineNumber,
      );
    }
    throw new WorkflowYamlError(
      `anchor '${ANCHOR_INDICATOR}${anchorName}' cannot alias '${valueText}'`,
      lineNumber,
    );
  }
}

function parseAliasNode(text, lineNumber, anchors) {
  const match = ALIAS_NODE.exec(text);
  if (match === null) {
    throw new WorkflowYamlError(`invalid alias '${text}'`, lineNumber);
  }
  return anchors.resolve(match[1], lineNumber);
}

function parseLiteralScalar(trimmed, lineNumber) {
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    if (closingQuote(trimmed) !== trimmed.length - 1) {
      throw new WorkflowYamlError("unterminated quote", lineNumber);
    }
    return trimmed.startsWith('"')
      ? unescapeDoubleQuoted(trimmed.slice(1, -1), lineNumber)
      : trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (UNSUPPORTED_INDICATOR.test(trimmed)) {
    throw new WorkflowYamlError(
      `unsupported node indicator in '${trimmed}'`,
      lineNumber,
    );
  }
  return resolvePlain(trimmed);
}

function parseScalar(text, lineNumber, anchors) {
  const trimmed = text.trim();
  if (trimmed.startsWith(ALIAS_INDICATOR)) {
    return parseAliasNode(trimmed, lineNumber, anchors);
  }
  if (trimmed.startsWith(ANCHOR_INDICATOR)) {
    const { name, valueText } = splitAnchorPrefix(trimmed, lineNumber);
    validateAnchoredScalarTarget(name, valueText, lineNumber);
    const value = parseLiteralScalar(valueText, lineNumber);
    return anchors.define(name, value, lineNumber);
  }
  return parseLiteralScalar(trimmed, lineNumber);
}

function parseFlowKey(rawKey, lineNumber, anchors) {
  const trimmed = rawKey.trim();
  if (trimmed === MERGE_KEY_LITERAL) {
    throw new WorkflowYamlError("merge keys are not supported", lineNumber);
  }
  if (trimmed.startsWith(ANCHOR_INDICATOR)) {
    throw new WorkflowYamlError(
      "anchored mapping keys are not supported",
      lineNumber,
    );
  }
  if (trimmed.startsWith(ALIAS_INDICATOR)) {
    throw new WorkflowYamlError(
      "aliased mapping keys are not supported",
      lineNumber,
    );
  }
  return String(parseFlow(trimmed, lineNumber, anchors));
}

function parseFlow(text, lineNumber, anchors) {
  const trimmed = text.trim();
  if (!FLOW_START.test(trimmed)) {
    return parseScalar(trimmed, lineNumber, anchors);
  }
  if (closingBracket(trimmed, lineNumber) !== trimmed.length - 1) {
    throw new WorkflowYamlError("text after a flow collection", lineNumber);
  }
  const entries = splitFlowEntries(trimmed.slice(1, -1));
  if (trimmed.startsWith("[")) {
    return entries.map((entry) => parseFlow(entry, lineNumber, anchors));
  }
  const mapping = {};
  for (const entry of entries) {
    const separator = unquoted(entry).find(([, char]) => char === ":")?.[0];
    if (separator === undefined) {
      throw new WorkflowYamlError(
        `flow mapping entry without a value: ${entry.trim()}`,
        lineNumber,
      );
    }
    const key = parseFlowKey(entry.slice(0, separator), lineNumber, anchors);
    if (Object.hasOwn(mapping, key)) {
      throw new WorkflowYamlError(`duplicate key '${key}'`, lineNumber);
    }
    setKey(
      mapping,
      key,
      parseFlow(entry.slice(separator + 1), lineNumber, anchors),
    );
  }
  return mapping;
}

/**
 * Bind a mapping key as OWN DATA, never as a prototype assignment.
 *
 * `mapping[key] = value` is not key-agnostic: for `__proto__` with an object
 * value it reassigns the prototype instead of creating a property, so the entry
 * vanishes from `Object.keys` and `JSON.stringify` while its contents leak onto
 * the parent. A job named `__proto__` is a legal job id the runner enumerates
 * and a caller counting jobs would not see — a projection that silently omits a
 * node, which is the one thing this parser exists not to do. `defineProperty`
 * is key-agnostic, and is what `JSON.parse` does with the same input: a mapping
 * is data. `Object.hasOwn` then reports the key too, so the duplicate-key guard
 * covers it without a second rule.
 */
const setKey = (mapping, key, value) =>
  Object.defineProperty(mapping, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });

function parseInline(reader, text, lineNumber, minIndent) {
  const inline = stripComment(text, FLOW_START.test(text.trimStart())).trim();
  if (FLOW_START.test(inline)) {
    return parseFlow(
      reader.takeFlow(inline, lineNumber, minIndent),
      lineNumber,
      reader.anchors,
    );
  }
  return parseScalar(inline, lineNumber, reader.anchors);
}

function classifyAnchoredLine(text, lineNumber) {
  const anchorMatch = ANCHOR_TOKEN_BEFORE_SPACE.exec(text);
  if (anchorMatch === null) {
    if (PLAIN_KEY.test(text)) {
      throw new WorkflowYamlError(
        "anchored mapping keys are not supported",
        lineNumber,
      );
    }
    return { kind: "scalar" };
  }
  const remainder = text.slice(anchorMatch[0].length).trimStart();
  if (FLOW_START.test(remainder)) return { kind: "scalar" };
  if (remainder.startsWith('"') || remainder.startsWith("'")) {
    const end = closingQuote(remainder);
    if (end < 0) throw new WorkflowYamlError("unterminated quote", lineNumber);
    if (QUOTED_KEY_COLON.test(remainder.slice(end + 1))) {
      throw new WorkflowYamlError(
        "anchored mapping keys are not supported",
        lineNumber,
      );
    }
    return { kind: "scalar" };
  }
  if (PLAIN_KEY.test(remainder)) {
    throw new WorkflowYamlError(
      "anchored mapping keys are not supported",
      lineNumber,
    );
  }
  return { kind: "scalar" };
}

/** Decide whether a line opens a mapping entry or is a bare scalar node. */
function classifyLine(text, lineNumber) {
  if (FLOW_START.test(text)) return { kind: "scalar" };
  if (text.startsWith(ANCHOR_INDICATOR)) {
    return classifyAnchoredLine(text, lineNumber);
  }
  if (text.startsWith('"') || text.startsWith("'")) {
    const end = closingQuote(text);
    if (end < 0) throw new WorkflowYamlError("unterminated quote", lineNumber);
    const after = text.slice(end + 1);
    if (!QUOTED_KEY_COLON.test(after)) return { kind: "scalar" };
    return {
      kind: "key",
      key: String(parseLiteralScalar(text.slice(0, end + 1), lineNumber)),
      inline: after.replace(/^\s*:\s*/u, ""),
    };
  }
  const match = PLAIN_KEY.exec(text);
  if (!match) return { kind: "scalar" };
  const key = match[1];
  if (key.startsWith(ALIAS_INDICATOR)) {
    throw new WorkflowYamlError(
      "aliased mapping keys are not supported",
      lineNumber,
    );
  }
  if (UNSUPPORTED_INDICATOR.test(key)) {
    throw new WorkflowYamlError(
      `unsupported node indicator in '${key}'`,
      lineNumber,
    );
  }
  return { kind: "key", key, inline: match[2] ?? "" };
}

/**
 * Fold a block scalar's lines per YAML's folded style: a break between two
 * lines at the block's own indentation becomes a space, a more-indented line
 * keeps its break and its extra indentation, and a run of k empty lines becomes
 * k breaks.
 */
function foldLines(body) {
  let result = "";
  let previous = "";
  for (const line of body) {
    if (line === "") {
      result += "\n";
    } else {
      if (previous !== "") {
        result += /^\s/u.test(line) || /^\s/u.test(previous) ? "\n" : " ";
      }
      result += line;
    }
    previous = line;
  }
  return result;
}

class Reader {
  constructor(source) {
    this.lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
    this.consumed = new Array(this.lines.length).fill(false);
    this.index = 0;
    this.anchors = new ScalarAnchorRegistry();
    for (const [index, line] of this.lines.entries()) {
      // YAML 1.2 ends a line at a lone CR, and 1.1 also at the other three, so the runner can read
      // structure where this line shows a comment: https://yaml.org/spec/1.2.2/#54-line-break-characters
      if (/[\r\u0085\u2028\u2029]/u.test(line)) {
        throw new WorkflowYamlError("unsupported line break", index + 1);
      }
      if (/^ *\t/u.test(line)) {
        throw new WorkflowYamlError("tab indentation", index + 1);
      }
      if (DOCUMENT_MARKER.test(line)) {
        throw new WorkflowYamlError(
          "document markers are not supported",
          index + 1,
        );
      }
    }
  }

  /** Advance past blank and comment-only lines, marking them consumed. */
  skipTrivia() {
    while (this.index < this.lines.length) {
      const text = this.lines[this.index].trim();
      if (text !== "" && !text.startsWith("#")) return;
      this.consumed[this.index] = true;
      this.index += 1;
    }
  }

  peek() {
    this.skipTrivia();
    if (this.index >= this.lines.length) return null;
    const raw = this.lines[this.index];
    return {
      number: this.index + 1,
      indent: raw.length - raw.trimStart().length,
      text: raw.trimStart(),
    };
  }

  take() {
    const line = this.peek();
    this.consumed[this.index] = true;
    this.index += 1;
    return line;
  }

  /** Join the lines of a flow collection. Its last bracket may align with the owning key. */
  takeFlow(opening, lineNumber, minIndent) {
    let text = opening;
    while (closingBracket(text, lineNumber) < 0) {
      const line = this.peek();
      const least = FLOW_END.test(line?.text) ? minIndent - 1 : minIndent;
      if (line === null || line.indent < least) {
        throw new WorkflowYamlError("unclosed flow collection", lineNumber);
      }
      this.take();
      text = stripComment(`${text} ${line.text}`, true).trimEnd();
    }
    return text;
  }

  /**
   * Consume a block scalar's body: every following line indented past the
   * owning key, plus the blank lines interleaved with them.
   */
  takeBlockScalar(header, parentIndent) {
    const body = [];
    let contentIndent =
      header.indent === null ? null : parentIndent + header.indent;
    while (this.index < this.lines.length) {
      const raw = this.lines[this.index];
      const indent = raw.length - raw.trimStart().length;
      if (raw.trim() === "") {
        body.push("");
      } else {
        if (indent <= parentIndent) break;
        if (contentIndent === null) contentIndent = indent;
        if (indent < contentIndent) {
          throw new WorkflowYamlError(
            "block scalar line is less indented than the block",
            this.index + 1,
          );
        }
        body.push(raw.slice(contentIndent));
      }
      this.consumed[this.index] = true;
      this.index += 1;
    }
    if (header.chomp !== "keep") {
      while (body.length > 0 && body.at(-1) === "") body.pop();
    }
    const text = header.style === "|" ? body.join("\n") : foldLines(body);
    return text !== "" && header.chomp !== "strip" ? `${text}\n` : text;
  }
}

function parseBlockScalarNode(reader, rawInline, lineNumber, parentIndent) {
  const inline = stripComment(
    rawInline,
    FLOW_START.test(rawInline.trimStart()),
  ).trim();
  const blockScalar = parseBlockScalarSpec(inline);
  if (blockScalar === null) return { matched: false, value: null };
  const value = reader.takeBlockScalar(blockScalar.header, parentIndent);
  if (blockScalar.anchorName === null) return { matched: true, value };
  return {
    matched: true,
    value: reader.anchors.define(blockScalar.anchorName, value, lineNumber),
  };
}

function parseNode(reader, indent) {
  const line = reader.peek();
  if (line === null || line.indent < indent) return null;
  if (line.indent > indent) {
    throw new WorkflowYamlError("unexpected indentation", line.number);
  }
  if (SEQUENCE_ITEM.test(line.text)) return parseSequence(reader, indent);
  if (classifyLine(line.text, line.number).kind === "key") {
    return parseMapping(reader, indent);
  }
  reader.take();
  const block = parseBlockScalarNode(reader, line.text, line.number, indent);
  if (block.matched) return block.value;
  return parseInline(reader, line.text, line.number, indent);
}

function parseSequence(reader, indent) {
  const items = [];
  for (;;) {
    const line = reader.peek();
    if (
      line === null ||
      line.indent !== indent ||
      !SEQUENCE_ITEM.test(line.text)
    ) {
      break;
    }
    const rest = line.text.slice(1);
    if (rest.trim() === "") {
      reader.take();
      const next = reader.peek();
      items.push(
        next === null || next.indent <= indent
          ? null
          : parseNode(reader, next.indent),
      );
      continue;
    }
    const inlineRest = rest.trimStart();
    if (parseBlockScalarSpec(stripComment(inlineRest, false).trim()) !== null) {
      reader.take();
      items.push(
        parseBlockScalarNode(reader, inlineRest, line.number, indent).value,
      );
      continue;
    }
    const contentIndent = indent + 1 + (rest.length - inlineRest.length);
    reader.lines[reader.index] = " ".repeat(contentIndent) + inlineRest;
    items.push(parseNode(reader, contentIndent));
  }
  return items;
}

function parseMapping(reader, indent) {
  const mapping = {};
  for (;;) {
    const line = reader.peek();
    if (
      line === null ||
      line.indent !== indent ||
      SEQUENCE_ITEM.test(line.text)
    ) {
      break;
    }
    if (MERGE_KEY.test(line.text)) {
      throw new WorkflowYamlError("merge keys are not supported", line.number);
    }
    const classified = classifyLine(line.text, line.number);
    if (classified.kind !== "key") {
      throw new WorkflowYamlError(
        `expected a mapping key: ${line.text}`,
        line.number,
      );
    }
    const { key } = classified;
    if (Object.hasOwn(mapping, key)) {
      throw new WorkflowYamlError(`duplicate key '${key}'`, line.number);
    }
    reader.take();
    setKey(
      mapping,
      key,
      parseEntryValue(reader, classified.inline, line, indent),
    );
  }
  return mapping;
}

function parseBlockScalarSpec(inline) {
  let anchorName = null;
  let headerCandidate = inline;
  if (inline.startsWith(ANCHOR_INDICATOR)) {
    const match = ANCHOR_PREFIX.exec(inline);
    if (match === null || !match[2]) return null;
    anchorName = match[1];
    headerCandidate = match[2].trim();
  }
  const header = BLOCK_SCALAR_HEADER.exec(headerCandidate);
  if (header === null) return null;
  const indicators = header[2];
  const explicitIndent = /[1-9]/u.exec(indicators);
  return {
    anchorName,
    header: {
      style: header[1],
      chomp: indicators.includes("+")
        ? "keep"
        : indicators.includes("-")
          ? "strip"
          : "clip",
      indent: explicitIndent === null ? null : Number(explicitIndent[0]),
    },
  };
}

function parseEntryValue(reader, rawInline, line, indent) {
  const block = parseBlockScalarNode(reader, rawInline, line.number, indent);
  if (block.matched) return block.value;
  const inline = stripComment(
    rawInline,
    FLOW_START.test(rawInline.trimStart()),
  ).trim();
  if (inline !== "") {
    return parseInline(reader, rawInline, line.number, indent + 1);
  }
  const next = reader.peek();
  if (next === null || next.indent < indent) return null;
  if (next.indent === indent) {
    return SEQUENCE_ITEM.test(next.text) ? parseSequence(reader, indent) : null;
  }
  return parseNode(reader, next.indent);
}

/**
 * Parse a GitHub Actions workflow or action-metadata document.
 *
 * @throws {WorkflowYamlError} on any construct outside the supported subset.
 */
function parseWorkflow(source) {
  const reader = new Reader(source);
  const first = reader.peek();
  const document = first === null ? null : parseNode(reader, first.indent);
  reader.skipTrivia();
  if (reader.index < reader.lines.length) {
    throw new WorkflowYamlError("trailing content", reader.index + 1);
  }
  const unconsumed = reader.consumed.indexOf(false);
  if (unconsumed >= 0) {
    throw new WorkflowYamlError(
      "line was not consumed by any node",
      unconsumed + 1,
    );
  }
  return document;
}

/**
 * Strip a single leading YAML document-start marker (`---`, with optional
 * trailing comment/whitespace) before calling `parseWorkflow`, which rejects
 * document markers by design. Any later `---` or `...` stays in place so
 * multi-document files still fail closed, and blanking the line preserves line
 * numbers for diagnostics.
 */
function stripLeadingDocumentStart(source) {
  const normalized = source.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^---(?:\s*(?:#.*)?)?$/u.test(lines[index])) {
      lines[index] = "";
      return lines.join("\n");
    }
    break;
  }
  return source;
}

/** `parseWorkflow` for a file that may open with a document-start marker. */
function parseWorkflowDocument(source) {
  return parseWorkflow(stripLeadingDocumentStart(source));
}

module.exports = Object.freeze({
  WorkflowYamlError,
  parseWorkflow,
  parseWorkflowDocument,
});
