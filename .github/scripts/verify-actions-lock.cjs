"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const LOCKFILE_VERSION = "v0.0.3";
const DEFAULT_LOCKFILE_PATH = ".github/workflows/actions.lock";
const WORKFLOW_KEY_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const SHA_REF = /^[0-9a-f]{40}$/u;
const SHA1_COMMIT = /^sha1-[0-9a-f]{40}$/u;
const YAML_SUBSET_HINT =
  "the offline parser accepts a single leading '---' but rejects YAML anchors, aliases, merge keys, and explicit tags";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strip a single leading YAML document-start marker (`---`, with optional
 * trailing comment/whitespace) before calling `parseWorkflow`, which rejects
 * document markers by design. Any later `---` or `...` stays in place so
 * multi-document files still fail closed, and blanking the line preserves line
 * numbers for diagnostics.
 */
function stripLeadingDocumentStart(source) {
  const normalized = source.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^---(?:\s*(?:#.*)?)?$/u.test(lines[index])) {
      lines[index] = "";
      return lines.join("\n");
    }
    break;
  }
  return source;
}

function parseYamlFile(filePath) {
  return parseWorkflow(
    stripLeadingDocumentStart(fs.readFileSync(filePath, "utf8")),
  );
}

/** Normalize `owner/repo/subpath@ref` to `owner/repo@ref` as `gh actions-lock` keys it. */
function normalizeActionKey(uses) {
  const at = uses.lastIndexOf("@");
  if (at <= 0 || at === uses.length - 1) {
    throw new Error(`external uses ref is missing '@ref': ${uses}`);
  }
  const target = uses.slice(0, at);
  const ref = uses.slice(at + 1);
  const segments = target.split("/");
  if (segments.length < 2 || !segments[0] || !segments[1]) {
    throw new Error(`external uses ref is not owner/repo[@ref]: ${uses}`);
  }
  return {
    key: `${segments[0]}/${segments[1]}@${ref}`,
    repo: `${segments[0]}/${segments[1]}`,
    ref,
  };
}

/** Flatten job or composite steps, recursing into native `parallel:` blocks. */
function flattenSteps(steps) {
  if (!Array.isArray(steps)) return [];
  const flat = [];
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    if (Array.isArray(step.parallel)) {
      flat.push(...flattenSteps(step.parallel));
    } else {
      flat.push(step);
    }
  }
  return flat;
}

/** Resolve a `$/...` composite action metadata file strictly inside `repoRoot`. */
function resolveSelfActionFile(
  repoRoot,
  relativeDir,
  { allowActionYaml = true } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const candidateDir = path.resolve(resolvedRoot, relativeDir);
  if (
    candidateDir !== resolvedRoot &&
    !candidateDir.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    return {
      error: `self-repo action escapes repository root: $/${relativeDir}`,
    };
  }
  const filenames = allowActionYaml
    ? ["action.yml", "action.yaml"]
    : ["action.yml"];
  for (const filename of filenames) {
    const file = path.join(candidateDir, filename);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      return { file };
    }
  }
  return { error: `self-repo action not found: $/${relativeDir}` };
}

/**
 * Collect every external action key referenced by a step list, descending into
 * `$/` self-repo composites and flattening `parallel:` blocks.
 */
function collectExternalActions(
  steps,
  {
    repoRoot,
    sourceFile,
    allowLocalActions = true,
    allowActionYaml = true,
    refs = new Set(),
    visitedComposites = new Set(),
    findings = [],
  },
) {
  for (const step of flattenSteps(steps)) {
    if (!Object.hasOwn(step, "uses")) continue;
    if (typeof step.uses !== "string" || step.uses.trim() === "") {
      findings.push({
        file: sourceFile,
        message: "step has a blank or non-string 'uses:' value",
      });
      continue;
    }
    const uses = step.uses.trim();

    if (uses.startsWith("$/")) {
      const relative = uses.slice(2).replace(/\/+$/u, "");
      if (visitedComposites.has(relative)) continue;
      visitedComposites.add(relative);
      const resolved = resolveSelfActionFile(repoRoot, relative, {
        allowActionYaml,
      });
      if (resolved.error) {
        findings.push({ file: sourceFile, message: resolved.error });
        continue;
      }
      const relativeActionFile = path
        .relative(repoRoot, resolved.file)
        .replaceAll(path.sep, "/");
      let composite;
      try {
        composite = parseYamlFile(resolved.file);
      } catch (error) {
        findings.push({
          file: relativeActionFile,
          message: `composite action referenced by ${sourceFile} could not be parsed: ${error.message} (${YAML_SUBSET_HINT})`,
        });
        continue;
      }
      collectExternalActions(composite?.runs?.steps, {
        repoRoot,
        sourceFile: relativeActionFile,
        allowLocalActions,
        allowActionYaml,
        refs,
        visitedComposites,
        findings,
      });
      continue;
    }

    if (uses.startsWith("./")) {
      if (!allowLocalActions) {
        findings.push({
          file: sourceFile,
          message: `local action ref must use '$/...' instead of './...': ${uses}`,
        });
      }
      // gh actions-lock never follows or locks a ./ action: https://docs.github.com/en/actions/how-tos/secure-your-work/lock-workflow-dependencies
      continue;
    }

    if (uses.startsWith("docker://")) continue;

    try {
      refs.add(normalizeActionKey(uses).key);
    } catch (error) {
      findings.push({ file: sourceFile, message: error.message });
    }
  }
  return refs;
}

