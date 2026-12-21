import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const MERGE_GROUP_REF_RE =
  /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([0-9]+)-[0-9a-f]{40}$/u;
const REFS_ISSUE_RE = /^\s*Refs:\s*#([1-9][0-9]*)\s*$/gmu;

const QUEUE_HOLDS_QUERY = `query($o: String!, $r: String!, $b: String!) {
  repository(owner: $o, name: $r) {
    mergeQueue(branch: $b) {
      entries(first: 100) {
        totalCount
        nodes {
          position
          pullRequest {
            number
            body
            labels(first: 100) {
              totalCount
              nodes {
                name
              }
            }
            author {
              __typename
              ... on Bot {
                databaseId
              }
            }
            closingIssuesReferences(first: 10) {
              totalCount
              nodes {
                number
                repository {
                  nameWithOwner
                }
                labels(first: 100) {
                  totalCount
                  nodes {
                    name
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const ALLOWED_OPTION_KEYS = new Set([
  "automation-app-id",
  "baseline-only-files",
  "block-bot-untrusted-removal",
  "check-linked-issue-trust",
  "check-upstream-entries",
  "kill-switch-active",
  "require-linked-issue-for-app",
  "trusted-actors-file",
  "trusted-human-ids",
  "untrusted-label-pattern",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function parseHoldLabels(raw) {
  return String(raw ?? "")
    .split(/[,\r\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRawOptionsObject(optionsJson) {
  let parsed = {};
  if (optionsJson?.trim()) {
    try {
      parsed = JSON.parse(optionsJson);
    } catch {
      throw new Error("check-queue-holds: options-json must be valid JSON");
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error("check-queue-holds: options-json must be a JSON object");
  }
  const unknown = Object.keys(parsed).filter(
    (k) => !ALLOWED_OPTION_KEYS.has(k),
  );
  if (unknown.length > 0) {
    throw new Error(
      `check-queue-holds: unsupported options-json key(s): ${unknown.join(", ")}`,
    );
  }
  return parsed;
}

function parseOptionalAppId(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const num = Number(raw);
  if (!isPositiveInt(num)) {
    throw new Error(
      `check-queue-holds: automation-app-id must be a positive integer, got '${raw}'`,
    );
  }
  return num;
}

export function parseOptions(optionsJson, holdLabelsRaw) {
  const parsed = parseRawOptionsObject(optionsJson);
  const trustedHumanIds = Array.isArray(parsed["trusted-human-ids"])
    ? parsed["trusted-human-ids"]
    : [];
  if (!trustedHumanIds.every(isPositiveInt)) {
    throw new Error(
      "check-queue-holds: trusted-human-ids must contain only positive integers",
    );
  }
  const baselineOnlyFiles = Array.isArray(parsed["baseline-only-files"])
    ? parsed["baseline-only-files"].map(String)
    : [];
  return {
    holdLabels: parseHoldLabels(holdLabelsRaw),
    checkUpstreamEntries: Boolean(parsed["check-upstream-entries"] ?? true),
    killSwitchActive: Boolean(parsed["kill-switch-active"]),
    automationAppId: parseOptionalAppId(parsed["automation-app-id"]),
    requireLinkedIssueForApp: Boolean(parsed["require-linked-issue-for-app"]),
    baselineOnlyFiles,
    checkLinkedIssueTrust: Boolean(parsed["check-linked-issue-trust"]),
    untrustedLabelPattern: String(
      parsed["untrusted-label-pattern"] ?? "untrusted",
    ).toLowerCase(),
    blockBotUntrustedRemoval: Boolean(
      parsed["block-bot-untrusted-removal"] ?? true,
    ),
    trustedHumanIds,
    trustedActorsFile: String(parsed["trusted-actors-file"] ?? ""),
  };
}

export function parseMergeGroupRef(ref) {
  const match = MERGE_GROUP_REF_RE.exec(String(ref ?? ""));
  if (!match) return null;
  return { branch: match[1], ownPr: Number(match[2]) };
}

export function extractRefsIssues(body) {
  const found = new Set();
  for (const match of String(body ?? "").matchAll(REFS_ISSUE_RE)) {
    found.add(Number(match[1]));
  }
  return [...found];
}

function isValidQueueNode(node) {
  return (
    isPlainObject(node) &&
    isPositiveInt(node.position) &&
    isPlainObject(node.pullRequest) &&
    isPositiveInt(node.pullRequest.number)
  );
}

export function extractQueueScope(queuePayload, ownPr, checkUpstream = true) {
  if (!isPlainObject(queuePayload) || (queuePayload.errors?.length ?? 0) > 0) {
    return null;
  }
  const entries = queuePayload.data?.repository?.mergeQueue?.entries;
  if (!isPlainObject(entries) || !Array.isArray(entries.nodes)) return null;
  if (
    !Number.isInteger(entries.totalCount) ||
    entries.totalCount < 0 ||
    entries.totalCount !== entries.nodes.length ||
    !entries.nodes.every(isValidQueueNode)
  ) {
    return null;
  }
  const ownMatches = entries.nodes.filter(
    (n) => n.pullRequest.number === ownPr,
  );
  if (ownMatches.length !== 1) return null;
  const ownPos = ownMatches[0].position;
  const filtered = checkUpstream
    ? entries.nodes.filter((n) => n.position <= ownPos)
    : ownMatches;
  return {
    ownPos,
    entries: filtered.sort(
      (a, b) =>
        a.position - b.position || a.pullRequest.number - b.pullRequest.number,
    ),
  };
}

function loadTrustedHumans(options) {
  const ids = new Set(options.trustedHumanIds);
  if (options.trustedActorsFile) {
    const doc = JSON.parse(readFileSync(options.trustedActorsFile, "utf8"));
    for (const actor of doc.actors ?? []) {
      if (actor.kind === "human" && isPositiveInt(actor.id)) {
        ids.add(actor.id);
      }
    }
  }
  return ids;
}

function flattenPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  return Array.isArray(pages[0]) ? pages.flat() : pages;
}

function checkBaselineOnly({ gh, repository, prNumber, baselineOnlyFiles }) {
  if (baselineOnlyFiles.length === 0) return false;
  const allowed = new Set(baselineOnlyFiles);
  const pr = gh.rest(`repos/${repository}/pulls/${prNumber}`);
  const files = flattenPages(
    gh.rest(`repos/${repository}/pulls/${prNumber}/files?per_page=100`, {
      paginate: true,
    }),
  );
  if (files.length === 0 || files.length !== pr.changed_files) return false;
  return files.every(
    (f) =>
      allowed.has(f.filename) &&
      (!f.previous_filename || allowed.has(f.previous_filename)),
  );
}

function resolveLinkedIssues({ gh, repository, prObj }) {
  const closing = prObj.closingIssuesReferences;
  if (
    !isPlainObject(closing) ||
    closing.totalCount !== (closing.nodes?.length ?? -1)
  ) {
    throw new Error(`closing issues of #${prObj.number} could not all be read`);
  }
  const repoLower = repository.toLowerCase();
  const issues = [];
  for (const node of closing.nodes) {
    if (
      String(node.repository?.nameWithOwner ?? "").toLowerCase() !== repoLower
    ) {
      continue;
    }
    const labelsOk =
      isPlainObject(node.labels) &&
      node.labels.totalCount === (node.labels.nodes?.length ?? -1);
    issues.push({
      number: node.number,
      labels: labelsOk
        ? node.labels.nodes.map((l) => String(l.name ?? ""))
        : null,
    });
  }
  if (closing.totalCount === 0) {
    for (const num of extractRefsIssues(prObj.body)) {
      const labelObjects = flattenPages(
        gh.rest(`repos/${repository}/issues/${num}/labels?per_page=100`, {
          paginate: true,
        }),
      );
      issues.push({
        number: num,
        labels: labelObjects.map((l) => String(l.name ?? "")),
      });
    }
  }
  return { totalClosing: closing.totalCount, issues };
}

