"use strict";

const {
  bindingLine,
  judge,
  loadGate,
  scan,
  stripHtml,
  writeRecord,
} = require("../publish-review/publish.cjs");

const CRITERIA = ["cost", "critical-security", "binary-artifact"];
const MAX_REASON = 2000;

function modelHold(env, core) {
  const verdict = judge(env);
  const hold = verdict.ok ? verdict.review.hold : undefined;
  if (!hold || !Array.isArray(hold.criteria)) return null;
  if (hold.criteria.includes("trust-gate"))
    core.info(
      `${env.LANE_ID}: the review returned trust-gate; trust-gate is not a hold.`,
    );
  const criteria = hold.criteria.filter(
    (c) => CRITERIA.includes(c) && c !== "binary-artifact",
  );
  if (criteria.length === 0) return null;
  return {
    criteria,
    reason: typeof hold.reason === "string" ? hold.reason : "",
  };
}

const SHOWN = 10;
function binaryHold(env) {
  const count = String(env.OPAQUE ?? "");
  if (count === "none") return null;
  const counted = /^[1-9][0-9]{0,5}$/u.test(count);
  const succeeded = String(env.LEG_RESULTS ?? "")
    .split(",")
    .includes("success");
  if (!counted && (env.HELD || (!succeeded && !judge(env).ok))) return null;
  const rows = counted
    ? String(env.OPAQUE_FILES ?? "")
        .split("\n")
        .filter(Boolean)
        .map((row) => row.split("\t"))
        .filter(
          (r) =>
            r.length === 3 &&
            /^(?:[0-9a-f]{64}|unread)$/u.test(r[1]) &&
            /^[A-Za-z0-9 .-]{1,40}$/u.test(r[2]),
        )
    : [];
  const total = Number(count);
  if (rows.length === 0 || rows.length !== Math.min(total, SHOWN))
    return {
      reason:
        "The job could not name the changed executables and archives, so it holds the pull request as if one changed. A person reviews the pull request's binary files.",
    };
  const named = rows.map(([name, sum, why]) =>
    /^[A-Za-z0-9._/@+ -]{1,300}$/u.test(name)
      ? `- \`${name}\` (${why}, sha256 ${sum})`
      : `- a file with an unusual path (${why}, sha256 ${sum})`,
  );
  return {
    reason: [
      `${total} changed file(s) are executables or archives no review reads, and the base branch's binary allowlist does not list them. A person reviews each file. To allow one, a separate pull request adds its \`<sha256>  <path>\` line to the allowlist file on the base branch; this branch then updates from the base.`,
      ...named,
      ...(total > SHOWN ? [`- and ${total - SHOWN} more`] : []),
    ].join("\n"),
  };
}

const DECISION_LINE = /^\*\*Decision recorded\.\*\*[ \t]+Cost:/u;
const DECISION_QUOTE =
  /(?<![A-Za-z0-9_])verbatim:[ \t]*"[^"\n]*[^" \t\r\n][^"\n]*"/u;
