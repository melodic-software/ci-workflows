import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { withBoundedRetry } from "./automation-work-queue.mjs";

const COMPARE_MAX_FILES = 300;
const TIDY_STICKY_MARKER = "<!-- automation-tidy-code -->";

function splitTargets(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

function writeJson(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Collect Loop 3 code-tidying target state across base/head SHAs and open tidy PRs. */
export async function prepareTidyContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const baseSha = String(env.BASE_SHA || "").trim();
  let headSha = String(env.HEAD_SHA || "").trim();
  if (!headSha) {
    const branchRes = await withBoundedRetry(() =>
      github.rest.repos.getBranch({ ...context.repo, branch: baseBranch }),
    );
    headSha = String(branchRes.data?.commit?.sha || "").trim();
  }
  const changedFiles = [];
  if (
    baseSha &&
    headSha &&
    baseSha !== headSha &&
    typeof github.rest?.repos?.compareCommitsWithBasehead === "function"
  ) {
    try {
      const cmp = await withBoundedRetry(() =>
        github.rest.repos.compareCommitsWithBasehead({
          ...context.repo,
          basehead: `${baseSha}...${headSha}`,
          per_page: 100,
        }),
      );
      for (const file of (cmp.data?.files || []).slice(0, COMPARE_MAX_FILES)) {
        if (typeof file?.filename === "string" && file.filename !== "") {
          changedFiles.push(file.filename);
        }
      }
    } catch (error) {
      core?.info?.(
        `Could not compare ${baseSha}...${headSha}; falling back to periodic areas: ${error?.message || error}`,
      );
    }
  }
  const openPrs = await withBoundedRetry(() =>
    github.rest.pulls.list({
      ...context.repo,
      state: "open",
      head: `${context.repo.owner}:chore/tidy-code`,
      per_page: 1,
    }),
  );
  const artifactName = `automation-tidy-context-${env.RUN_ID}-${env.RUN_ATTEMPT}`;
  writeJson(env.PLAN_PAYLOAD_FILE, {
    mode: "plan",
    baseBranch,
    baseSha,
    headSha,
    targets: splitTargets(env.TARGETS),
    scope: String(env.SCOPE || "").trim(),
    changedFiles: [...new Set(changedFiles)].sort(),
    hasOpenTidyPr: openPrs.data.length > 0,
    contextFile: env.CONTEXT_FILE || "",
  });
  core.setOutput("head-sha", headSha);
  core.setOutput("base-branch", baseBranch);
  core.setOutput("target-branch", "chore/tidy-code");
  core.setOutput("artifact-name", artifactName);
}

/** Open/reuse `chore/tidy-code` pull request and post sticky `<!-- automation-tidy-code -->` update. */
export async function publishTidyResult({
  github,
  context,
  core,
  env = process.env,
}) {
  const pushed = env.PUSHED === "true";
  const branch = String(env.TARGET_BRANCH || "chore/tidy-code").trim();
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const body =
    env.PR_BODY_FILE && fs.existsSync(env.PR_BODY_FILE)
      ? fs.readFileSync(env.PR_BODY_FILE, "utf8")
      : "";
  const sticky =
    env.STICKY_COMMENT_FILE && fs.existsSync(env.STICKY_COMMENT_FILE)
      ? fs.readFileSync(env.STICKY_COMMENT_FILE, "utf8")
      : "";

  let prNumber = "";
  if (pushed && branch) {
    const existing = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...context.repo,
        head: `${context.repo.owner}:${branch}`,
        state: "open",
        per_page: 1,
      }),
    );
    if (existing.data.length > 0) {
      prNumber = String(existing.data[0].number);
    } else {
      const created = await withBoundedRetry(() =>
        github.rest.pulls.create({
          ...context.repo,
          title: "chore(tidy): clean up dead code and duplication",
          head: branch,
          base: baseBranch,
          body: body || "No related issue: periodic Loop 3 code tidying.",
        }),
      );
      prNumber = String(created.data.number);
    }
  }
  if (prNumber && sticky) {
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: Number(prNumber),
      per_page: 100,
    });
    const existing = comments
      .filter(
        (c) =>
          typeof c?.body === "string" && c.body.includes(TIDY_STICKY_MARKER),
      )
      .at(-1);
    if (existing?.id) {
      await github.rest.issues.updateComment({
        ...context.repo,
        comment_id: existing.id,
        body: sticky,
      });
    } else {
      await github.rest.issues.createComment({
        ...context.repo,
        issue_number: Number(prNumber),
        body: sticky,
      });
    }
  }
  core.setOutput("pr-number", prNumber);
}
