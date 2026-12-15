import fs from "node:fs";
import path from "node:path";
import process from "node:process";

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

export async function collectBufferedFindings({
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
        return name === "simplify-proposal" || name === "deferred-finding";
      }),
  );
  const findings = buffered.map((item) => ({
    id: `issue-${item.number}`,
    ruleId: (
      item.labels
        .map((l) => (typeof l === "string" ? l : l.name || ""))
        .find((n) => n.startsWith("rule:")) || "buffered-smell"
    ).replace(/^rule:/u, ""),
    category: "simplify-buffer",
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

export async function emitSimplifyProposals({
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
          draft.title || "chore(simplify): root-cause findings proposal",
        ),
        body: String(draft.body || draft.marker),
      });
      opened += 1;
    }
  }
  core.setOutput("proposals-opened", String(opened));
  core.setOutput("proposals-deduped", String(deduped));
}

export async function openSimplifyPullRequest({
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
        title: "chore(simplify): batch simplify recent merges",
        head: env.BRANCH,
        base: env.BASE_BRANCH || "main",
        body: `No related issue: periodic post-merge batch simplification.\n\n## Summary\n\n${summary}\n\n## Fix\n\nApplies behavior-preserving batch simplifications.\n\n## Verification\n\nVerified inside the isolated sandbox prior to patch export.\n\n## Related\n\nPeriodic code simplification.\n`,
      });
      prNumber = String(pr.data.number);
    }
    status = "changes-proposed";
  }
  core.setOutput("simplify-status", status);
  core.setOutput("pr-number", prNumber);
}
