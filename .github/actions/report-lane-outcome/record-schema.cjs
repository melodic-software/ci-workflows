"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const schema = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "..", "..", "schemas", "lane-outcome.v1.schema.json"),
    "utf8",
  ),
);

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description"]);
const IGNORED = new Set([...ANNOTATIONS, "$defs", "then", "else"]);

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return Number.isInteger(value) ? "integer" : typeof value;
}

const isObject = (value) => typeOf(value) === "object";
const failIf = (failed, error) => (failed ? [error] : []);

const KEYWORDS = {
  type: ({ rule, value, at }) => {
    const actual = typeOf(value);
    const allowed = [rule].flat();
    const isAllowed =
      allowed.includes(actual) || (actual === "integer" && allowed.includes("number"));
    return failIf(!isAllowed, `${at}: type ${actual}`);
  },
  $ref: ({ rule, value, at }) => {
    const name = /^#\/\$defs\/(\w+)$/u.exec(rule)?.[1];
    assert.ok(name && schema.$defs[name], `unsupported $ref ${rule}`);
    return schemaErrors(schema.$defs[name], value, at);
  },
  const: ({ rule, value, at }) => failIf(value !== rule, `${at}: not ${rule}`),
  enum: ({ rule, value, at }) => failIf(!rule.includes(value), `${at}: ${value} not in enum`),
  pattern: ({ rule, value, at }) =>
    failIf(
      typeof value === "string" && !new RegExp(rule, "u").test(value),
      `${at}: ${value} does not match ${rule}`,
    ),
  minimum: ({ rule, value, at }) =>
    failIf(typeof value === "number" && value < rule, `${at}: < ${rule}`),
  maximum: ({ rule, value, at }) =>
    failIf(typeof value === "number" && value > rule, `${at}: > ${rule}`),
  maxItems: ({ rule, value, at }) =>
    failIf(Array.isArray(value) && value.length > rule, `${at}: > ${rule} items`),
  items: ({ rule, value, at }) =>
    Array.isArray(value)
      ? value.flatMap((item, index) => schemaErrors(rule, item, `${at}[${index}]`))
      : [],
  required: ({ rule, value, at }) =>
    isObject(value)
      ? rule.filter((name) => !(name in value)).map((name) => `${at}: missing ${name}`)
      : [],
  additionalProperties: ({ rule }) => {
    assert.equal(rule, true, "only additionalProperties: true is supported");
    return [];
  },
  properties: ({ rule, value, at }) =>
    isObject(value)
      ? Object.entries(rule)
          .filter(([name]) => name in value)
          .flatMap(([name, child]) => schemaErrors(child, value[name], `${at}.${name}`))
      : [],
  if: ({ rule, value, at, node }) => {
    const branch = schemaErrors(rule, value, at).length === 0 ? node.then : node.else;
    return branch ? schemaErrors(branch, value, at) : [];
  },
};

function schemaErrors(node, value, at = "$") {
  return Object.entries(node)
    .filter(([keyword]) => !IGNORED.has(keyword))
    .flatMap(([keyword, rule]) => {
      if (!Object.hasOwn(KEYWORDS, keyword)) {
        throw new Error(`unsupported schema keyword ${keyword} at ${at}`);
      }
      return KEYWORDS[keyword]({ rule, value, at, node });
    });
}

module.exports = { schema, schemaErrors };
