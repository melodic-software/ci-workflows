"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { gunzipSync } = require("node:zlib");

const { buildSchema, Kind, parse, validate } = require("graphql");

const SCHEMA = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "schemas",
  "github",
  "schema.docs.graphql.gz",
);
const SOURCE = /\.(?:c?js|mjs|sh|bash|ya?ml|py)$/;
const TEST_FILE = /\.test\.[^/]+$|(?:^|\/)tests\/.+\.py$|(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
const OPENING = /[`'"]\s*(?:query=)?(?:query|mutation|subscription)\b\s*(?:[A-Za-z_]\w*\s*)?[({]/g;
const SHORTHAND = /[`'"]\s*\{/g;
const CALL_SITE =
  /\bgraphql(?:\.paginate)?\(|\brequest\(\s*[`'"](?:POST\s+)?\/graphql\b|\bgh(?:_api|\s+api)\b.*\sgraphql\b/;
const WRAPPER = /\bfunction\s+graphql\(/;
const QUERY_FILE = /\bquery=@/;
const COMMENT = /^\s*(?:#|\/\/|\*)/;
const CONSTANT = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const PY_WORD = /\w+/y;
const PY_PREFIX = /^(?:[rRuUbB]|[fFtT][rR]?|[rR][fFtTbB]|[bB][rR])$/;
const PY_ASSIGNMENT = /[ \t]*=(?!=)[ \t]*/y;
const PY_NUMBER = /(-?\d+(?:\.\d+)?)[ \t]*(?:#.*)?(?:\r?\n|$)/y;
const PY_OPEN_PAREN = /\((?:[ \t\f\v]|(?:#[^\r\n]*)?\r?\n)*/y;
const PY_QUOTE = /[A-Za-z]{0,2}(?:"""|'''|"|')/y;
const PY_END = /[ \t]*(?:#.*)?(?:\r?\n|$)/y;
const PY_CLOSE_PAREN = /(?:[ \t\f\v]|(?:#[^\r\n]*)?\r?\n)*\)[ \t]*(?:#.*)?(?:\r?\n|$)/y;
const PLACEHOLDER = "interpolated";
const OPERATION_FIX =
  "Correct the operation. If GitHub's published schema already allows it, refresh schemas/github/schema.docs.graphql.gz in ci-workflows as .github/actions/check-graphql-operations/action.yml there says. An allowlist row is not a fix.";
const UNREADABLE_FIX =
  "Write each operation that the log lists for this file as one string literal that starts with `query` or `mutation`. Raising the count is not a fix for an operation that can be written that way.";
const ROW_FORMAT =
  "Write the row as `<file> <count> <reason>` or `exclude <path prefix> <reason>`.";
const SELECTION = "__typename";
const OPTION_FLAGS = new Map([
  ["--root", "root"],
  ["--schema", "schema"],
  ["--allowlist", "allowlist"],
]);

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function trackedSources(root, paths) {
  return execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...paths], {
    encoding: "utf8",
    env: GIT_ENV,
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) => SOURCE.test(file) && !TEST_FILE.test(file));
}

function readAllowlist(text) {
  const excluded = new Map();
  const counts = new Map();
  const errors = [];
  text.split("\n").forEach((raw, n) => {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) return;
    const [key, value, ...reason] = line.split(/\s+/);
    if (reason.length === 0) errors.push(`allowlist line ${n + 1}: no reason. ${ROW_FORMAT}`);
    else if (key === "exclude") excluded.set(value, reason.join(" "));
    else if (/^\d+$/.test(value)) counts.set(key, Number(value));
    else errors.push(`allowlist line ${n + 1}: the second field is not a count. ${ROW_FORMAT}`);
  });
  return { excluded, counts, errors };
}

function shellAt(file, text, index) {
  if (/\.(?:sh|bash)$/.test(file)) return true;
  if (!/\.ya?ml$/.test(file)) return false;
  const lines = text.slice(0, index).split("\n");
  const own = lines[lines.length - 1];
  const inline = own.match(/^\s*(?:-\s+)?([\w-]+):/);
  if (inline) return inline[1] === "run";
  const indent = own.match(/^\s*/)[0].length;
  for (let n = lines.length - 2; n >= 0; n -= 1) {
    const key = lines[n].match(/^(\s*)(?:-\s+)?([\w-]+):/);
    if (key && key[1].length < indent) return key[2] === "run";
  }
  return false;
}

function groupLength(text, i, open, close) {
  let depth = 0;
  for (let j = i; j < text.length; j += 1) {
    if (text[j] === open) depth += 1;
    else if (text[j] === close && --depth === 0) return j + 1 - i;
  }
  return text.length - i;
}

function bracketStep(c) {
  if ("([{".includes(c)) return 1;
  return ")]}".includes(c) ? -1 : 0;
}

function substitutionLength(text, i, shell, quote) {
  const next = text[i + 1];
  if (text.startsWith("{{", i + 1)) return 1 + groupLength(text, i + 1, "{", "}");
  if (shell && quote === "'") return 0;
  if (next === "{" && (shell || quote === "`")) {
    return 1 + groupLength(text, i + 1, "{", "}");
  }
  if (!shell) return 0;
  if (next === "(") return 1 + groupLength(text, i + 1, "(", ")");
  const name = /^[A-Za-z_]\w*|^[0-9@#?*!$-]/.exec(text.slice(i + 1, i + 65));
  return name ? 1 + name[0].length : 0;
}

function openBrackets(code) {
  const count = (bracket) => code.split(bracket).length - 1;
  return { parens: count("(") - count(")"), braces: count("{") - count("}") };
}

function placeholder(out, scope, after = "") {
  if ((out.match(/(?<!\\)"/g) ?? []).length % 2 === 1) return PLACEHOLDER;
  const code = out.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const { parens, braces } = openBrackets(code);
  scope.complete = false;
  if (parens > 0) return /[:[=]\s*$/.test(code) ? ` "${PLACEHOLDER}" ` : " ";
  if (braces > 0) {
    if (/^\s*[({]/.test(after)) scope.opaque = true;
    return ` ${SELECTION} `;
  }
  return " ";
}

function resolve(scope, name) {
  if (!scope.constants?.has(name) || scope.resolving.has(name)) return null;
  if (scope.values.has(name)) return scope.values.get(name);
  scope.resolving.add(name);
  const inner = { ...scope, complete: true, opaque: false };
  const read = scope.python ? pythonValue : jsValue;
  const value = read(scope.constants.get(name), inner);
  scope.resolving.delete(name);
  scope.values.set(name, value);
  return value;
}

function jsValue(at, scope) {
  const { text } = scope;
  const number = /^-?\d+(?:\.\d+)?/.exec(text.slice(at, at + 32));
  if (number) {
    const end = /^[ \t]*(?:[;,\n]|$)/.test(text.slice(at + number[0].length));
    return end ? number[0] : null;
  }
  if (!/[`'"]/.test(text[at])) return null;
  const chain = readChain(text, at, scope);
  if (!chain || !scope.complete) return null;
  return /^\s*(?:[;,)}]|$)/.test(text.slice(chain.end)) ? chain.body : null;
}

function matchAt(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function pythonValue(at, scope) {
  const { text } = scope;
  const number = matchAt(PY_NUMBER, text, at);
  if (number) return number[1];
  const paren = matchAt(PY_OPEN_PAREN, text, at);
  const start = at + (paren ? paren[0].length : 0);
  const quote = matchAt(PY_QUOTE, text, start);
  if (!quote) return null;
  const open = start + quote[0].length - 1;
  const literal = scope.literals.get(open);
  if (!literal || literal.continues) return null;
  const chain = readPythonChain(text, open, scope);
  const end = matchAt(paren ? PY_CLOSE_PAREN : PY_END, text, chain.end);
  return scope.complete && end ? chain.body : null;
}

function interpolate(out, expression, scope, after) {
  const value = IDENTIFIER.test(expression) ? resolve(scope, expression) : null;
  return value ?? placeholder(out, scope, after);
}

function substitute(out, expression, scope, after) {
  const inner = scope.shell ? null : /^\$\{([^{].*)\}$/s.exec(expression)?.[1].trim();
  return interpolate(out, inner ?? "", scope, after);
}

function escapedCharacter(text, i) {
  return text[i + 1] === "n" ? "\n" : text[i + 1];
}

function escapeAt(text, i, raw) {
  if (raw) return text.startsWith("'\\''", i) ? { value: "'", length: 4 } : null;
  return text[i] === "\\" ? { value: escapedCharacter(text, i), length: 2 } : null;
}

function readLiteral(text, start, scope, prefix = "") {
  const quote = text[start];
  const raw = quote === "'" && scope.shell;
  let out = prefix;
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    const length = c === "$" ? substitutionLength(text, i, scope.shell, quote) : 0;
    const escaped = escapeAt(text, i, raw);
    if (length > 0) {
      const end = i + length;
      out += substitute(out, text.slice(i, end), scope, text.slice(end, end + 64));
      i = end;
    } else if (escaped) {
      out += escaped.value;
      i += escaped.length;
    } else if (c === quote) {
      return { body: out.slice(prefix.length), end: i + 1 };
    } else {
      out += c;
      i += 1;
    }
  }
  return null;
}

function literalEnd(text, start) {
  return readLiteral(text, start, { shell: false, values: new Map() })?.end ?? text.length;
}

function expressionLength(text, i) {
  let depth = 0;
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (/[`'"]/.test(c)) {
      j = literalEnd(text, j);
      continue;
    }
    if (depth === 0 && /[)\]}+;,]/.test(c)) break;
    depth += bracketStep(c);
    j += 1;
  }
  return j - i;
}

function readChain(text, start, scope) {
  const first = readLiteral(text, start, scope);
  if (!first || scope.shell) return first;
  let body = first.body;
  let i = first.end;
  for (;;) {
    const plus = /^\s*\+(?![+=])\s*/.exec(text.slice(i, i + 256));
    if (!plus) return { body, end: i };
    const j = i + plus[0].length;
    if (/[`'"]/.test(text[j])) {
      const next = readLiteral(text, j, scope, body);
      if (!next) return { body, end: i };
      body += next.body;
      i = next.end;
      continue;
    }
    const length = expressionLength(text, j);
    const expression = text.slice(j, j + length).trim();
    const after = text.slice(j + length, j + length + 64).replace(/^\s*\+\s*[`'"]?/, "");
    body += interpolate(body, expression, scope, after);
    i = j + length;
  }
}

function fieldLength(text, i) {
  let depth = 0;
  for (let j = i; j < text.length; j += 1) {
    const c = text[j];
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, j + 1);
      if (close < 0) break;
      j = close;
    } else if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c) && --depth === 0) return j + 1 - i;
  }
  return text.length - i;
}

function pythonStepLength(text, i, formatted) {
  const c = text[i];
  if (c === "\\") return 2;
  if (!formatted || !/[{}]/.test(c)) return 1;
  if (text[i + 1] === c) return 2;
  return c === "{" ? fieldLength(text, i) : 1;
}

function pythonBodyEnd(text, start, delimiter, formatted) {
  const oneLine = delimiter.length === 1;
  let i = start;
  while (i < text.length && !text.startsWith(delimiter, i)) {
    if (oneLine && text[i] === "\n") break;
    i += pythonStepLength(text, i, formatted);
  }
  return Math.min(i, text.length);
}

function pythonLiteral(text, q, prefix) {
  const quote = text[q];
  const tripled = quote.repeat(3);
  const delimiter = text.startsWith(tripled, q) ? tripled : quote;
  const bodyStart = q + delimiter.length;
  const formatted = /[fFtT]/.test(prefix);
  const bodyEnd = pythonBodyEnd(text, bodyStart, delimiter, formatted);
  return {
    open: bodyStart - 1,
    bodyStart,
    bodyEnd,
    end: text.startsWith(delimiter, bodyEnd) ? bodyEnd + delimiter.length : bodyEnd,
    raw: /[rR]/.test(prefix),
    formatted,
    continues: false,
    next: null,
  };
}

function pythonTokenAt(text, i) {
  const c = text[i];
  if (c === "#") {
    const end = text.indexOf("\n", i);
    return { kind: "space", end: end < 0 ? text.length : end };
  }
  if (text.startsWith("\\\n", i)) return { kind: "space", end: i + 2 };
  if (c === "\n") return { kind: "newline", end: i + 1 };
  if (/\s/.test(c)) return { kind: "space", end: i + 1 };
  const name = matchAt(PY_WORD, text, i)?.[0] ?? "";
  const after = i + name.length;
  if (/["']/.test(text[after]) && (!name || PY_PREFIX.test(name))) {
    const literal = pythonLiteral(text, after, name);
    return { kind: "literal", literal, end: literal.end };
  }
  return { kind: "code", name, end: Math.max(after, i + 1) };
}

function addPythonConstant(constants, text, { name, end }) {
  if (!/^[A-Za-z_]/.test(name) || constants.has(name)) return;
  const assignment = matchAt(PY_ASSIGNMENT, text, end);
  if (assignment) constants.set(name, end + assignment[0].length);
}

function joinLiterals(previous, literal) {
  if (!previous) return;
  previous.next = literal;
  literal.continues = true;
}

function pythonTokens(text) {
  const literals = new Map();
  const constants = new Map();
  let depth = 0;
  let previous = null;
  let lineStart = true;
  let i = 0;
  while (i < text.length) {
    const token = pythonTokenAt(text, i);
    if (token.kind === "newline" && depth === 0) {
      previous = null;
      lineStart = true;
    } else if (token.kind === "literal") {
      literals.set(token.literal.open, token.literal);
      joinLiterals(previous, token.literal);
      previous = token.literal;
      lineStart = false;
    } else if (token.kind === "code") {
      if (lineStart) addPythonConstant(constants, text, token);
      depth = Math.max(0, depth + bracketStep(text[i]));
      previous = null;
      lineStart = false;
    }
    i = token.end;
  }
  return { literals, constants };
}

function readPythonChain(text, open, scope) {
  let literal = scope.literals.get(open);
  if (!literal) return null;
  let body = "";
  for (;;) {
    body += readPythonLiteral(text, literal, scope, body);
    if (!literal.next) return { body, end: literal.end };
    literal = literal.next;
  }
}

function textAfterField(text, { bodyEnd, next }, end) {
  const continuation = next ? text.slice(next.bodyStart, next.bodyEnd) : "";
  return (text.slice(end, bodyEnd) + continuation).slice(0, 64);
}

function readPythonLiteral(text, literal, scope, prefix) {
  let out = prefix;
  let i = literal.bodyStart;
  while (i < literal.bodyEnd) {
    const c = text[i];
    const doubled = literal.formatted && /[{}]/.test(c) && text[i + 1] === c;
    if (c === "\\" && !literal.raw) {
      out += escapedCharacter(text, i);
      i += 2;
    } else if (literal.formatted && c === "{" && !doubled) {
      const end = i + fieldLength(text, i);
      const expression = text.slice(i + 1, end - 1).trim();
      out += interpolate(out, expression, scope, textAfterField(text, literal, end));
      i = end;
    } else {
      out += c;
      i += doubled ? 2 : 1;
    }
  }
  return out.slice(prefix.length);
}

function openings(text, pattern, literals) {
  if (!literals) return [...text.matchAll(pattern)].map((match) => match.index);
  const sticky = new RegExp(pattern.source, "y");
  return [...literals.values()]
    .filter((literal) => !literal.continues)
    .map((literal) => literal.open)
    .filter((open) => matchAt(sticky, text, open));
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

function isShorthand(schema, source) {
  let document;
  try {
    document = parse(source);
  } catch {
    return false;
  }
  const [definition, ...rest] = document.definitions;
  if (rest.length > 0 || definition.kind !== Kind.OPERATION_DEFINITION) {
    return false;
  }
  if (definition.name || definition.loc.startToken.kind !== "{") return false;
  const fields = schema.getQueryType().getFields();
  const { selections } = definition.selectionSet;
  return (
    selections.length > 0 &&
    selections.every((selection) => selection.kind === Kind.FIELD && selection.name.value in fields)
  );
}

function extract(schema, file, text) {
  const operations = [];
  const unsupported = [];
  const js = /\.(?:c?js|mjs)$/.test(file);
  const python = /\.py$/.test(file);
  const tokens = python ? pythonTokens(text) : null;
  const literals = tokens?.literals;
  const constants = tokens?.constants ?? new Map();
  if (js) {
    for (const match of text.matchAll(CONSTANT)) {
      if (!constants.has(match[1])) {
        constants.set(match[1], match.index + match[0].length);
      }
    }
  }
  const values = new Map();
  const read = (index) => {
    const scope = {
      text,
      shell: shellAt(file, text, index),
      python,
      literals,
      constants,
      values,
      resolving: new Set(),
      complete: true,
      opaque: false,
    };
    let chain;
    if (python) chain = readPythonChain(text, index, scope);
    else if (js) chain = readChain(text, index, scope);
    else chain = readLiteral(text, index, scope);
    return (
      chain && {
        source: chain.body.replace(/^\s*query=/, ""),
        partial: !scope.complete,
        opaque: scope.opaque,
      }
    );
  };
  for (const index of openings(text, OPENING, literals)) {
    const literal = read(index);
    if (literal !== null) {
      operations.push({ file, line: lineOf(text, index), ...literal });
    }
  }
  for (const index of openings(text, SHORTHAND, literals)) {
    const literal = read(index);
    if (literal !== null && isShorthand(schema, literal.source)) {
      unsupported.push(
        `${file}:${lineOf(text, index)}: shorthand operation; open it with \`query\``,
      );
    }
  }
  text.split("\n").forEach((line, n) => {
    if (QUERY_FILE.test(line) && !COMMENT.test(line)) {
      unsupported.push(`${file}:${n + 1}: an operation read from a file is not checked`);
    }
  });
  const callSites = text
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .filter((line) => CALL_SITE.test(line) && !COMMENT.test(line) && !WRAPPER.test(line)).length;
  return { operations, unsupported, callSites };
}

const placeholderValue = (node) => node.kind === Kind.STRING && node.value === PLACEHOLDER;

function problems(schema, operation) {
  if (operation.opaque) {
    return { syntax: "an interpolation names a field", errors: [] };
  }
  let document;
  try {
    document = parse(operation.source);
  } catch (error) {
    return { syntax: error.message, errors: [] };
  }
  const errors = validate(schema, document)
    .filter((error) => !error.nodes?.length || !error.nodes.every(placeholderValue))
    .filter(
      (error) =>
        !operation.partial || !/^(?:Variable|Fragment) ".+" is never used/.test(error.message),
    )
    .map((error) => error.message);
  return { syntax: null, errors };
}

function loadSchema(file = SCHEMA) {
  return buildSchema(gunzipSync(fs.readFileSync(file)).toString("utf8"), {
    assumeValid: true,
  });
}

function countFailure(file, have, want) {
  const fix =
    have > want
      ? UNREADABLE_FIX
      : `Set the count in the allowlist row to ${have}${have === 0 ? ", or remove the row" : ""}.`;
  return `${file}: ${have} sites cannot be checked, the allowlist lists ${want}. ${fix}`;
}

function isRegularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function checkFile(schema, root, file) {
  const entry = extract(schema, file, fs.readFileSync(path.join(root, file), "utf8"));
  const checked = entry.operations.map((operation) => ({
    ...operation,
    ...problems(schema, operation),
  }));
  const unparsed = checked.filter((operation) => operation.syntax);
  const gap = Math.max(0, entry.callSites - entry.operations.length);
  return {
    file,
    validated: checked.length - unparsed.length,
    unparsed: unparsed.length,
    unreadable: unparsed.length + entry.unsupported.length + gap,
    diagnostics: [
      ...unparsed.map((operation) => `${file}:${operation.line}: ${operation.syntax}`),
      ...entry.unsupported,
      ...(gap
        ? [`${file}: ${entry.callSites} request sites, ${entry.operations.length} operations`]
        : []),
    ],
    failures: checked.flatMap((operation) =>
      operation.errors.map((message) => `${file}:${operation.line}: ${message} ${OPERATION_FIX}`),
    ),
  };
}

function excludeFailures(excluded, files) {
  return [...excluded]
    .filter(([prefix]) => !files.some((file) => file.startsWith(prefix)))
    .map(
      ([prefix, reason]) =>
        `allowlist excludes ${prefix} (${reason}), which matches no tracked source. Remove the row, or correct the prefix if the files moved.`,
    );
}

function countFailures(reports, counts) {
  const found = new Map(
    reports
      .filter(({ unreadable }) => unreadable > 0)
      .map((report) => [report.file, report.unreadable]),
  );
  return [...new Set([...found.keys(), ...counts.keys()])]
    .map((file) => ({ file, have: found.get(file) ?? 0, want: counts.get(file) ?? 0 }))
    .filter(({ have, want }) => have !== want)
    .map(({ file, have, want }) => countFailure(file, have, want));
}

function check({ root, paths, schema, allowlist = "" }) {
  const listed = readAllowlist(allowlist);
  const all = trackedSources(root, paths);
  const excluded = [...listed.excluded.keys()];
  const reports = all
    .filter((file) => !excluded.some((prefix) => file.startsWith(prefix)))
    .filter((file) => isRegularFile(path.join(root, file)))
    .map((file) => checkFile(schema, root, file));
  const total = (count) => reports.reduce((sum, report) => sum + count(report), 0);
  const validated = total((report) => report.validated);
  const unparsed = total((report) => report.unparsed);
  const senders = reports.filter((report) => report.validated + report.unparsed > 0).length;
  const failures = [
    ...listed.errors,
    ...excludeFailures(listed.excluded, all),
    ...reports.flatMap((report) => report.failures),
    ...countFailures(reports, listed.counts),
  ];
  const diagnostics = [
    ...reports.flatMap((report) => report.diagnostics),
    `${validated} operations validated, ${unparsed} unparsed, across ${senders} files`,
  ];
  // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
  const oneLine = (line) => line.replace(/\r?\n|\r/g, "\\n");
  return {
    failures: failures.map(oneLine),
    diagnostics: diagnostics.map(oneLine),
  };
}

const printLine = (line) => process.stdout.write(`${line}\n`);

function readOptions(argv) {
  const options = { root: ".", schema: SCHEMA, allowlist: "", paths: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const option = OPTION_FLAGS.get(argv[i]);
    if (option) options[option] = argv[++i];
    else options.paths.push(argv[i]);
  }
  if (options.paths.length === 0) options.paths.push(".github");
  return options;
}

function main(argv) {
  const options = readOptions(argv);
  const root = path.resolve(options.root);
  const file = options.allowlist && path.resolve(root, options.allowlist);
  if (file && !isRegularFile(file)) {
    printLine(
      `::error::allowlist ${options.allowlist} is not a regular file. Commit the list at that path as a file, or correct the \`allowlist\` input. A symlink is not a fix.`,
    );
    return 1;
  }
  const allowlist = file ? fs.readFileSync(file, "utf8") : "";
  const { failures, diagnostics } = check({
    root,
    paths: options.paths,
    schema: loadSchema(options.schema),
    allowlist,
  });
  for (const line of diagnostics) printLine(line);
  for (const line of failures) printLine(`::error::${line}`);
  return failures.length > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { check, extract, loadSchema, problems };
