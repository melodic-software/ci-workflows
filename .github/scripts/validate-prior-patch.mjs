#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { parseGitRawCachedDiff, validateStagedEntries } from "#automation-core/code-hosting";

const rawDiff = fs.readFileSync(0, "utf8");
if (!rawDiff) {
  process.exit(0);
}

const entries = parseGitRawCachedDiff(rawDiff);
const result = validateStagedEntries(entries, {
  enforceRestrictedPaths: true,
  disallowAgentInstructions: true,
  disallowDependencyManifests: true,
});

if (!result.ok) {
  process.stderr.write(`${result.reason}\n`);
  process.exit(2);
}