/** List `.github/workflows/*.yml` and `*.yaml` relative to `repoRoot`. */
function listWorkflowFiles(repoRoot) {
  const workflowsDir = path.join(repoRoot, ".github", "workflows");
  if (!fs.existsSync(workflowsDir)) return [];
  return fs
    .readdirSync(workflowsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
    .map((entry) => `.github/workflows/${entry.name}`)
    .sort();
}

/** Return `.github/workflows/*.{yml,yaml}` paths that invoke at least one external step action. */
function listEligibleWorkflows(
  repoRoot,
  { allowLocalActions = true, findings = [] } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const eligible = [];
  for (const workflowPath of listWorkflowFiles(resolvedRoot)) {
    let workflow;
    try {
      workflow = parseYamlFile(path.join(resolvedRoot, workflowPath));
    } catch (error) {
      findings.push({
        file: workflowPath,
        message: `workflow could not be parsed while checking actions.lock eligibility: ${error.message} (${YAML_SUBSET_HINT})`,
      });
      continue;
    }
    const refs = new Set();
    const visitedComposites = new Set();
    for (const job of Object.values(workflow?.jobs ?? {})) {
      if (!isPlainObject(job)) continue;
      if (typeof job.uses === "string") continue;
      collectExternalActions(job.steps, {
        repoRoot: resolvedRoot,
        sourceFile: workflowPath,
        allowLocalActions,
        allowActionYaml: true,
        refs,
        visitedComposites,
        findings: [],
      });
    }
    if (refs.size > 0) eligible.push(workflowPath);
  }
  return eligible;
}

/**
 * Verify `.github/workflows/actions.lock` against workflow files on disk.
 *
 * Modes:
 * - Auto-detecting consumer mode (defaults: `requireLockfile: false`,
 *   `requireAllWorkflows: false`, `allowLocalActions: true`): skips with
 *   `status: "skipped"` when the lockfile is absent; when present, verifies
 *   every workflow onboarded in `actions.lock` without requiring un-onboarded
 *   workflows to be locked.
 * - Eligibility-gated mode (`requireLockfile: "when-eligible"`): skips when
 *   no workflow declares step-level external `uses:` references, and fails
 *   when eligible workflows exist without a lockfile.
 * - Strict mode (`requireLockfile: true`, `requireAllWorkflows: true`,
 *   `allowLocalActions: false`): requires the lockfile, requires every
 *   workflow on disk to be onboarded, and rejects `./` local action refs.
 */
function verifyActionsLock({
  repoRoot,
  lockfilePath = DEFAULT_LOCKFILE_PATH,
  requireAllWorkflows = false,
  allowLocalActions = true,
  requireLockfile = false,
}) {
  const resolvedRoot = path.resolve(repoRoot);
  const fullLockfilePath = path.resolve(resolvedRoot, lockfilePath);
  const findings = [];

  if (!fs.existsSync(fullLockfilePath)) {
    if (!requireLockfile) {
      return {
        status: "skipped",
        lockfilePath,
        checkedWorkflows: 0,
        checkedDependencies: 0,
        findings,
        lockfile: null,
      };
    }
    if (requireLockfile === "when-eligible") {
      const eligible = listEligibleWorkflows(resolvedRoot, {
        allowLocalActions,
        findings,
      });
      if (eligible.length === 0 && findings.length === 0) {
        return {
          status: "skipped",
          lockfilePath,
          checkedWorkflows: 0,
          checkedDependencies: 0,
          findings,
          lockfile: null,
        };
      }
      if (eligible.length > 0) {
        findings.push({
          file: lockfilePath,
          message: `${lockfilePath} is missing despite ${eligible.length} eligible workflow(s) (${eligible.join(", ")}); run 'gh actions-lock --no-narrow --no-interactive' to generate it.`,
        });
      }
      return {
        status: "failed",
        lockfilePath,
        checkedWorkflows: 0,
        checkedDependencies: 0,
        findings,
        lockfile: null,
      };
    }
    findings.push({
      file: lockfilePath,
      message: `${lockfilePath} is missing; run 'gh actions-lock --no-narrow --no-interactive' to generate it.`,
    });
    return {
      status: "failed",
      lockfilePath,
      checkedWorkflows: 0,
      checkedDependencies: 0,
      findings,
      lockfile: null,
    };
  }

  let lockfile;
  try {
    lockfile = parseYamlFile(fullLockfilePath);
  } catch (error) {
    findings.push({
      file: lockfilePath,
      message: `actions.lock could not be parsed: ${error.message} (${YAML_SUBSET_HINT})`,
    });
    return {
      status: "failed",
      lockfilePath,
      checkedWorkflows: 0,
      checkedDependencies: 0,
      findings,
      lockfile: null,
    };
  }

  if (!isPlainObject(lockfile)) {
    findings.push({
      file: lockfilePath,
      message: "actions.lock top level must be a YAML mapping.",
    });
    return {
      status: "failed",
      lockfilePath,
      checkedWorkflows: 0,
      checkedDependencies: 0,
      findings,
      lockfile: null,
    };
  }

  if (lockfile.version !== LOCKFILE_VERSION) {
    findings.push({
      file: lockfilePath,
      message: `actions.lock version must be '${LOCKFILE_VERSION}' (got '${String(lockfile.version ?? "")}').`,
    });
  }
  if (!isPlainObject(lockfile.workflows)) {
    findings.push({
      file: lockfilePath,
      message: "actions.lock must contain a workflows mapping.",
    });
  }
  if (!isPlainObject(lockfile.dependencies)) {
    findings.push({
      file: lockfilePath,
      message: "actions.lock must contain a dependencies mapping.",
    });
  }

  if (findings.length > 0) {
    return {
      status: "failed",
      lockfilePath,
      checkedWorkflows: 0,
      checkedDependencies: 0,
      findings,
      lockfile,
    };
  }

  const diskWorkflows = listWorkflowFiles(resolvedRoot);
  const diskSet = new Set(diskWorkflows);
  const lockedWorkflows = Object.keys(lockfile.workflows).sort();
  const lockedSet = new Set(lockedWorkflows);

  if (requireAllWorkflows) {
    for (const workflowPath of diskWorkflows) {
      if (!lockedSet.has(workflowPath)) {
        findings.push({
          file: workflowPath,
          message: `${workflowPath} is missing from ${lockfilePath}; run 'gh actions-lock --no-narrow --no-interactive' to onboard it.`,
        });
      }
    }
  }

  const reachableDeps = new Set();
  let checkedWorkflows = 0;

  for (const workflowPath of lockedWorkflows) {
    if (!WORKFLOW_KEY_PATTERN.test(workflowPath)) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock workflow key '${workflowPath}' is not a valid '.github/workflows/<name>.yml' path.`,
      });
      continue;
    }

    if (!diskSet.has(workflowPath)) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock lists '${workflowPath}', which does not exist on disk; run 'gh actions-lock --no-narrow --no-interactive' to refresh.`,
      });
      continue;
    }

    let workflow;
    try {
      workflow = parseYamlFile(path.join(resolvedRoot, workflowPath));
    } catch (error) {
      findings.push({
        file: workflowPath,
        message: `onboarded workflow could not be parsed: ${error.message} (${YAML_SUBSET_HINT})`,
      });
      continue;
    }

    checkedWorkflows += 1;

    const expected = new Set();
    const visitedComposites = new Set();
    for (const job of Object.values(workflow?.jobs ?? {})) {
      if (!isPlainObject(job)) continue;
      if (typeof job.uses === "string") continue;
      collectExternalActions(job.steps, {
        repoRoot: resolvedRoot,
        sourceFile: workflowPath,
        allowLocalActions,
        allowActionYaml: !requireAllWorkflows,
        refs: expected,
        visitedComposites,
        findings,
      });
    }

    const actualList = lockfile.workflows[workflowPath];
    if (!Array.isArray(actualList)) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock entry for '${workflowPath}' must be a list of action refs.`,
      });
      continue;
    }

    const actualSet = new Set();
    let listMalformed = false;
    for (const item of actualList) {
      if (typeof item !== "string" || item.trim() === "") {
        findings.push({
          file: lockfilePath,
          message: `actions.lock entry for '${workflowPath}' contains a non-string action ref.`,
        });
        listMalformed = true;
        continue;
      }
      if (actualSet.has(item)) {
        findings.push({
          file: lockfilePath,
          message: `actions.lock entry for '${workflowPath}' lists duplicate ref '${item}'.`,
        });
      }
      actualSet.add(item);
      reachableDeps.add(item);
    }

    if (!listMalformed) {
      const missing = [...expected].filter((dep) => !actualSet.has(dep)).sort();
      const extra = [...actualSet].filter((dep) => !expected.has(dep)).sort();
      if (missing.length > 0) {
        findings.push({
          file: workflowPath,
          message: `${lockfilePath} is missing action ref(s) used by ${workflowPath}: ${missing.join(", ")}; run 'gh actions-lock --no-narrow --no-interactive' to update.`,
        });
      }
      if (extra.length > 0) {
        findings.push({
          file: lockfilePath,
          message: `${lockfilePath} lists stale action ref(s) no longer used by ${workflowPath}: ${extra.join(", ")}; run 'gh actions-lock --no-narrow --no-interactive' to update.`,
        });
      }
    }
  }

  const queue = [...reachableDeps];
  const validatedDeps = new Set();
  while (queue.length > 0) {
    const depKey = queue.pop();
    if (validatedDeps.has(depKey)) continue;
    validatedDeps.add(depKey);

    const record = lockfile.dependencies[depKey];
    if (!isPlainObject(record)) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock references '${depKey}' without a dependencies entry; run 'gh actions-lock --no-narrow --no-interactive' to update.`,
      });
      continue;
    }

    const commit = String(record.commit ?? "");
    if (!SHA1_COMMIT.test(commit)) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock entry '${depKey}' must record a sha1-<40-hex> commit (got '${commit}').`,
      });
    }
    if (!Number.isInteger(record.owner_id) || record.owner_id <= 0) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock entry '${depKey}' must record a positive integer owner_id.`,
      });
    }
    if (!Number.isInteger(record.repo_id) || record.repo_id <= 0) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock entry '${depKey}' must record a positive integer repo_id.`,
      });
    }

    let normalized;
    try {
      normalized = normalizeActionKey(depKey);
    } catch (error) {
      findings.push({
        file: lockfilePath,
        message: `actions.lock dependency key '${depKey}' is invalid: ${error.message}`,
      });
    }

    if (normalized) {
      if (normalized.key !== depKey) {
        findings.push({
          file: lockfilePath,
          message: `actions.lock dependency key '${depKey}' must be normalized to '${normalized.key}'.`,
        });
      }
      if (SHA_REF.test(normalized.ref) && commit !== `sha1-${normalized.ref}`) {
        findings.push({
          file: lockfilePath,
          message: `actions.lock commit for '${depKey}' (${commit}) does not match its pinned SHA (sha1-${normalized.ref}); run 'gh actions-lock --no-narrow --no-interactive' to update.`,
        });
      }
    }

    if (record.uses !== undefined) {
      if (!Array.isArray(record.uses)) {
        findings.push({
          file: lockfilePath,
          message: `actions.lock entry '${depKey}' has a non-list 'uses' field.`,
        });
      } else {
        for (const transitive of record.uses) {
          if (typeof transitive !== "string" || transitive.trim() === "") {
            findings.push({
              file: lockfilePath,
              message: `actions.lock entry '${depKey}' contains a non-string transitive 'uses' ref.`,
            });
            continue;
          }
          if (!reachableDeps.has(transitive)) {
            reachableDeps.add(transitive);
            queue.push(transitive);
          }
        }
      }
    }
  }

  const orphans = Object.keys(lockfile.dependencies)
    .filter((dep) => !reachableDeps.has(dep))
    .sort();
  if (orphans.length > 0) {
    findings.push({
      file: lockfilePath,
      message: `actions.lock contains orphaned dependencies not referenced by any onboarded workflow: ${orphans.join(", ")}; run 'gh actions-lock --no-narrow --no-interactive' to prune.`,
    });
  }

  return {
    status: findings.length === 0 ? "ok" : "failed",
    lockfilePath,
    checkedWorkflows,
    checkedDependencies: validatedDeps.size,
    findings,
    lockfile,
  };
}

function escapeData(text) {
  return String(text)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function escapeProperty(text) {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

function formatErrorAnnotation({ file, message }) {
  return `::error file=${escapeProperty(file)}::${escapeData(message)}`;
}

function parseBooleanSetting(raw, name, defaultValue) {
  if (raw === undefined || raw === "") return defaultValue;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be 'true' or 'false' (got '${raw}')`);
}

