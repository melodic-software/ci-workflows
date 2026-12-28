import fs from "node:fs";

async function verifyWorkBranch(prClient, context, env) {
  const wipSha = String(env.WIP_BRANCH_SHA || "").trim();
  let branchHeadValid = true;
  if (
    wipSha &&
    String(env.PUSH_WORK_RESULT || "").trim() === "skipped" &&
    env.PUSHED === "true" &&
    env.BRANCH &&
    typeof prClient.rest?.git?.getRef === "function"
  ) {
    try {
      const refRes = await prClient.rest.git.getRef({
        ...context.repo,
        ref: `heads/${env.BRANCH}`,
      });
      branchHeadValid = String(refRes?.data?.object?.sha || "").trim() === wipSha;
    } catch (error) {
      if (error?.status === 404) {
        branchHeadValid = false;
      } else {
        throw error;
      }
    }
  }
  return branchHeadValid;
}

export async function publishReadyWork({ prClient, context, env, data, rawSummary }) {
  const branchHeadValid = await verifyWorkBranch(prClient, context, env);
  if (env.PUSHED !== "true" || !env.BRANCH || !branchHeadValid) {
    const status = "needs-human";
    const missingPatchSummary = rawSummary
      ? `Work stage reported ready without an applicable exported patch. ${rawSummary}`
      : "Work stage reported ready without an applicable exported patch";
    const summary = branchHeadValid
      ? missingPatchSummary
      : "Verified WIP branch head changed before PR publication";

    return { status, summary, prNumber: "", issueAction: "none" };
  }
  const bodyFile = env.NORMALIZED_BODY_FILE || "";
  if (!bodyFile || !fs.existsSync(bodyFile)) {
    throw new Error(
      "Normalized PR body file missing; run-automation-core normalize-pr-body must precede publish.",
    );
  }
  const safeBody = fs.readFileSync(bodyFile, "utf8");
  const { ensureOpenPullRequest, sanitizePlainTitle } = await import("#automation-core");
  const { number } = await ensureOpenPullRequest({
    github: prClient,
    repo: context.repo,
    head: env.BRANCH,
    base: env.DEFAULT_BRANCH || "main",
    title:
      sanitizePlainTitle(String(data.pr_title || "")) ||
      `feat: resolve issue #${env.SELECTED_ISSUE}`,
    body: safeBody,
  });

  return {
    status: "ready",
    summary: rawSummary,
    prNumber: String(number),
    issueAction: "pr-opened",
  };
}
