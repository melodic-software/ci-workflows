"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const SWEEP_CHECKPOINT_ARTIFACT_NAME = "factory-sweep-checkpoint";
const SWEEP_CHECKPOINT_STATUSES = new Set([
  "clean",
  "max-turns",
  "failed",
  "opened",
]);
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const STRICT_ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const MAX_RECORDED_AT_LENGTH = 30;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_CHECKPOINT_BYTES = 64 * 1024;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;
// https://docs.github.com/en/rest/commits/commits#get-a-commit
const COMMIT_FILES_PER_PAGE = 100;
const COMMIT_FILES_MAX_PAGES = 3;
const CHECKPOINT_ARTIFACTS_PER_PAGE = 100;
const CHECKPOINT_ARTIFACTS_MAX_PAGES = 10;

const SWEEP_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } } }";

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

function extractFirstJsonFromZip(raw) {
  if (
    raw &&
    typeof raw === "object" &&
    !Buffer.isBuffer(raw) &&
    !(raw instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(raw)
  ) {
    return raw;
  }
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0) return null;
  if (buf[0] === 0x7b) {
    return JSON.parse(buf.toString("utf8"));
  }
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  let fallbackEntry = null;
  let chosenEntry = null;
  for (let idx = 0; idx < cdEntries && pos + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(pos) !== ZIP_CD_SIG) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const entry = { method, compressedSize, uncompressedSize, localOffset };
    if (!fallbackEntry) fallbackEntry = entry;
    if (name.endsWith(".json")) {
      chosenEntry = entry;
      break;
    }
  }
  const target = chosenEntry || fallbackEntry;
  if (
    !target ||
    target.compressedSize > MAX_CHECKPOINT_BYTES ||
    target.uncompressedSize > MAX_CHECKPOINT_BYTES ||
    target.localOffset + 30 > buf.length ||
    buf.readUInt32LE(target.localOffset) !== ZIP_LOCAL_SIG
  ) {
    return null;
  }
  const localNameLen = buf.readUInt16LE(target.localOffset + 26);
  const localExtraLen = buf.readUInt16LE(target.localOffset + 28);
  const dataStart = target.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + target.compressedSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  const decoded =
    target.method === 0
      ? slice
      : target.method === 8
        ? zlib.inflateRawSync(slice, { maxOutputLength: MAX_CHECKPOINT_BYTES })
        : null;
  if (!decoded) return null;
  return JSON.parse(decoded.toString("utf8"));
}

function isTrustedSweepCheckpointArtifact(artifact, baseBranch) {
  if (
    !artifact ||
    artifact.expired ||
    artifact.name !== SWEEP_CHECKPOINT_ARTIFACT_NAME
  ) {
    return false;
  }
  const run = artifact.workflow_run;
  if (!run || typeof run !== "object") return false;
  const repoId = run.repository_id;
  if (
    typeof repoId !== "number" ||
    !Number.isSafeInteger(repoId) ||
    repoId <= 0
  ) {
    return false;
  }
  if (run.head_repository_id !== repoId) return false;
  return String(run.head_branch || "") === baseBranch;
}

function sanitizeRecordedAt(raw, nowMs) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (
    value === "" ||
    value.length > MAX_RECORDED_AT_LENGTH ||
    !STRICT_ISO_UTC_PATTERN.test(value)
  ) {
    return "";
  }
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs) || parsedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return "";
  }
  if (!new Date(parsedMs).toISOString().startsWith(value.slice(0, 19))) {
    return "";
  }
  return value;
}

