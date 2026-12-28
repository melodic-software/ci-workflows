import { FORMAT_CODE, parseGdformatFindings, parseGdlintFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { describeFormatFix, everyFinding, withoutRepeats } from "./file-findings.mjs";
import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { GDSCRIPT_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";

const PINNED_GDTOOLKIT_VERSION = "4.8.0";
const GDTOOLKIT = { uvPackage: "gdtoolkit", version: PINNED_GDTOOLKIT_VERSION };
export const GDLINT = { ...GDTOOLKIT, binary: "gdlint" };
const GDFORMAT = { ...GDTOOLKIT, binary: "gdformat" };
const GDTOOLKIT_CONFIG_FILES = ["gdlintrc", ".gdlintrc", "gdformatrc", ".gdformatrc"];
const isGdtoolkitConfig = (file) => GDTOOLKIT_CONFIG_FILES.includes(file);
const asPath = (file) => `./${file}`;

function runGdscript(cwd, targets, env) {
  if (targets.length === 0) return [];
  const run = (pin, args, parse) =>
    runScanner({
      tool: "gdscript",
      command: [...resolveUvTool(pin, env), ...args, ...targets.map(asPath)],
      cwd,
      env,
      findingsExitCodes: [1],
      parse,
    });
  const lintFindings = run(GDLINT, ["--format=gitlab"], (output) =>
    parseGdlintFindings(output, cwd),
  );
  const formatFindings = run(GDFORMAT, ["--check"], ({ stdout, stderr }) =>
    parseGdformatFindings(`${stdout}\n${stderr}`, cwd),
  ).map((finding) =>
    finding.code === FORMAT_CODE
      ? describeFormatFix(finding, `gdformat ${shellQuote(asPath(finding.file))}`)
      : finding,
  );
  return [...lintFindings, ...withoutRepeats(formatFindings, lintFindings)];
}

export function checkGdscript(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "gdscript",
    isConfig: isGdtoolkitConfig,
    filePattern: GDSCRIPT_PATTERN,
    heldToBase: everyFinding,
    emptyMessage: "No GDScript files found",
    scanDir: (cwd, targets) => runGdscript(cwd, targets, ctx.env),
  });
}
