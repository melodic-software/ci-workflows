import fs from "node:fs";
import path from "node:path";

import { type ParsedPreSandboxCommand, parsePreSandboxCommand } from "#automation-core/config";
import { sha256Hex } from "#automation-core/runtime";

export interface SetupScript {
  readonly command: ParsedPreSandboxCommand;
  readonly file: string;
  readonly sha256: string;
}

function assertSafeSegment(segmentPath: string, isScript: boolean, scriptRelPath: string): void {
  const stat = fs.lstatSync(segmentPath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error(`setup.preSandboxCommand target does not exist: ${scriptRelPath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`setup.preSandboxCommand refuses symlink path segment: ${scriptRelPath}`);
  }
  if (isScript && !stat.isFile()) {
    throw new Error(`setup.preSandboxCommand target is not a regular file: ${scriptRelPath}`);
  }
  if (!isScript && !stat.isDirectory()) {
    throw new Error(`setup.preSandboxCommand parent is not a directory: ${scriptRelPath}`);
  }
}

function locateScript(checkout: string, scriptRelPath: string): string {
  const segments = scriptRelPath.split("/");
  return segments.reduce((parent, segment, index) => {
    const segmentPath = path.join(parent, segment);
    assertSafeSegment(segmentPath, index === segments.length - 1, scriptRelPath);
    return segmentPath;
  }, fs.realpathSync(checkout));
}

export function readSetupScript(checkout: string, rawCommand: string): SetupScript {
  const command = parsePreSandboxCommand(rawCommand);
  if (command === null) {
    throw new Error(
      "setup.preSandboxCommand failed validation (must invoke a repo-local script via bash, sh, node, or ./ without shell operators or path traversal)",
    );
  }
  const file = locateScript(checkout, command.scriptRelPath);
  return { command, file, sha256: sha256Hex(fs.readFileSync(file)) };
}
