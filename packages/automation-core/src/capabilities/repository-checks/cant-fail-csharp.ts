/**
 * C# control flow for `cant-fail-scanner.ts`: which assertions always run.
 * Zero filesystem, process, or network imports.
 */

import { maskCsharpLines } from "./cant-fail-csharp-mask.ts";
import {
  assertsOnPath,
  endStatement,
  jumpTarget,
  markAsserts,
  Scope,
  type ScopeKind,
} from "./cant-fail-csharp-scope.ts";

interface Reader {
  readonly root: Scope;
  scope: Scope;
  line: number;
  assertions: number;
  /** The test's own opening brace has been read. */
  inBody: boolean;
  /** The last two characters that aren't white space. */
  previous: string;
  returnLine: number | null;
  /** Labels read so far, which a `goto` jumps back to. */
  readonly labels: Set<string>;
  /** `try` statements read so far. */
  tries: number;
  /** `try` statements whose `finally` asserted in the readings before this one. */
  readonly assertingFinally: ReadonlySet<number>;
  /** `try` statements whose `finally` was read asserting in this reading. */
  readonly finallyAsserted: Set<number>;
  /** First line of each forward `goto` that may leave the test before its first assertion. */
  readonly gotoLines: Map<string, number>;
}

export interface CsharpFlow {
  readonly assertions: number;
  /** Line of a jump that can leave the test before its first assertion. */
  readonly returnLine: number | null;
  readonly alwaysAsserts: boolean;
}

/** Longest statement header worth reading; keeps each check on it cheap. */
const MAX_TEXT = 400;

const HEADERS: readonly (readonly [RegExp, ScopeKind])[] = [
  [/^if ?\(\)$/u, "if"],
  [/^(?:await )?(?:for|foreach|while) ?\(\)$/u, "loop"],
  [/^switch ?\(\)$/u, "switch"],
  [/^(?:catch|when) ?\(\)$/u, "catch"],
  [/^(?:await )?(?:using|lock|fixed) ?\(\)$/u, "block"],
];
const KEYWORD_BLOCK_RE = /^(?:try|finally|checked|unchecked|unsafe)?$/u;
const LOCAL_FUNCTION_RE =
  /^(?!(?:new|return|throw|await|yield|else|case|catch|using|lock|fixed)\b)[^=;]*\S \w+(?:<[^()]*>)? ?\(\)(?: where [^=]*)?$/u;
const LABEL_RE = /^(?:case\b.*|\w+) ?$/u;
const WORD_RE = /(?<!\w)(?:else|delegate|catch|finally)\b/uy;

function closeUnbraced(reader: Reader): void {
  const inner = reader.scope;
  if (inner.parent === null) return;
  reader.scope = inner.parent;
  endStatement(inner.parent, inner);
}

function closeBrace(reader: Reader): void {
  while (!reader.scope.braced) closeUnbraced(reader);
  const inner = reader.scope;
  if (inner.parent === null) return;
  reader.scope = inner.parent;
  if (inner.kind === "finally" && inner.asserts && inner.tryIndex !== null) {
    reader.finallyAsserted.add(inner.tryIndex);
  }
  if (inner.isStatement) endStatement(inner.parent, inner);
}

/** The block a brace opens, as `[kind, isStatement]`. */
function classifyBrace(
  scope: Scope,
  previous: string,
): readonly [ScopeKind, boolean] {
  if (scope.body !== null) return [scope.body, true];
  if (previous === "=>" || scope.isDelegate) return ["fn", false];
  const text = scope.text.trimEnd();
  if (text === "do") return ["loop", true];
  if (text === "catch") return ["catch", true];
  if (text === "try" || text === "finally") return [text, true];
  if (text !== scope.testedHead) {
    scope.testedHead = text;
    scope.isLocalFunction = LOCAL_FUNCTION_RE.test(text);
  }
  if (scope.isLocalFunction) return ["fn", true];
  return ["block", KEYWORD_BLOCK_RE.test(text)];
}