const DECISION_GAPS = {
  quote: 'the owner\'s words quoted verbatim (verbatim: "<his words>")',
};
function decisionGaps(body) {
  const text = String(body ?? "").replace(HTML_COMMENT, "");
  return [...(DECISION_QUOTE.test(text) ? [] : [DECISION_GAPS.quote])];
}
const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { createdAt body closingIssuesReferences(first: 2) { totalCount nodes { number repository { nameWithOwner } } } }
  }
}`;
const EDITED_QUERY =
  "query($id: ID!) { node(id: $id) { ... on IssueComment { lastEditedAt } } }";
async function editState(github, c) {
  try {
    const node = (await github.graphql(EDITED_QUERY, { id: String(c.node_id) }))
      ?.node;
    if (!node || !("lastEditedAt" in node)) return "unknown";
    return node.lastEditedAt === null ? "unedited" : "edited";
  } catch {
    return "unknown";
  }
}

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
function refsIssue(body) {
  const numbers = new Set();
  let fence = "";
  for (const line of String(body ?? "")
    .replace(HTML_COMMENT, "")
    .split(/\r\n|\r|\n/u)) {
    const marker = FENCE.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        line.slice(marker[0].length).replace(/[ \t]/gu, "") === ""
      )
        fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (!/^[Rr][Ee][Ff][Ss]:/u.test(line)) continue;
    const plain = /^Refs:[ \t]*#([1-9][0-9]{0,8})[ \t]*$/u.exec(line);
    if (!plain) return null;
    numbers.add(Number(plain[1]));
  }
  return numbers.size === 1 ? [...numbers][0] : null;
}

function linkedIssue(pull, owner, repo) {
  const closing = pull?.closingIssuesReferences;
  if (closing?.totalCount === 1 && closing.nodes?.length === 1) {
    const node = closing.nodes[0];
    return String(node?.repository?.nameWithOwner).toLowerCase() ===
      `${owner}/${repo}`.toLowerCase() && Number.isInteger(node?.number)
      ? { number: node.number }
      : null;
  }
  if (closing?.totalCount !== 0) return null;
  const refs = refsIssue(pull.body);
  return refs === null ? null : { number: refs, refs: true };
}

const namesPull = (text, number) =>
  new RegExp(`(?:^|[^A-Za-z0-9_#&/.-])#${number}(?:[^0-9]|$)`, "u").test(
    String(text ?? ""),
  );

async function costDecided(github, owner, repo, number, env, prComments) {
  const trusted = new Set(
    String(env.TRUSTED_AUTHOR_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^[1-9][0-9]*$/u.test(id))
      .map(Number),
  );
  if (trusted.size === 0) return null;
  const candidate = (c) =>
    c?.user?.type === "User" &&
    c.performed_via_github_app == null &&
    trusted.has(c.user.id) &&
    DECISION_LINE.test(String(c.body ?? "").trimStart());
  const newest = async (list) => {
    for (const c of list
      .filter(candidate)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)))
      if ((await editState(github, c)) === "unedited") return c;
    return null;
  };
  const own = await newest(prComments);
  if (own) return own;
  try {
    const pull = (
      await github.graphql(PULL_QUERY, { owner, name: repo, number })
    )?.repository?.pullRequest;
    const issue = linkedIssue(pull, owner, repo);
    if (!issue) return null;
    if (issue.refs) {
      const read = (
        await github.rest.issues.get({
          owner,
          repo,
          issue_number: issue.number,
        })
      ).data;
      if (read?.number !== issue.number || read.pull_request != null)
        return null;
    }
    const opened = Date.parse(pull.createdAt);
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: issue.number,
      per_page: 100,
    });
    return await newest(
      comments.filter(
        (c) => Date.parse(c.created_at) > opened && namesPull(c.body, number),
      ),
    );
  } catch {}
  return null;
}

// GitHub's compare lists at most 300 files
// (https://docs.github.com/en/rest/commits/commits#compare-two-commits).
const MAX_COMPARE_FILES = 300;
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/u;
const SHA = /^[0-9a-f]{40}$/u;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/u;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/u;

const LANE_FILES = new Map([
  [".github/workflows/pr-review-hosted-lane.yml", "PR Review Hosted Lane"],
  [
    ".github/workflows/pr-review-security-hosted-lane.yml",
    "PR Review Security Hosted Lane",
  ],
]);
// A run listing with an event, branch or created filter returns at most
// 1,000 runs (https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow).
const MAX_LISTED_RUNS = 1000;
const MAX_LISTING_REQUESTS = 200;
const stamp = (ms) => new Date(ms).toISOString().replace(/\.[0-9]{3}Z$/u, "Z");

async function createdRuns(github, params, from, to) {
  const runs = new Map();
  const ranges = [[from, to]];
  let requests = 0;
  const over = {
    why: `this lane's runs take more than ${MAX_LISTING_REQUESTS} requests to list`,
  };
  while (ranges.length > 0) {
    const [a, b] = ranges.pop();
    const created = `${stamp(a)}..${stamp(b)}`;
    if (++requests > MAX_LISTING_REQUESTS) return over;
    const total = (
      await github.rest.actions.listWorkflowRuns({
        ...params,
        created,
        per_page: 1,
      })
    ).data?.total_count;
    if (!Number.isInteger(total) || total < 0)
      throw new Error("a run count is not a number");
    if (total >= MAX_LISTED_RUNS) {
      if (b - a < 1000)
        return {
          why: `this lane started ${MAX_LISTED_RUNS} runs within one second`,
        };
      const mid = a + Math.floor((b - a) / 2000) * 1000;
      ranges.push([mid + 1000, b], [a, mid]);
      continue;
    }
    if (total === 0) continue;
    requests += Math.ceil(total / 100);
    if (requests > MAX_LISTING_REQUESTS) return over;
    const list = await github.paginate(github.rest.actions.listWorkflowRuns, {
      ...params,
      created,
      per_page: 100,
    });
    if (!Array.isArray(list) || list.length >= MAX_LISTED_RUNS)
      return { why: `this lane's run listing reaches ${MAX_LISTED_RUNS} runs` };
    for (const r of list) {
      if (!Number.isInteger(r?.id))
        throw new Error("a run of this lane has no id");
      runs.set(r.id, r);
    }
  }
  return { runs: [...runs.values()] };
}