function isUntrustedRemovalEvent({ ev, pattern, trustedHumans, blockBot }) {
  if (ev.event !== "unlabeled") return false;
  const labelName = String(ev.label?.name ?? "").toLowerCase();
  if (!labelName.includes(pattern)) return false;
  const actorType = ev.actor?.type ?? null;
  if (actorType === null) return true;
  if (actorType !== "User") return blockBot;
  if (!trustedHumans.has(ev.actor?.id)) return true;
  return Boolean(ev.performed_via_github_app) && blockBot;
}

function checkHoldLabels(prObj, holdLabels) {
  const labels = prObj.labels;
  if (
    !isPlainObject(labels) ||
    !Array.isArray(labels.nodes) ||
    labels.totalCount !== labels.nodes.length
  ) {
    return {
      fatal: true,
      reasons: [
        `#${prObj.number}: pull request labels could not all be read; refusing fail-closed`,
      ],
    };
  }
  const holdSet = new Set(holdLabels.map((l) => l.toLowerCase()));
  const reasons = labels.nodes
    .map((n) => String(n.name ?? ""))
    .filter((name) => holdSet.has(name.toLowerCase()))
    .map((name) => `#${prObj.number} carries hold label '${name}'`);
  return { fatal: false, reasons };
}

function checkSingleIssueTrust({
  gh,
  repository,
  prNumber,
  issue,
  options,
  trustedHumans,
}) {
  if (issue.labels === null) {
    return `#${prNumber}: labels of linked issue #${issue.number} could not all be read`;
  }
  if (
    issue.labels.some((l) =>
      l.toLowerCase().includes(options.untrustedLabelPattern),
    )
  ) {
    return `#${prNumber}: linked issue #${issue.number} carries an untrusted provenance label`;
  }
  const timeline = flattenPages(
    gh.rest(
      `repos/${repository}/issues/${issue.number}/timeline?per_page=100`,
      { paginate: true },
    ),
  );
  const badRemoval = timeline.some((ev) =>
    isUntrustedRemovalEvent({
      ev,
      pattern: options.untrustedLabelPattern,
      trustedHumans,
      blockBot: options.blockBotUntrustedRemoval,
    }),
  );
  return badRemoval
    ? `#${prNumber}: linked issue #${issue.number} had an untrusted label removed by an untrusted actor`
    : null;
}

