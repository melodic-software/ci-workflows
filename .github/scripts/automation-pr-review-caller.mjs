import workflowYaml from "./workflow-yaml.cjs";

const { parseWorkflow } = workflowYaml;

export const DEFAULT_WORKFLOWS_REPOSITORY = "melodic-software/ci-workflows";
export const LOCAL_CALLER_TRUST_PATHS = [
  ".github",
  "packages",
  "vendor",
  "schemas",
  "package.json",
  "package-lock.json",
  ".node-version",
  ".npmrc",
];

const LOCAL_GITHUB_WORKFLOW_RE = /^(?:\.\/|\$\/)\.github\/workflows\/[^\s@]+$/u;
const REPOSITORY_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/u;
const CALLER_RANK = { remote: 0, "local-github": 1, unsafe: 2 };

export function resolveWorkflowsRepository(env = {}) {
  const configured = String(env.WORKFLOWS_REPOSITORY || "").trim();
  if (configured === "") return DEFAULT_WORKFLOWS_REPOSITORY;
  if (!REPOSITORY_SLUG_RE.test(configured)) {
    throw new Error(
      `WORKFLOWS_REPOSITORY must be an owner/repo slug, got ${JSON.stringify(configured)}`,
    );
  }
  return configured;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function buildRemoteTrustedWorkflowPattern(workflowsRepository) {
  return new RegExp(
    `^${escapeRegExp(workflowsRepository)}/\\.github/workflows/[^\\s@]+@[^\\s]+$`,
    "u",
  );
}

function classifyCallerJob(job, remoteTrustedPattern) {
  if (!job || typeof job !== "object" || Array.isArray(job)) return "unsafe";
  if (job.steps !== undefined || typeof job.uses !== "string") return "unsafe";
  const ref = job.uses.trim();
  if (remoteTrustedPattern.test(ref)) return "remote";
  if (LOCAL_GITHUB_WORKFLOW_RE.test(ref)) return "local-github";
  return "unsafe";
}

export function classifyCallerWorkflow(
  callerYaml,
  workflowsRepository = DEFAULT_WORKFLOWS_REPOSITORY,
) {
  let doc;
  try {
    doc = parseWorkflow(callerYaml);
  } catch {
    return "unsafe";
  }
  const jobs = doc?.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) return "unsafe";
  const entries = Object.values(jobs);
  if (entries.length === 0) return "unsafe";
  const remoteTrustedPattern = buildRemoteTrustedWorkflowPattern(workflowsRepository);
  let worst = "remote";
  for (const job of entries) {
    const kind = classifyCallerJob(job, remoteTrustedPattern);
    if (CALLER_RANK[kind] > CALLER_RANK[worst]) worst = kind;
    if (worst === "unsafe") return "unsafe";
  }
  return worst;
}

export function classifyBaseCallers(readCallerAt, mergeBase, baseSha, workflowsRepository) {
  const commitsToInspect = baseSha === mergeBase ? [mergeBase] : [mergeBase, baseSha];
  let worst = "remote";
  for (const commit of commitsToInspect) {
    const caller = readCallerAt(commit);
    if (caller === null) return "unsafe";
    const kind = classifyCallerWorkflow(caller, workflowsRepository);
    if (CALLER_RANK[kind] > CALLER_RANK[worst]) worst = kind;
    if (worst === "unsafe") return "unsafe";
  }
  return worst;
}