const laneRecord = (r, path, self) =>
  LANE_FILES.has(path) &&
  r?.event === "workflow_run" &&
  r.head_branch === "main" &&
  r.path === path &&
  String(r.head_repository?.full_name).toLowerCase() === self;

function laneRunName(r, path) {
  const name = LANE_FILES.get(path);
  const title = String(r?.display_title ?? "");
  const m =
    name !== undefined && title.startsWith(`${name} `)
      ? /^#([1-9][0-9]{0,8}) ([0-9a-f]{40})$/u.exec(
          title.slice(name.length + 1),
        )
      : null;
  return m ? { pr: Number(m[1]), head: m[2] } : null;
}

async function laneRuns(github, owner, repo, self, env, current, decidedAt) {
  const workflow = String(current.path ?? "");
  const named = laneRecord(current, workflow, self)
    ? laneRunName(current, workflow)
    : null;
  if (!named || !Number.isInteger(current.workflow_id))
    return {
      why: "this run is not a bound workflow_run lane run of this repository",
    };
  if (named.pr !== Number(env.PR_NUMBER) || named.head !== env.HEAD_SHA)
    return { why: "this lane run names another pull request or head" };
  const pull = (
    await github.rest.pulls.get({ owner, repo, pull_number: named.pr })
  ).data;
  const branch = String(pull?.head?.ref ?? "");
  if (
    pull?.number !== named.pr ||
    String(pull.head?.repo?.full_name).toLowerCase() !== self ||
    !BRANCH.test(branch)
  )
    return {
      why: "the pull request's head is not a usable branch of this repository",
    };
  const pulls = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    state: "all",
    head: `${owner}:${branch}`,
    per_page: 100,
  });
  if (
    !Array.isArray(pulls) ||
    !pulls.every(
      (p) =>
        Number.isInteger(p?.number) &&
        p.head?.ref === branch &&
        String(p.head.repo?.full_name).toLowerCase() === self &&
        STAMP.test(String(p.created_at)),
    ) ||
    !pulls.some((p) => p.number === named.pr)
  )
    return { why: "the pull requests from the head branch are unreadable" };
  if (!STAMP.test(String(decidedAt)))
    return { why: "the decision has no time" };
  const numbers = new Set(pulls.map((p) => p.number));
  const opened = Math.min(...pulls.map((p) => Date.parse(p.created_at)));
  const listed = await createdRuns(
    github,
    {
      owner,
      repo,
      workflow_id: current.workflow_id,
      event: "workflow_run",
      branch: "main",
    },
    Math.min(opened, Date.parse(decidedAt)),
    Date.parse(decidedAt),
  );
  if (listed.why) return listed;
  const { runs } = listed;
  const headOf = (run) => {
    if (!laneRecord(run, workflow, self)) return undefined;
    const n = laneRunName(run, workflow);
    if (!n) return "";
    return numbers.has(n.pr) ? n.head : undefined;
  };
  return { branch, workflow, runs, headOf };
}

function costNotices(annotations, lane, head, at) {
  const line = new RegExp(
    `^claude-lane-hold lane=${lane} sha=([0-9a-f]{40}) criteria=([a-z,-]+) label=`,
    "u",
  );
  return (Array.isArray(annotations) ? annotations : []).flatMap((a) => {
    const m =
      a?.annotation_level === "notice"
        ? line.exec(String(a.message ?? ""))
        : null;
    return m && m[1] === head && m[2].split(",").includes("cost")
      ? [{ sha: m[1], at }]
      : [];
  });
}

function decidedHead(notices, cutoff) {
  const before = notices.filter((n) => Date.parse(n.at) < cutoff);
  const newest = Math.max(...before.map((n) => Date.parse(n.at)));
  const heads = new Set(
    before.filter((n) => Date.parse(n.at) === newest).map((n) => n.sha),
  );
  return heads.size === 1 ? [...heads][0] : heads.size === 0 ? null : undefined;
}