async function readLatestSweepCheckpoint({
  github,
  context,
  core,
  baseBranch = "main",
  now = () => Date.now(),
}) {
  if (
    typeof github?.rest?.actions?.listArtifactsForRepo !== "function" ||
    typeof github?.rest?.actions?.downloadArtifact !== "function"
  ) {
    return null;
  }
  try {
    let latest;
    for (
      let page = 1;
      !latest && page <= CHECKPOINT_ARTIFACTS_MAX_PAGES;
      page += 1
    ) {
      const listRes = await github.rest.actions.listArtifactsForRepo({
        ...context.repo,
        name: SWEEP_CHECKPOINT_ARTIFACT_NAME,
        per_page: CHECKPOINT_ARTIFACTS_PER_PAGE,
        page,
      });
      const artifacts = listRes?.data?.artifacts || [];
      latest = artifacts
        .filter((a) => isTrustedSweepCheckpointArtifact(a, baseBranch))
        .sort((a, b) => {
          const timeDiff =
            (Date.parse(b.created_at || "") || 0) -
            (Date.parse(a.created_at || "") || 0);
          if (timeDiff !== 0) return timeDiff;
          return Number(b.id || 0) - Number(a.id || 0);
        })[0];
      if (artifacts.length < CHECKPOINT_ARTIFACTS_PER_PAGE) break;
      if (!latest && page === CHECKPOINT_ARTIFACTS_MAX_PAGES) {
        core?.info?.(
          `No trusted ${SWEEP_CHECKPOINT_ARTIFACT_NAME} artifact in the first ${page} pages`,
        );
      }
    }
    if (!latest?.id) return null;
    const dlRes = await github.rest.actions.downloadArtifact({
      ...context.repo,
      artifact_id: latest.id,
      archive_format: "zip",
    });
    const parsed = extractFirstJsonFromZip(dlRes?.data);
    if (!parsed || typeof parsed !== "object") return null;
    const headSha = String(parsed.headSha || "")
      .trim()
      .toLowerCase();
    const status = String(parsed.status || "")
      .trim()
      .toLowerCase();
    if (!SHA_PATTERN.test(headSha) || !SWEEP_CHECKPOINT_STATUSES.has(status)) {
      return null;
    }
    const recordedAt = sanitizeRecordedAt(parsed.recordedAt, now());
    return { headSha, status, recordedAt };
  } catch (err) {
    core?.info?.(
      `Could not read ${SWEEP_CHECKPOINT_ARTIFACT_NAME} artifact: ${err?.message || err}`,
    );
    return null;
  }
}

function pickNewerIso(firstIso, secondIso) {
  const firstMs = firstIso ? Date.parse(firstIso) : Number.NaN;
  const secondMs = secondIso ? Date.parse(secondIso) : Number.NaN;
  if (
    Number.isFinite(secondMs) &&
    (!Number.isFinite(firstMs) || secondMs > firstMs)
  ) {
    return secondIso;
  }
  return firstIso;
}