function evaluateBotIssuePolicies({
  gh,
  repository,
  prObj,
  options,
  trustedHumans,
  isAutomationApp,
}) {
  const reasons = [];
  if (!options.requireLinkedIssueForApp && !options.checkLinkedIssueTrust) {
    return reasons;
  }
  const prNumber = prObj.number;
  const { totalClosing, issues } = resolveLinkedIssues({
    gh,
    repository,
    prObj,
  });
  if (
    options.requireLinkedIssueForApp &&
    isAutomationApp &&
    (totalClosing > 1 || issues.length !== 1)
  ) {
    const baselineOnly = checkBaselineOnly({
      gh,
      repository,
      prNumber,
      baselineOnlyFiles: options.baselineOnlyFiles,
    });
    if (!baselineOnly) {
      reasons.push(
        `#${prNumber}: automation-authored pull request must link exactly one issue in ${repository}`,
      );
    }
  }
  if (!options.checkLinkedIssueTrust || issues.length === 0) {
    return reasons;
  }
  if (trustedHumans.size === 0) {
    reasons.push(
      `#${prNumber}: linked issue trust check requires at least one trusted human ID`,
    );
    return reasons;
  }
  for (const issue of issues) {
    const reason = checkSingleIssueTrust({
      gh,
      repository,
      prNumber,
      issue,
      options,
      trustedHumans,
    });
    if (reason) reasons.push(reason);
  }
  return reasons;
}

export function evaluateQueuedPr({
  gh,
  repository,
  prObj,
  options,
  trustedHumans,
}) {
  const labelCheck = checkHoldLabels(prObj, options.holdLabels);
  if (labelCheck.fatal) return labelCheck.reasons;
  const reasons = [...labelCheck.reasons];

  const authorType = prObj.author?.__typename;
  if (!authorType) {
    return [
      `#${prObj.number}: pull request author type could not be read; refusing fail-closed`,
    ];
  }
  const isAutomationApp =
    options.automationAppId > 0 &&
    authorType === "Bot" &&
    prObj.author?.databaseId === options.automationAppId;

  if (options.killSwitchActive && isAutomationApp) {
    reasons.push(`#${prObj.number}: automation kill switch is active`);
  }
  if (authorType === "User") return reasons;

  reasons.push(
    ...evaluateBotIssuePolicies({
      gh,
      repository,
      prObj,
      options,
      trustedHumans,
      isAutomationApp,
    }),
  );
  return reasons;
}

