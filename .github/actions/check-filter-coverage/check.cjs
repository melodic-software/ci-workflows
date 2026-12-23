"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const MATCHER = path.join(__dirname, "../detect-changes/match.sh");
const GROUP_HEADER = /^(?=[^\s#].*:[ \t\r]*$)/mu;
const ONLY_WILDCARDS = /^[*?./]+$/u;
const NAME_NO_PATTERN_SPELLS_OUT = "\u{E000}";

class CoverageError extends Error {}

const input = (name) =>
  (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

const escapeData = (text) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const escapeProperty = (text) =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

function readWorkflow(file) {
  try {
    return parseWorkflow(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new CoverageError(
      `cannot read this workflow: ${error.message}. Fix: correct its YAML, or point the \`workflow\` input at the file that declares the filters.`,
    );
  }
}

function declaredGroups(workflow, group) {
  return Object.entries(workflow?.jobs ?? {}).flatMap(([job, body]) =>
    [body, ...(body?.steps ?? [])]
      .map((caller) => caller?.with?.filters)
      .filter((filters) => typeof filters === "string")
      .flatMap((filters) => filters.split(GROUP_HEADER))
      .filter((block) => block.split("\n", 1)[0].trim() === `${group}:`)
      .map((filters) => ({ job, filters })),
  );
}

function trackedRoots() {
  let listing;
  try {
    listing = execFileSync("git", ["ls-tree", "-z", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new CoverageError(
      `cannot list the tracked files: ${(error.stderr || error.message).trim()}. Fix: run actions/checkout before this step.`,
    );
  }
  return listing
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [metadata, name] = entry.split("\t", 2);
      const isDirectory = metadata.split(" ")[1] === "tree";
      return isDirectory
        ? {
            name,
            pattern: `${name}/**`,
            changedFile: `${name}/${NAME_NO_PATTERN_SPELLS_OUT}`,
            isDirectory,
          }
        : { name, pattern: name, changedFile: name, isDirectory };
    });
}

function groupMatches({ group, filters, changedFile, scratch }) {
  const listPath = path.join(scratch, "files");
  const outputPath = path.join(scratch, "output");
  fs.writeFileSync(listPath, `${changedFile}\n`);
  fs.writeFileSync(outputPath, "");
  const run = spawnSync("bash", [MATCHER], {
    encoding: "utf8",
    env: {
      ...process.env,
      EVENT_NAME: "pull_request",
      FILTERS: filters,
      FILES_LIST_PATH: listPath,
      FILES_LIST_FAILED: "false",
      GITHUB_OUTPUT: outputPath,
    },
  });
  const undecided = /::(?:error|warning)::(.*)/u.exec(run.stdout ?? "");
  if (run.status !== 0 || undecided) {
    const reason = undecided?.[1] ?? run.stderr ?? run.error?.message;
    throw new CoverageError(
      `detect-changes cannot evaluate the \`${group}\` group: ${reason} Fix: correct the patterns of that group.`,
    );
  }
  const results = /^results=(.*)$/mu.exec(fs.readFileSync(outputPath, "utf8"));
  return JSON.parse(results[1])[group] === "true";
}

const withLiteralBrackets = (filters) => filters.replaceAll("[", "\\[");

function uncoveredPatterns({ group, filters, roots }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "filter-coverage-"));
  try {
    return roots
      .filter(
        ({ changedFile, isDirectory }) =>
          !groupMatches({
            group,
            filters: isDirectory ? withLiteralBrackets(filters) : filters,
            changedFile,
            scratch,
          }),
      )
      .map(({ pattern }) => pattern);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function checkCoverage({ workflow, group, documentation }) {
  const blanket = documentation.filter((glob) => ONLY_WILDCARDS.test(glob));
  if (blanket.length > 0) {
    throw new CoverageError(
      `\`documentation-roots\` lists ${blanket.join(", ")}, which exempts paths without naming them. Fix: list each documentation root by name, or by a glob that names a file type such as \`*.md\`.`,
    );
  }
  const roots = trackedRoots();
  const declared = declaredGroups(readWorkflow(workflow), group);
  if (declared.length === 0) {
    throw new CoverageError(
      `no job passes a \`${group}\` group in its \`filters\`. Fix: declare that group, or set the \`group\` and \`workflow\` inputs to the one that gates the tests.`,
    );
  }
  const isDocumentation = ({ name }) =>
    documentation.some((glob) => path.matchesGlob(name, glob));
  const exempt = roots.filter(isDocumentation).map(({ name }) => name);
  const gated = roots.filter((root) => !isDocumentation(root));
  for (const { job, filters } of declared) {
    const uncovered = uncoveredPatterns({ group, filters, roots: gated });
    if (uncovered.length > 0) {
      throw new CoverageError(
        `job \`${job}\`: the \`${group}\` filter group does not cover all of ${uncovered.join(", ")}, so a pull request that changes only such a path can skip the jobs gated on \`${group}\`. Fix: add each pattern to the \`${group}\` group; add its top-level name to \`documentation-roots\` instead only when no test reads it.`,
      );
    }
  }
  console.log(
    `The \`${group}\` filter group covers every top-level path except these documentation roots: ${exempt.join(", ") || "none"}.`,
  );
}

const workflow = input("workflow");
try {
  checkCoverage({
    workflow,
    group: input("group"),
    documentation: input("documentation-roots")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  });
} catch (error) {
  if (!(error instanceof CoverageError)) throw error;
  console.log(
    `::error file=${escapeProperty(workflow)}::check-filter-coverage: ${escapeData(error.message)} Not a fix: removing this check, adding a pattern for only some files of a directory, or listing a path that a test reads as documentation.`,
  );
  process.exitCode = 1;
}