async function preflightSweepEnablement({
  github,
  context,
  core,
  env = process.env,
}) {
  const configPath = (env.CONFIG_PATH || ".factory.json").replace(/^\.\//u, "");
  const ref = env.BASE_BRANCH || "main";
  let enabled = "false";
  try {
    const res = await github.rest.repos.getContent({
      ...context.repo,
      path: configPath,
      ref,
    });
    if (!Array.isArray(res.data) && typeof res.data?.content === "string") {
      const text = Buffer.from(res.data.content, "base64").toString("utf8");
      const parsed = JSON.parse(text);
      const resolvedEnabled =
        parsed?.routing?.stages?.sweep?.enabled ??
        parsed?.stages?.sweep?.enabled ??
        false;
      enabled = resolvedEnabled === true ? "true" : "false";
    }
  } catch (err) {
    if (err?.status !== 404 && err?.response?.status !== 404) {
      enabled = "true";
    }
  }
  core.setOutput("enabled", enabled);
}

async function measureSweepWindow({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const baseBranch = env.BASE_BRANCH || "main";
  const commits = await github.rest.repos.listCommits({
    ...context.repo,
    sha: baseBranch,
    per_page: 50,
  });
  const headSha = String(commits.data[0]?.sha || "")
    .trim()
    .toLowerCase();
  const windowCommits = [];
  let lastSweepTimestampIso = "";
  for (const item of commits.data) {
    const title = (item.commit?.message || "").split("\n")[0] || "";
    if (/^chore\(sweep\):/u.test(title)) {
      lastSweepTimestampIso =
        item.commit?.committer?.date || item.commit?.author?.date || "";
      break;
    }
    windowCommits.push({ sha: item.sha, title });
  }
  const checkpoint = await readLatestSweepCheckpoint({
    github,
    context,
    core,
    baseBranch,
    now,
  });
  if (checkpoint && checkpoint.status === "clean") {
    const checkpointIdx = commits.data.findIndex(
      (item) =>
        String(item.sha || "")
          .trim()
          .toLowerCase() === checkpoint.headSha,
    );
    if (checkpointIdx >= 0 && checkpointIdx < windowCommits.length) {
      windowCommits.length = checkpointIdx;
    }
    if (checkpoint.recordedAt) {
      lastSweepTimestampIso = pickNewerIso(
        lastSweepTimestampIso,
        checkpoint.recordedAt,
      );
    }
  }
  const changedFiles = new Set();
  let changedFilesTruncated = false;
  for (const entry of windowCommits) {
    for (let page = 1; ; page += 1) {
      const detail = await github.rest.repos.getCommit({
        ...context.repo,
        ref: entry.sha,
        per_page: COMMIT_FILES_PER_PAGE,
        page,
      });
      const files = Array.isArray(detail.data?.files) ? detail.data.files : [];
      for (const file of files) {
        if (typeof file?.filename === "string" && file.filename !== "") {
          changedFiles.add(file.filename);
        }
      }
      if (files.length < COMMIT_FILES_PER_PAGE) break;
      if (page >= COMMIT_FILES_MAX_PAGES) {
        changedFilesTruncated = true;
        break;
      }
    }
  }
  let readyCount = 0;
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await github.graphql(SWEEP_READY_ISSUES_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      cursor,
    });
    const conn = data?.repository?.issues;
    for (const node of conn?.nodes || []) {
      const isReady = (node?.issueFieldValues?.nodes || []).some(
        (f) =>
          String(f?.field?.name || "")
            .trim()
            .toLowerCase() === "work status" &&
          String(f?.name || "")
            .trim()
            .toLowerCase() === "agent-ready",
      );
      if (isReady) readyCount += 1;
    }
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  const openPrs = await github.rest.pulls.list({
    ...context.repo,
    state: "open",
    head: `${context.repo.owner}:chore/sweep-simplify`,
    per_page: 1,
  });
  const hasOpenSweepPr = openPrs.data.length > 0;
  core.setOutput("head-sha", headSha);
  core.setOutput("merges-since-sweep", String(windowCommits.length));
  core.setOutput("open-sweep-pr", String(hasOpenSweepPr));
  core.setOutput("last-sweep-timestamp", lastSweepTimestampIso);
  core.setOutput(
    "context-artifact",
    `factory-sweep-context-${env.RUN_ATTEMPT}`,
  );
  writeJson(
    env.CONTEXT_FILE,
    {
      kind: "sweep-simplify",
      base_branch: env.BASE_BRANCH || "main",
      head_sha: headSha,
      merges_since_sweep: windowCommits.length,
      last_sweep_timestamp: lastSweepTimestampIso,
      ...(checkpoint ? { last_checkpoint: checkpoint } : {}),
      commits: windowCommits,
      changed_files: [...changedFiles].sort(),
      changed_files_truncated: changedFilesTruncated,
    },
    2,
  );
  writeJson(env.CADENCE_FILE, {
    mergesSinceSweep: windowCommits.length,
    lastSweepTimestampIso,
    hasOpenSweepPr,
    headSha,
    lastCheckpoint: checkpoint,
  });
  writeJson(env.CONWIP_FILE, {
    enabled: env.CONWIP_ENABLED === "true",
    readyCount,
    lowWater: Number(env.LOW_WATER || 10),
    highWater: Number(env.HIGH_WATER || 25),
    bypassLabels: JSON.parse(env.BYPASS_LABELS || "[]"),
  });
}

async function openSweepPullRequest({
  github,
  context,
  core,
  env = process.env,
}) {
  let status = "clean";
  let prNumber = "";
  let summary = "No simplifications needed";
  if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      status = String(data.status || "clean");
      summary = String(data.summary || summary);
    }
  }
  if (env.PUSHED === "true" && env.BRANCH) {
    const existing = await github.rest.pulls.list({
      ...context.repo,
      head: `${context.repo.owner}:${env.BRANCH}`,
      state: "open",
    });
    if (existing.data.length > 0) {
      prNumber = String(existing.data[0].number);
    } else {
      const pr = await github.rest.pulls.create({
        ...context.repo,
        title: "chore(sweep): batch simplify recent merges",
        head: env.BRANCH,
        base: env.BASE_BRANCH || "main",
        body: `No related issue: periodic post-merge batch simplification sweep.\n\n## Summary\n\n${summary}\n\n## Fix\n\nApplies behavior-preserving batch simplifications produced by the sweep lane.\n\n## Verification\n\nVerified inside the isolated sweep leg prior to patch export.\n\n## Related\n\nPeriodic sweep triggered by Factory Sweep.\n`,
      });
      prNumber = String(pr.data.number);
    }
    status = "changes-proposed";
  }
  core.setOutput("sweep-status", status);
  core.setOutput("pr-number", prNumber);
}

