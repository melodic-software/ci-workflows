// @ts-check
"use strict";

const {
  MANIFEST_PATTERNS,
  normalizePolicyEcosystem,
} = require("../../scripts/dependabot-policy/dependabot-policy-core.mjs");

/** @import { ChangedFile } from "./types.ts" */

/** @type {Readonly<Record<string, readonly RegExp[]>>} */
const DEPENDENCY_FILES = Object.freeze(
  Object.fromEntries(Object.entries(MANIFEST_PATTERNS).map(([eco, pattern]) => [eco, [pattern]])),
);

/** @param {string} headRef @param {readonly ChangedFile[]} files */
function fileRefusal(headRef, files) {
  /** @type {string} */
  const ecosystem = normalizePolicyEcosystem(headRef.split("/")[1]);
  const allowed = Object.hasOwn(DEPENDENCY_FILES, ecosystem) ? DEPENDENCY_FILES[ecosystem] : [];
  if (files.length === 0) return "it changes no file";
  const other = files.find(
    ({ filename, status }) =>
      status !== "modified" || !allowed?.some((file) => file.test(filename)),
  );
  return other
    ? `${other.filename} is ${other.status}, which a ${ecosystem} update does not do`
    : "";
}

module.exports = { DEPENDENCY_FILES, fileRefusal };