// Repository activity pages by cursor: `after` takes the cursor the Link header gives:
// https://docs.github.com/en/rest/repos/repos#list-repository-activities
const MAX_ACTIVITY_PAGES = 20;
const ACTIVITY_PAGE = 100;
const NEXT_LINK = /<([^>]+)>;\s*rel="next"/u;

async function branchActivity(github, owner, repo, branch, decided, cutoff) {
  const activity = [];
  let after;
  for (let pages = 0; ; pages += 1) {
    if (pages === MAX_ACTIVITY_PAGES)
      return {
        why: `the branch's push history runs past ${MAX_ACTIVITY_PAGES} pages`,
      };
    const { data, headers } = await github.request(
      "GET /repos/{owner}/{repo}/activity",
      {
        owner,
        repo,
        ref: `refs/heads/${branch}`,
        direction: "desc",
        per_page: ACTIVITY_PAGE,
        ...(after === undefined ? {} : { after }),
      },
    );
    if (!Array.isArray(data)) throw new Error("an activity page is not a list");
    activity.push(...data);
    const last = Math.max(
      ...activity
        .filter((m) => m?.after === decided && Date.parse(m.timestamp) < cutoff)
        .map((m) => Date.parse(m.timestamp)),
    );
    if (data.some((m) => Date.parse(m?.timestamp) < last)) return { activity };
    const next = NEXT_LINK.exec(String(headers?.link ?? ""));
    if (!next) {
      if (data.length < ACTIVITY_PAGE) return { activity };
      return {
        why: "the branch's activity page is full but carries no next cursor",
      };
    }
    after = new URL(next[1]).searchParams.get("after");
    if (!after) throw new Error("the next activity page has no cursor");
  }
}

function unranHead(activity, ran, decided, cutoff) {
  if (!Array.isArray(activity))
    return "the branch's push history is unreadable";
  const moves = [];
  for (const move of activity) {
    const after = String(move?.after ?? "");
    if (!SHA.test(after) || /^0{40}$/u.test(after)) continue;
    const made = Date.parse(move.timestamp);
    if (!Number.isFinite(made))
      return "the branch's push history is unreadable";
    moves.push({ after, made });
  }
  const before = moves.filter((m) => m.made < cutoff);
  const last = Math.max(
    ...before.filter((m) => m.after === decided).map((m) => m.made),
  );
  if (!Number.isFinite(last))
    return `the branch shows no push of ${decided} before the decision`;
  const gap = before.find(
    (m) => m.after !== decided && m.made >= last && !ran.includes(m.after),
  );
  return gap
    ? `${gap.after} was pushed after the decided head with no run of this lane before the decision`
    : null;
}