async function collectBufferedFindings({
  github,
  context,
  core,
  env = process.env,
}) {
  const openIssues = await github.rest.issues.listForRepo({
    ...context.repo,
    state: "open",
    per_page: 100,
  });
  const buffered = openIssues.data.filter(
    (item) =>
      !item.pull_request &&
      item.labels.some((l) => {
        const name = typeof l === "string" ? l : l.name || "";
        return name === "findings-buffer" || name === "admission-deferred";
      }),
  );
  const findings = buffered.map((item) => ({
    id: `issue-${item.number}`,
    ruleId: (
      item.labels
        .map((l) => (typeof l === "string" ? l : l.name || ""))
        .find((n) => n.startsWith("rule:")) || "buffered-smell"
    ).replace(/^rule:/u, ""),
    category: "sweep-buffer",
    path: "repo",
    message: item.title || "",
  }));
  const rawScopePaths = JSON.parse(
    env.SCOPE_MEMORY_PATHS || '[".out-of-scope","SCOPE.md"]',
  );
  const scopeMemoryPaths = Array.isArray(rawScopePaths)
    ? rawScopePaths.filter((p) => typeof p === "string" && p.trim() !== "")
    : [];
  const workspaceRoot = fs.realpathSync(process.cwd());
  const scopeFiles = {};
  for (const rawEntry of scopeMemoryPaths) {
    const candidate = path.resolve(workspaceRoot, rawEntry);
    if (!fs.existsSync(candidate)) continue;
    const realCandidate = fs.realpathSync(candidate);
    const relCandidate = path.relative(workspaceRoot, realCandidate);
    if (
      !relCandidate ||
      relCandidate.startsWith("..") ||
      path.isAbsolute(relCandidate)
    ) {
      continue;
    }
    const stat = fs.statSync(realCandidate);
    if (stat.isFile()) {
      scopeFiles[relCandidate.split(path.sep).join("/")] = fs.readFileSync(
        realCandidate,
        "utf8",
      );
    } else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(realCandidate)) {
        if (!entry.endsWith(".md")) continue;
        const child = fs.realpathSync(path.join(realCandidate, entry));
        const relChild = path.relative(workspaceRoot, child);
        if (!relChild || relChild.startsWith("..") || path.isAbsolute(relChild))
          continue;
        if (fs.statSync(child).isFile()) {
          scopeFiles[relChild.split(path.sep).join("/")] = fs.readFileSync(
            child,
            "utf8",
          );
        }
      }
    }
  }
  writeJson(env.PAYLOAD_FILE, {
    findings,
    threshold: Number(env.THRESHOLD || 3),
    scopeMemoryPaths,
    scopeFiles,
  });
  core.setOutput("buffered-count", String(buffered.length));
}

async function emitSweepProposals({
  github,
  context,
  core,
  env = process.env,
}) {
  const drafts = JSON.parse(env.PROPOSALS_JSON || "[]");
  const parsedCap = Number(env.MAX_PROPOSALS || 5);
  const maxProposals =
    Number.isFinite(parsedCap) && parsedCap > 0
      ? Math.min(5, Math.trunc(parsedCap))
      : 5;
  let opened = 0;
  let deduped = 0;
  if (Array.isArray(drafts) && drafts.length > 0) {
    const openIssues = await github.paginate(github.rest.issues.listForRepo, {
      ...context.repo,
      state: "open",
      per_page: 100,
    });
    for (const draft of drafts) {
      const alreadyOpen = openIssues.some(
        (item) =>
          !item.pull_request &&
          typeof item.body === "string" &&
          item.body.includes(draft.marker),
      );
      if (alreadyOpen) {
        deduped += 1;
        continue;
      }
      if (opened >= maxProposals) break;
      await github.rest.issues.create({
        ...context.repo,
        title: String(
          draft.title || "chore(sweep): root-cause findings proposal",
        ),
        body: String(draft.body || draft.marker),
      });
      opened += 1;
    }
  }
  core.setOutput("proposals-opened", String(opened));
  core.setOutput("proposals-deduped", String(deduped));
}