function openBrace(reader: Reader): void {
  const { scope } = reader;
  if (!reader.inBody && scope.parens === 0 && reader.previous !== "=>") {
    reader.inBody = true;
    scope.text = "";
    return;
  }
  const [kind, isStatement] = classifyBrace(scope, reader.previous);
  scope.body = null;
  scope.isDelegate = false;
  const inner = new Scope(kind, scope, reader.assertions, true, isStatement);
  if (kind === "try") {
    inner.tryIndex = reader.tries;
    reader.tries += 1;
  } else if (kind === "catch" || kind === "finally") {
    inner.tryIndex = scope.lastTry;
  }
  inner.exitAsserts =
    kind !== "finally" &&
    inner.tryIndex !== null &&
    reader.assertingFinally.has(inner.tryIndex);
  reader.scope = inner;
}

/** The label of a `goto` to a label not read yet, or undefined for any other statement. */
function forwardGotoLabel(reader: Reader, text: string): string | undefined {
  const label = /^goto (?!case\b|default\b)(\w+)$/u.exec(text)?.[1];
  return label === undefined || reader.labels.has(label) ? undefined : label;
}

/** Reads a semicolon. A `return` that asserts has been counted by now. */
function finishStatement(reader: Reader): void {
  const { scope } = reader;
  const text = scope.text.trimEnd();
  const label = forwardGotoLabel(reader, text);
  const target = jumpTarget(scope, text, label !== undefined);
  if (target !== null && !assertsOnPath(scope, target)) {
    const leavesTest = target === reader.root && reader.assertions === 0;
    if (label === undefined) {
      target.skipped = true;
      if (leavesTest) reader.returnLine ??= scope.line;
    } else {
      target.pendingLabels.add(label);
      if (leavesTest && !reader.gotoLines.has(label)) {
        reader.gotoLines.set(label, scope.line);
      }
    }
  }
  endStatement(scope, null);
}

/** Reads a label: forward `goto`s to it rejoin the flow here. */
function readLabel(reader: Reader, label: string): void {
  reader.labels.add(label);
  reader.gotoLines.delete(label);
  for (
    let scope: Scope | null = reader.scope;
    scope !== null;
    scope = scope.parent
  ) {
    scope.pendingLabels.delete(label);
  }
}

function addText(reader: Reader, ch: string): void {
  const { scope } = reader;
  if (scope.parens > 0 || scope.text.length >= MAX_TEXT) return;
  if (ch === " " && (scope.text === "" || scope.text.endsWith(" "))) return;
  if (scope.text === "") scope.line = reader.line;
  scope.text += ch;
}

/**
 * Closes finished bodies without braces; true when an `else` continues one. A
 * `catch` or `finally` keeps open the body that holds its `try`.
 */
function continuesChain(reader: Reader, word: string | undefined): boolean {
  const isElse = word === "else";
  const continuesTry = word === "catch" || word === "finally";
  while (reader.scope.ended) {
    if (isElse && reader.scope.branchAsserts !== null) break;
    if (continuesTry && reader.scope.lastTry !== null) break;
    closeUnbraced(reader);
  }
  const { scope } = reader;
  scope.ended = false;
  return isElse && scope.branchAsserts !== null;
}

/** Opens the body of an `if` or `else` when it has no braces. */
function openUnbraced(reader: Reader): void {
  const { scope } = reader;
  const { body } = scope;
  if (body === "if" || body === "else") {
    reader.scope = new Scope(body, scope, reader.assertions, false);
  }
  scope.body = null;
}

function closeParenthesis(reader: Reader): void {
  const { scope } = reader;
  scope.parens = Math.max(0, scope.parens - 1);
  if (scope.parens > 0) return;
  addText(reader, ")");
  const header = HEADERS.find(([re]) => re.test(scope.text));
  if (header === undefined) return;
  scope.body = header[1];
  scope.text = "";
}

