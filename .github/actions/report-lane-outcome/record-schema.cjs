"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const schema = JSON.parse(
  fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "..",
      "schemas",
      "lane-outcome.v1.schema.json",
    ),
    "utf8",
  ),
);

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description"]);
function schemaErrors(node, value, at = "$") {
  const errors = [];
  const typeOf = (v) =>
    v === null
      ? "null"
      : Array.isArray(v)
        ? "array"
        : Number.isInteger(v)
          ? "integer"
          : typeof v;
  for (const [keyword, rule] of Object.entries(node)) {
    if (
      ANNOTATIONS.has(keyword) ||
      keyword === "$defs" ||
      keyword === "then" ||
      keyword === "else"
    ) {
      continue;
    }
    const isObject = typeOf(value) === "object";
    switch (keyword) {
      case "type": {
        const actual = typeOf(value);
        const allowed = [rule].flat();
        if (
          !allowed.includes(actual) &&
          !(actual === "integer" && allowed.includes("number"))
        ) {
          errors.push(`${at}: type ${actual}`);
        }
        break;
      }
      case "$ref": {
        const name = /^#\/\$defs\/(\w+)$/u.exec(rule)?.[1];
        assert.ok(name && schema.$defs[name], `unsupported $ref ${rule}`);
        errors.push(...schemaErrors(schema.$defs[name], value, at));
        break;
      }
      case "const":
        if (value !== rule) errors.push(`${at}: not ${rule}`);
        break;
      case "enum":
        if (!rule.includes(value)) errors.push(`${at}: ${value} not in enum`);
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(rule, "u").test(value)) {
          errors.push(`${at}: ${value} does not match ${rule}`);
        }
        break;
      case "minimum":
        if (typeof value === "number" && value < rule)
          errors.push(`${at}: < ${rule}`);
        break;
      case "maximum":
        if (typeof value === "number" && value > rule)
          errors.push(`${at}: > ${rule}`);
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > rule)
          errors.push(`${at}: > ${rule} items`);
        break;
      case "items":
        if (Array.isArray(value)) {
          value.forEach((item, i) => {
            errors.push(...schemaErrors(rule, item, `${at}[${i}]`));
          });
        }
        break;
      case "required":
        if (isObject) {
          for (const name of rule) {
            if (!(name in value)) errors.push(`${at}: missing ${name}`);
          }
        }
        break;
      case "additionalProperties":
        assert.equal(
          rule,
          true,
          "only additionalProperties: true is supported",
        );
        break;
      case "properties":
        if (isObject) {
          for (const [name, child] of Object.entries(rule)) {
            if (name in value)
              errors.push(...schemaErrors(child, value[name], `${at}.${name}`));
          }
        }
        break;
      case "if": {
        const branch =
          schemaErrors(rule, value, at).length === 0 ? node.then : node.else;
        if (branch) errors.push(...schemaErrors(branch, value, at));
        break;
      }
      default:
        throw new Error(`unsupported schema keyword ${keyword} at ${at}`);
    }
  }
  return errors;
}

module.exports = { schema, schemaErrors };