function parseRequireLockfileSetting(raw, name, defaultValue) {
  if (raw === undefined || raw === "") return defaultValue;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "when-eligible") return "when-eligible";
  throw new Error(
    `${name} must be 'true', 'false', or 'when-eligible' (got '${raw}')`,
  );
}

function firstNonEmpty(primary, fallback) {
  if (typeof primary === "string" && primary.trim() !== "") return primary;
  return fallback;
}

function parseCliOptions(argv, env = process.env) {
  const options = {
    repoRoot: firstNonEmpty(env.INPUT_ROOT, env.VERIFY_ROOT) || process.cwd(),
    lockfilePath:
      firstNonEmpty(env.INPUT_LOCKFILE, env.LOCKFILE_PATH) ||
      DEFAULT_LOCKFILE_PATH,
    requireAllWorkflows: parseBooleanSetting(
      firstNonEmpty(
        env["INPUT_REQUIRE-ALL-WORKFLOWS"],
        env.REQUIRE_ALL_WORKFLOWS,
      ),
      "REQUIRE_ALL_WORKFLOWS",
      false,
    ),
    allowLocalActions: parseBooleanSetting(
      firstNonEmpty(env["INPUT_ALLOW-LOCAL-ACTIONS"], env.ALLOW_LOCAL_ACTIONS),
      "ALLOW_LOCAL_ACTIONS",
      true,
    ),
    requireLockfile: parseRequireLockfileSetting(
      firstNonEmpty(env["INPUT_REQUIRE-LOCKFILE"], env.REQUIRE_LOCKFILE),
      "REQUIRE_LOCKFILE",
      false,
    ),
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      index += 1;
      if (!argv[index]) throw new Error("--root requires a directory path");
      options.repoRoot = argv[index];
    } else if (arg === "--lockfile") {
      index += 1;
      if (!argv[index]) throw new Error("--lockfile requires a relative path");
      options.lockfilePath = argv[index];
    } else if (arg === "--require-all-workflows") {
      options.requireAllWorkflows = true;
    } else if (arg === "--disallow-local-actions") {
      options.allowLocalActions = false;
    } else if (arg === "--require-lockfile") {
      options.requireLockfile = true;
    } else if (arg === "--require-lockfile-when-eligible") {
      options.requireLockfile = "when-eligible";
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseCliOptions(argv, env);
  } catch (error) {
    console.log(`::error::verify-actions-lock: ${escapeData(error.message)}`);
    return 2;
  }

  const result = verifyActionsLock(options);
  if (result.status === "skipped") {
    console.log(
      `actions.lock verification skipped: ${result.lockfilePath} not found.`,
    );
    return 0;
  }

  for (const finding of result.findings) {
    console.log(formatErrorAnnotation(finding));
  }

  if (result.status === "failed") {
    console.log(
      `actions.lock verification failed with ${result.findings.length} finding(s) across ${result.checkedWorkflows} onboarded workflow(s).`,
    );
    return 1;
  }

  console.log(
    `actions.lock verified: ${result.checkedWorkflows} onboarded workflow(s), ${result.checkedDependencies} dependency(ies).`,
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = Object.freeze({
  DEFAULT_LOCKFILE_PATH,
  LOCKFILE_VERSION,
  SHA_REF,
  collectExternalActions,
  flattenSteps,
  formatErrorAnnotation,
  listEligibleWorkflows,
  listWorkflowFiles,
  main,
  normalizeActionKey,
  parseCliOptions,
  verifyActionsLock,
});