function stageSweepCheckpoint({
  core,
  env = process.env,
  now = () => new Date().toISOString(),
}) {
  const headSha = String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (
    env.RUN_SIMPLIFY !== "true" ||
    env.SIMPLIFY_RESULT === "skipped" ||
    !SHA_PATTERN.test(headSha) ||
    !env.CHECKPOINT_FILE
  ) {
    core.setOutput("checkpoint-path", "");
    core.setOutput("checkpoint-status", "");
    return null;
  }
  const failureClass = String(env.SIMPLIFY_FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const sweepPr = String(env.SWEEP_PR || "").trim();
  const sweepStatus = String(env.SWEEP_STATUS || "")
    .trim()
    .toLowerCase();
  let status = "clean";
  if (sweepPr !== "" || sweepStatus === "changes-proposed") {
    status = "opened";
  } else if (failureClass === "max-turns") {
    status = "max-turns";
  } else if (
    env.SIMPLIFY_RESULT !== "success" ||
    env.SIMPLIFY_OUTCOME === "failure" ||
    env.PUSH_RESULT === "failure" ||
    env.PUBLISH_RESULT === "failure"
  ) {
    status = "failed";
  }
  const record = {
    headSha,
    status,
    recordedAt: now(),
  };
  writeJson(env.CHECKPOINT_FILE, record, 2);
  core.setOutput("checkpoint-path", env.CHECKPOINT_FILE);
  core.setOutput("checkpoint-status", status);
  return record;
}

const SWEEP_JOB_RESULT_KEYS = Object.freeze({
  "select-sweep-window": "SELECT_RESULT",
  "simplify-batch": "SIMPLIFY_RESULT",
  "push-sweep": "PUSH_RESULT",
  "publish-sweep": "PUBLISH_RESULT",
  "promote-conwip": "PROMOTE_RESULT",
});

function stageSweepSummary({ env = process.env }) {
  const failedJobs = Object.entries(SWEEP_JOB_RESULT_KEYS)
    .filter(([, key]) => !["success", "skipped"].includes(env[key]))
    .map(([job]) => job);
  if (
    env.SIMPLIFY_OUTCOME === "failure" &&
    !failedJobs.includes("simplify-batch")
  ) {
    failedJobs.push("simplify-batch");
  }
  const enabled = env.ENABLED === "true";
  let status = "pass";
  if (failedJobs.length > 0) {
    status = "fail";
  } else if (!enabled) {
    status = "skip";
  }
  const kind = env.SWEEP_KIND || "simplify";
  const merges = env.MERGES || "0";
  const threshold = env.THRESHOLD || "15";
  const failedNote =
    failedJobs.length > 0 ? `; failed: ${failedJobs.join(", ")}` : "";
  const payload = {
    stageId: `factory-sweep (${kind})`,
    status,
    summary: `Merges since sweep: ${merges}/${threshold}${failedNote}`,
    metrics: {
      stageEnabled: enabled,
      mergesSinceSweep: `${merges} (threshold ${threshold})`,
      batchSimplifyTriggered: `${env.SIMPLIFY_RAN || "false"} (status ${env.SWEEP_STATUS || "skipped"}, PR ${env.SWEEP_PR || "none"})`,
      conwipReplenishmentTriggered: `${env.REPLENISH_RAN || "false"} (target batch ${env.TARGET_BATCH || "0"})`,
      findingsBufferCandidates: Number(env.BUFFERED || 0),
    },
  };
  writeJson(env.SUMMARY_PAYLOAD, payload);
  return payload;
}

module.exports = {
  SWEEP_CHECKPOINT_ARTIFACT_NAME,
  collectBufferedFindings,
  emitSweepProposals,
  extractFirstJsonFromZip,
  measureSweepWindow,
  openSweepPullRequest,
  preflightSweepEnablement,
  readLatestSweepCheckpoint,
  stageSweepCheckpoint,
  stageSweepSummary,
};
