#!/usr/bin/env node

import process from "node:process";
import { text } from "node:stream/consumers";

import { parseGitRawCachedDiff, validateStagedEntries } from "#automation-core/code-hosting";

const rawDiff = await text(process.stdin);
if (!rawDiff) {
  process.exit(0);
}

const entries = parseGitRawCachedDiff(rawDiff);
const result = validateStagedEntries(entries);

if (!result.ok) {
  process.stderr.write(`${result.reason}\n`);
  process.exit(2);
}