function collectQueueFindings({
  gh,
  repository,
  scope,
  ownPr,
  options,
  trustedHumans,
}) {
  const checkedPrs = [];
  const findings = [];
  for (const entry of scope.entries) {
    const prNumber = entry.pullRequest.number;
    checkedPrs.push(prNumber);
    const reasons = evaluateQueuedPr({
      gh,
      repository,
      prObj: entry.pullRequest,
      options,
      trustedHumans,
    });
    const prefix =
      prNumber === ownPr
        ? ""
        : `[merge-queue position ${entry.position}, upstream of #${ownPr} at position ${scope.ownPos}] `;
    for (const reason of reasons) {
      findings.push(`${prefix}${reason}`);
    }
  }
  return { checkedPrs, findings };
}

export function checkQueueHolds({ gh, githubRef, repository, options }) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(repository)) {
    throw new Error(`check-queue-holds: invalid repository '${repository}'`);
  }
  const parsedRef = parseMergeGroupRef(githubRef);
  if (!parsedRef) {
    throw new Error(
      `check-queue-holds: cannot parse pull request number from ref '${githubRef}'`,
    );
  }
  const [owner, repo] = repository.split("/");
  const queueRaw = gh.queryMergeQueue({
    o: owner,
    r: repo,
    b: parsedRef.branch,
  });
  const scope = extractQueueScope(
    queueRaw,
    parsedRef.ownPr,
    options.checkUpstreamEntries,
  );
  if (!scope) {
    throw new Error(
      `check-queue-holds: merge queue of '${parsedRef.branch}' for #${parsedRef.ownPr} could not be validated`,
    );
  }
  const trustedHumans = options.checkLinkedIssueTrust
    ? loadTrustedHumans(options)
    : new Set();
  const { checkedPrs, findings } = collectQueueFindings({
    gh,
    repository,
    scope,
    ownPr: parsedRef.ownPr,
    options,
    trustedHumans,
  });
  return { checkedPrs, held: findings.length > 0, findings };
}

function createGhClient() {
  return {
    rest(endpoint, { paginate = false } = {}) {
      const args = ["api", endpoint];
      if (paginate) args.push("--paginate", "--slurp");
      const out = execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      return JSON.parse(out);
    },
    queryMergeQueue(vars) {
      const args = ["api", "graphql", "-f", `query=${QUEUE_HOLDS_QUERY}`];
      for (const [key, val] of Object.entries(vars)) {
        args.push("-F", `${key}=${val}`);
      }
      const out = execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      return JSON.parse(out);
    },
  };
}

function writeOutputs(outputPath, checkedPrs, held) {
  if (!outputPath) return;
  appendFileSync(
    outputPath,
    `checked-prs=${checkedPrs}\nheld=${held ? "true" : "false"}\n`,
  );
}

export function main(env = process.env, gh = createGhClient()) {
  const outputPath = env.GITHUB_OUTPUT ?? "";
  try {
    const options = parseOptions(
      env.OPTIONS_JSON ?? "{}",
      env.HOLD_LABELS ?? "do-not-merge",
    );
    const result = checkQueueHolds({
      gh,
      githubRef: env.GITHUB_REF ?? "",
      repository: env.GITHUB_REPOSITORY ?? "",
      options,
    });
    const prList = result.checkedPrs.join(",");
    writeOutputs(outputPath, prList, result.held);
    if (result.held) {
      for (const finding of result.findings) {
        process.stderr.write(`::error::${finding}\n`);
      }
      return 1;
    }
    process.stdout.write(
      `Checked merge-queue PR(s) ${prList}: no holds active.\n`,
    );
    return 0;
  } catch (err) {
    writeOutputs(outputPath, "", true);
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`::error::${msg}\n`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(main());
}
