"use strict";

const str = (value) => (value === null || value === undefined ? "" : String(value));
const lower = (value) => str(value).toLowerCase();
const functions = {
  contains: (haystack, needle) =>
    Array.isArray(haystack)
      ? haystack.some((item) => lower(item) === lower(needle))
      : lower(haystack).includes(lower(needle)),
  startsWith: (text, prefix) => lower(text).startsWith(lower(prefix)),
  endsWith: (text, suffix) => lower(text).endsWith(lower(suffix)),
  format: (template, ...args) =>
    template.replace(/\{\{|\}\}|\{(\d+)\}/gu, (match, i) =>
      match === "{{" ? "{" : match === "}}" ? "}" : str(args[Number(i)]),
    ),
  fromJSON: (text) => JSON.parse(text),
  toJSON: (value) => JSON.stringify(value ?? null),
  always: () => true,
  cancelled: () => false,
  success: () => true,
  failure: () => false,
};
const CONTEXTS = [
  "github",
  "inputs",
  "job",
  "jobs",
  "matrix",
  "needs",
  "runner",
  "steps",
  "vars",
  "secrets",
  "env",
];
const CONTEXT_PATH = new RegExp(
  String.raw`\b(${CONTEXTS.join("|")})((?:\.[A-Za-z_][\w-]*)+)`,
  "gu",
);

const compiled = new Map();

const evaluate = (expression, contexts) => {
  const body = expression
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/u, "$1")
    .replace(
      CONTEXT_PATH,
      (_, root, rest) =>
        `${root}${rest
          .slice(1)
          .split(".")
          .map((key) => `?.[${JSON.stringify(key)}]`)
          .join("")}`,
    );
  let run = compiled.get(body);
  if (!run) {
    run = new Function(...Object.keys(functions), ...CONTEXTS, `return (${body}) ?? null;`);
    compiled.set(body, run);
  }
  return run(...Object.values(functions), ...CONTEXTS.map((name) => contexts[name]));
};

const evaluateTemplate = (template, contexts) =>
  template.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) => str(evaluate(expression, contexts)));

const readAssignments = (lines) =>
  Object.fromEntries(
    lines.split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );

module.exports = { evaluate, evaluateTemplate, readAssignments };