async function carryDecision(github, owner, repo, env, runId, decision) {
  const cutoff = Date.parse(decision.created_at);
  if (!Number.isFinite(cutoff))
    return { carry: false, why: "the decision has no time" };
  const base = String(env.BASE_REF ?? "");
  if (!BRANCH.test(base))
    return { carry: false, why: "the base branch name is not usable" };
  const statusJobs = [String(env.STATUS_JOB ?? "")];
  const legacy = String(env.STATUS_JOB_LEGACY ?? "");
  if (legacy !== "") statusJobs.push(...legacy.split(","));
  if (!statusJobs.every((n) => /^[A-Za-z0-9._ -]{1,100}$/u.test(n)))
    return { carry: false, why: "the status job name is not usable" };
  const self = `${owner}/${repo}`.toLowerCase();
  const current = (
    await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId })
  ).data;
  let scope;
  if (current?.event === "workflow_run") {
    scope = await laneRuns(
      github,
      owner,
      repo,
      self,
      env,
      current,
      decision.created_at,
    );
    if (scope.why) return { carry: false, why: scope.why };
  } else {
    if (
      current?.event !== "pull_request" ||
      String(current.head_repository?.full_name).toLowerCase() !== self
    )
      return {
        carry: false,
        why: "this run is not a pull_request run of this repository",
      };
    const branch = String(current.head_branch ?? "");
    const workflow = String(current.path ?? "");
    if (
      !BRANCH.test(branch) ||
      !WORKFLOW_PATH.test(workflow) ||
      !Number.isInteger(current.workflow_id)
    )
      return {
        carry: false,
        why: "this run's workflow or branch is not usable",
      };
    const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
      owner,
      repo,
      workflow_id: current.workflow_id,
      event: "pull_request",
      branch,
      per_page: 100,
    });
    const headOf = (run) =>
      String(run?.head_repository?.full_name).toLowerCase() === self
        ? String(run.head_sha ?? "")
        : undefined;
    scope = { branch, workflow, runs, headOf };
  }
  const { branch, workflow, runs, headOf } = scope;

  const compared = new Map();
  const compare = async (sha) => {
    if (!compared.has(sha))
      compared.set(
        sha,
        (
          await github.rest.repos.compareCommitsWithBasehead({
            owner,
            repo,
            basehead: `${base}...${sha}`,
          })
        ).data?.files,
      );
    return compared.get(sha);
  };
  const byName = (list) => {
    if (!Array.isArray(list) || list.length >= MAX_COMPARE_FILES) return null;
    const names = new Map();
    for (const f of list) {
      if (typeof f?.filename !== "string" || typeof f.patch !== "string")
        return null;
      if (names.has(f.filename)) return null;
      names.set(f.filename, [f.status, f.previous_filename ?? null, f.patch]);
    }
    return names;
  };

  const notices = [];
  const ran = [];
  for (const run of runs) {
    const head = headOf(run);
    if (head === undefined) continue;
    if (!(Date.parse(run.created_at) < cutoff)) continue;
    if (!SHA.test(head))
      return { carry: false, why: "a run of this lane has no head commit" };
    ran.push(head);
    const files = await compare(head);
    if (!Array.isArray(files) || files.length >= MAX_COMPARE_FILES)
      return {
        carry: false,
        why: `the head ${head} lists 300 or more files, or no file list`,
      };
    if (files.some((f) => f?.filename === workflow))
      return {
        carry: false,
        why: `the head ${head} changes this lane's workflow`,
      };
    const jobs = await github.paginate(
      github.rest.actions.listJobsForWorkflowRun,
      {
        owner,
        repo,
        run_id: run.id,
        filter: "all",
        per_page: 100,
      },
    );
    for (const job of jobs) {
      const name = String(job?.name ?? "");
      if (!statusJobs.some((s) => name === s || name.endsWith(` / ${s}`)))
        continue;
      if (!(Date.parse(job.completed_at) < cutoff)) continue;
      const annotations = await github.paginate(
        github.rest.checks.listAnnotations,
        {
          owner,
          repo,
          check_run_id: job.id,
          per_page: 100,
        },
      );
      notices.push(
        ...costNotices(annotations, env.LANE_ID, head, job.completed_at),
      );
    }
  }
  const decided = decidedHead(notices, cutoff);
  if (decided === undefined)
    return {
      carry: false,
      why: "two heads were noticed at the newest time before the decision",
    };
  if (decided === null)
    return {
      carry: false,
      why: "no cost hold notice of this lane precedes the decision",
    };
  const { activity, why } = await branchActivity(
    github,
    owner,
    repo,
    branch,
    decided,
    cutoff,
  );
  if (why) return { carry: false, why };
  const gap = unranHead(activity, ran, decided, cutoff);
  if (gap) return { carry: false, why: gap };
  if (decided === env.HEAD_SHA)
    return { carry: true, why: `the head is the decided head ${decided}` };
  const then = byName(await compare(decided));
  const now = byName(await compare(env.HEAD_SHA));
  if (!then || !now)
    return {
      carry: false,
      why: `a compare listed ${MAX_COMPARE_FILES} or more files, or a file without a patch`,
    };
  const same =
    then.size === now.size &&
    [...then].every(([name, v]) => {
      const w = now.get(name);
      return w !== undefined && v.every((x, i) => x === w[i]);
    });
  return same
    ? {
        carry: true,
        why: `the net diff against ${base} is the same as at the decided head ${decided}`,
      }
    : {
        carry: false,
        why: `the net diff against ${base} differs from the decided head ${decided}`,
      };
}