function readCode(reader: Reader, ch: string): void {
  if (ch !== "{" && reader.scope.body !== null) openUnbraced(reader);
  const { scope } = reader;
  if (ch === "{") openBrace(reader);
  else if (ch === ")") closeParenthesis(reader);
  else if (ch === "(") {
    addText(reader, ch);
    scope.parens += 1;
  } else if (scope.parens === 0 && ch === ";") finishStatement(reader);
  else if (scope.parens === 0 && ch === ":" && LABEL_RE.test(scope.text)) {
    const label = /^(\w+) ?$/u.exec(scope.text)?.[1];
    if (label !== undefined) readLabel(reader, label);
    scope.text = "";
  } else addText(reader, ch);
}

function readLine(
  reader: Reader,
  code: string,
  assertionColumns: ReadonlySet<number>,
): void {
  for (let col = 0; col < code.length; col += 1) {
    const ch = code[col] ?? "";
    if (/\s/u.test(ch)) addText(reader, " ");
    else {
      WORD_RE.lastIndex = col;
      const word = WORD_RE.exec(code)?.[0];
      if (ch === "}") closeBrace(reader);
      else if (continuesChain(reader, word)) {
        reader.scope.body = "else";
        col += 3;
      } else readCode(reader, ch);
      if (word === "delegate") reader.scope.isDelegate = true;
      reader.previous = `${reader.previous}${ch}`.slice(-2);
    }
    if (assertionColumns.has(col)) {
      reader.assertions += 1;
      markAsserts(reader.scope);
    }
  }
}

function earliestLine(lines: readonly number[]): number | null {
  return lines.length === 0 ? null : Math.min(...lines);
}

/**
 * Reads one test method. A `return` in a lambda or local function only skips
 * the rest of that function, and `continue` or `break` the rest of its loop. An
 * `if` chain asserts when it ends in an `else` and every branch asserts. A
 * `finally` runs on every way out of its `try`, so when it asserts, a jump out
 * of the `try` or a `catch` asserts too; the method is read again until no
 * further `finally` is found to assert.
 */
export function readCsharpFlow(
  lines: readonly string[],
  assertionRes: readonly RegExp[],
): CsharpFlow {
  let known: ReadonlySet<number> = new Set();
  let reading = readFlow(lines, assertionRes, known);
  while (reading.finallyAsserted.size > known.size) {
    known = reading.finallyAsserted;
    reading = readFlow(lines, assertionRes, known);
  }
  return reading.flow;
}

function readFlow(
  lines: readonly string[],
  assertionRes: readonly RegExp[],
  assertingFinally: ReadonlySet<number>,
): { readonly flow: CsharpFlow; readonly finallyAsserted: Set<number> } {
  const globalRes = assertionRes.map((re) => new RegExp(re.source, "gu"));
  const root = new Scope("block", null, 0);
  const reader: Reader = {
    root,
    scope: root,
    line: 0,
    assertions: 0,
    inBody: false,
    previous: "",
    returnLine: null,
    labels: new Set(),
    gotoLines: new Map(),
    tries: 0,
    assertingFinally,
    finallyAsserted: new Set(),
  };
  for (const [index, code] of maskCsharpLines(lines).entries()) {
    const raw = lines[index] ?? "";
    const columns = globalRes.flatMap((re) =>
      [...raw.matchAll(re)].map((match) => match.index),
    );
    reader.line = index;
    readLine(reader, code, new Set(columns));
  }
  const flow = {
    assertions: reader.assertions,
    returnLine: earliestLine([
      ...(reader.returnLine === null ? [] : [reader.returnLine]),
      ...reader.gotoLines.values(),
    ]),
    alwaysAsserts: root.asserts,
  };
  return { flow, finallyAsserted: reader.finallyAsserted };
}