async function run({ github, context, core, env = process.env }) {
  const label = env.HOLD_LABEL ?? "";
  if (label === "") {
    core.setOutput("hold", "false");
    core.setOutput("criteria", "");
    return { hold: false, criteria: [] };
  }
  if (!/^[^,\n]{1,50}$/u.test(label))
    throw new Error("hold-label must be one label name of 1 to 50 characters");
  if (!SHA.test(env.HEAD_SHA ?? ""))
    throw new Error("HEAD_SHA is not a commit");
  if (!/^[a-z-]+$/u.test(env.LANE_ID ?? ""))
    throw new Error("LANE_ID is not a lane id");
  const { owner, repo } = context.repo;
  const number = Number(env.PR_NUMBER);
  const lane = env.LANE_ID;

  const model = env.HELD ? null : modelHold(env, core);
  const binary = binaryHold(env);
  let prComments;
  const listPrComments = async () => {
    prComments ??= await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: number,
      per_page: 100,
    });
    return prComments;
  };
  if (model?.criteria.includes("cost")) {
    let result = { carry: false, why: "no recorded cost decision" };
    try {
      const comments = await listPrComments();
      const decision = await costDecided(
        github,
        owner,
        repo,
        number,
        env,
        comments,
      );
      const gaps = decision ? decisionGaps(decision.body) : [];
      if (gaps.length > 0)
        result = {
          carry: false,
          why: `the recorded cost decision lacks ${gaps.join(" and ")}`,
        };
      else if (decision)
        result = await carryDecision(
          github,
          owner,
          repo,
          env,
          context.runId,
          decision,
        );
    } catch {
      result = { carry: false, why: "a read failed" };
    }
    if (result.carry) {
      core.info(
        `${lane}: the recorded cost decision carries (${result.why}); the cost hold is not added again.`,
      );
      model.criteria = model.criteria.filter((c) => c !== "cost");
    } else {
      core.info(
        `${lane}: no recorded cost decision carries (${result.why}); the cost hold stays.`,
      );
    }
  }
  const criteria = CRITERIA.filter((c) =>
    c === "binary-artifact" ? binary !== null : model?.criteria.includes(c),
  );
  core.setOutput("hold", criteria.length > 0 ? "true" : "false");
  core.setOutput("criteria", criteria.join(","));
  if (criteria.length === 0) return { hold: false, criteria };

  let reason = stripHtml(
    [binary?.reason, model?.criteria.length > 0 ? model.reason : ""]
      .filter(Boolean)
      .join("\n\n"),
  ).slice(0, 2 * MAX_REASON);
  const findSecret = await loadGate(env);
  const scanned = findSecret
    ? scan(findSecret, [["the hold reason", reason]])
    : { withheld: "the publish gate could not be loaded", warnings: [] };
  for (const warning of scanned.warnings)
    core.warning(`${lane}: ${warning}; published anyway.`);
  const { withheld } = scanned;
  if (withheld) {
    core.warning(`${lane}: the hold reason was withheld: ${withheld}.`);
    reason = `The reason was withheld: ${withheld}.`;
  }

  const errors = [];
  try {
    await github.rest.issues.addLabels({
      owner,
      repo,
      issue_number: number,
      labels: [label],
    });
  } catch (error) {
    errors.push(`could not add the ${label} label: ${error.message}`);
  }
  const marker = `<!-- claude-lane-hold lane=${lane} sha=${env.HEAD_SHA} criteria=${criteria.join(",")} -->`;
  const binding = bindingLine(env);
  const body = [
    marker,
    `**${lane}** holds this pull request for a person (${criteria.join(", ")}) at \`${env.HEAD_SHA}\`.`,
    "",
    reason,
    ...(binding ? [binding] : []),
    "",
    `claude-lane: ${lane}`,
  ].join("\n");
  try {
    const comments = (await listPrComments()).filter(
      (c) => c.user?.login === "github-actions[bot]",
    );
    writeRecord(
      env,
      comments
        .filter((c) => c.body === body)
        .map((c) => ({ kind: "issue_comment", id: c.id, body: c.body })),
    );
    if (
      !comments.some(
        (c) => c.body === marker || c.body?.startsWith(`${marker}\n`),
      )
    ) {
      const { data: created } = await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: number,
        body,
      });
      writeRecord(env, [
        { kind: "issue_comment", id: created.id, body: created.body },
      ]);
    }
  } catch (error) {
    errors.push(`could not post the hold comment: ${error.message}`);
  }
  if (errors.length > 0) throw new Error(`${lane}: ${errors.join("; ")}`);
  core.notice(
    `claude-lane-hold lane=${lane} sha=${env.HEAD_SHA} criteria=${criteria.join(",")} label=${label}`,
  );
  return { hold: true, criteria };
}

module.exports = {
  namesPull,
  run,
};
