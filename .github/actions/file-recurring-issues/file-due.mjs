import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";
import { renderIssueBody } from "#automation-core/presentation";
import { readTextNames } from "#automation-core/text-rules";

import { budgetedClient } from "../_shared/github-rest.mjs";

export const RECURRING = "recurring";
export const VALID_OUTPUT_MODES = new Set(["digest", "issue"]);
export const SCHEDULE_MARKER = /^<!-- recurring-schedule id=(\S+) -->\r?$/gmu;
export const scheduleIds = (body) => [
  ...new Set([...String(body ?? "").matchAll(SCHEDULE_MARKER)].map((m) => m[1])),
];

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const ID = /^[A-Za-z0-9._-]+$/u;

export const issueTitle = (row) => row.title;

export function issueBody(row, issueRules) {
  const body = renderIssueBody(
    {
      summary: `The recurring check "${row.title}" that came due on ${row.next_due} is complete.`,
      motivation: "Without the check, what it covers goes out of date unnoticed.",
      constraints: row.precondition?.prompt ? `Precondition: ${row.precondition.prompt}` : "",
      text: [
        `Schedule row \`${row.id}\` (cadence ${row.cadence}) in \`.github/recurring-schedule.json\` came due on ${row.next_due}. Complete the check, update \`last_checked\` and \`next_due\` in \`.github/recurring-schedule.json\`, and close this issue.`,
        ...(row.notes ? [row.notes] : []),
      ].join("\n\n"),
    },
    issueRules,
  );
  return `${body}\n\n<!-- recurring-schedule id=${row.id} -->`;
}

function parseOptionalOutputMode(value, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) return { valid: true, mode: null };
  if (allowEmpty && value === "") return { valid: true, mode: null };
  if (typeof value === "string" && VALID_OUTPUT_MODES.has(value)) {
    return { valid: true, mode: value };
  }
  return { valid: false, mode: null };
}

function rowProblem(row) {
  if (!ID.test(String(row?.id ?? ""))) return "id is not a marker id";
  if (typeof row.title !== "string" || row.title === "") return "no title";
  if (typeof row.cadence !== "string" || row.cadence === "") return "no cadence";
  if (!DATE.test(String(row.next_due ?? ""))) return "next_due is not YYYY-MM-DD";
  if (!parseOptionalOutputMode(row.outputMode).valid) {
    return 'outputMode must be "digest" or "issue"';
  }
  return null;
}

export async function listOpenRecurring({ call, repo }) {
  const open = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = await call(
      "GET",
      `/repos/${repo}/issues?labels=${RECURRING}&state=open&per_page=100&page=${page}`,
    );
    open.push(...(batch ?? []).filter((i) => !i.pull_request));
    if (!batch || batch.length < 100) break;
  }
  return open;
}

export const HELD = "needs an operator's confirmation (requires_operator_confirmation)";
const ISSUE_TYPE = "Task";

const entryOf = (row, isDue) => ({ id: row.id, next_due: row.next_due, due: isDue });

function classifyRow({ row, today, scheduleMode, inputMode }) {
  const problem = rowProblem(row);
  if (problem) {
    return {
      result: {
        id: String(row?.id ?? ""),
        next_due: row?.next_due ?? null,
        due: false,
        outcome: "failed",
        reason: problem,
      },
    };
  }
  if (row.next_due > today) {
    return { result: { ...entryOf(row, false), outcome: "not-due" } };
  }
  if (row.precondition?.requires_operator_confirmation) {
    return { result: { ...entryOf(row, true), outcome: "held", reason: HELD } };
  }
  const effectiveMode = row.outputMode ?? scheduleMode ?? inputMode ?? "issue";
  if (effectiveMode === "digest") {
    return {
      result: {
        ...entryOf(row, true),
        outcome: "digested",
        outputMode: "digest",
        title: row.title,
        cadence: row.cadence,
        ...(row.notes ? { notes: row.notes } : {}),
      },
    };
  }
  return { issueRow: row };
}

async function loadCoveredIssues({ call, repo }) {
  const covered = new Map();
  const issues = await listOpenRecurring({ call, repo });
  for (const issue of issues.filter((one) => isTrustedAutomationBotComment(one))) {
    for (const id of scheduleIds(issue.body)) {
      if (!covered.has(id)) covered.set(id, issue.number);
    }
  }
  return covered;
}

async function fileIssueRows({ dueIssue, call, repo, wait, standardsDir }) {
  const { issue: issueRules } = readTextNames(standardsDir);
  let covered;
  try {
    covered = await loadCoveredIssues({ call, repo });
  } catch (error) {
    return dueIssue.map((row) => ({
      ...entryOf(row, true),
      outcome: "failed",
      reason: error.message,
    }));
  }
  const filedResults = [];
  let labelExists;
  for (const row of dueIssue) {
    const base = entryOf(row, true);
    if (covered.has(row.id)) {
      filedResults.push({ ...base, outcome: "covered", issue: covered.get(row.id) });
      continue;
    }
    try {
      labelExists ??= Boolean(await call("GET", `/repos/${repo}/labels/${RECURRING}`));
      if (!labelExists) {
        throw new Error(`label ${RECURRING} does not exist`);
      }
      await wait();
      const issue = await call("POST", `/repos/${repo}/issues`, {
        title: issueTitle(row),
        body: issueBody(row, issueRules),
        labels: [RECURRING],
        type: ISSUE_TYPE,
      });
      covered.set(row.id, issue.number);
      filedResults.push({
        ...base,
        outcome: "filed",
        issue: issue.number,
        ...(issue.type?.name === ISSUE_TYPE ? {} : { typeDropped: true }),
      });
    } catch (error) {
      filedResults.push({ ...base, outcome: "failed", reason: error.message });
    }
  }
  return filedResults;
}

export async function fileDue({
  schedule,
  today,
  call,
  repo,
  outputMode = "",
  standardsDir,
  wait = () => delay(1000),
}) {
  const scheduleMode = parseOptionalOutputMode(schedule?.outputMode);
  if (!scheduleMode.valid) {
    return [
      {
        id: "(schedule)",
        next_due: null,
        due: false,
        outcome: "failed",
        reason: 'schedule outputMode must be "digest" or "issue"',
      },
    ];
  }
  const inputMode = parseOptionalOutputMode(outputMode, { allowEmpty: true });
  if (!inputMode.valid) {
    return [
      {
        id: "(schedule)",
        next_due: null,
        due: false,
        outcome: "failed",
        reason: 'output-mode must be "digest" or "issue"',
      },
    ];
  }

  const rows = Array.isArray(schedule?.items) ? schedule.items : [];
  const results = [];
  const dueIssue = [];
  for (const row of rows) {
    const classified = classifyRow({
      row,
      today,
      scheduleMode: scheduleMode.mode,
      inputMode: inputMode.mode,
    });
    if (classified.issueRow) {
      dueIssue.push(classified.issueRow);
    } else {
      results.push(classified.result);
    }
  }
  if (dueIssue.length === 0) return results;
  const issueResults = await fileIssueRows({ dueIssue, call, repo, wait, standardsDir });
  return [...results, ...issueResults];
}

const escapeCell = (value) =>
  String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll(/\r?\n/gu, " ");

export function summarize(results) {
  const of = (outcome) => results.filter((r) => r.outcome === outcome);
  const digested = of("digested");
  const counts = {
    rows: results.length,
    due: results.filter((r) => r.due).length,
    filed: of("filed").length,
    digested: digested.length,
    covered: of("covered").length,
    held: of("held").length,
    notDue: of("not-due").length,
    failed: of("failed").length,
  };
  const digestSection =
    digested.length === 0
      ? []
      : [
          "#### Recurring Schedule Async Digest",
          "",
          "| ID | Title | Cadence | Next Due | Notes |",
          "|---|---|---|---|---|",
          ...digested.map(
            (r) =>
              `| \`${escapeCell(r.id)}\` | ${escapeCell(r.title ?? "")} | \`${escapeCell(r.cadence ?? "")}\` | \`${escapeCell(r.next_due)}\` | ${escapeCell(r.notes ?? "")} |`,
          ),
          "",
          "```json",
          JSON.stringify(
            {
              kind: "recurring-schedule-digest",
              digestedCount: digested.length,
              items: digested.map((r) => ({
                id: r.id,
                title: r.title ?? null,
                cadence: r.cadence ?? null,
                next_due: r.next_due,
                outcome: r.outcome,
                ...(r.notes ? { notes: r.notes } : {}),
              })),
            },
            null,
            2,
          ),
          "```",
          "",
        ];
  return {
    ...counts,
    markdown: [
      "### Recurring schedule filer",
      "",
      "| Rows | Due | Filed | Digested | Skipped (covered) | Held (needs confirmation) | Skipped (not due) | Failed |",
      "|---|---|---|---|---|---|---|---|",
      `| ${counts.rows} | ${counts.due} | ${counts.filed} | ${counts.digested} | ${counts.covered} | ${counts.held} | ${counts.notDue} | ${counts.failed} |`,
      "",
      ...of("filed").map((r) => `- filed #${r.issue} for \`${r.id}\``),
      ...digested.map((r) => `- digested \`${r.id}\` (due ${r.next_due})`),
      ...of("covered").map((r) => `- covered \`${r.id}\` by #${r.issue}`),
      ...of("held").map((r) => `- held \`${r.id}\`: ${r.reason}`),
      ...of("failed").map((r) => `- failed \`${r.id}\`: ${r.reason}`),
      "",
      ...digestSection,
    ].join("\n"),
  };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  call = null,
  log = (msg) => process.stdout.write(`${msg}\n`),
  wait,
} = {}) {
  const schedule = JSON.parse(readFileSync(argv[0] ?? ".github/recurring-schedule.json", "utf8"));
  const today = env.TODAY ?? new Date().toISOString().slice(0, 10);
  if (!DATE.test(today)) throw new Error(`TODAY ${today} is not YYYY-MM-DD`);
  const client = call ?? budgetedClient(env, { budget: Number(env.CALL_BUDGET ?? 50) });
  const results = await fileDue({
    schedule,
    today,
    call: client,
    repo: env.REPOSITORY,
    outputMode: env.OUTPUT_MODE ?? "",
    standardsDir: env.STANDARDS_DIR,
    wait,
  });
  for (const r of results) {
    log(`file-due ${JSON.stringify({ today, ...r })}`);
    if (r.typeDropped) {
      log(`::warning::#${r.issue} came back without Issue Type ${ISSUE_TYPE}`);
    }
  }
  const summary = summarize(results);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, summary.markdown);
  }
  log(
    `file-due: rows ${summary.rows}, filed ${summary.filed}, digested ${summary.digested}, covered ${summary.covered}, held ${summary.held}, not-due ${summary.notDue}, failed ${summary.failed}, calls ${call ? "n/a" : client.used()}`,
  );
  if (summary.failed > 0) {
    log(`::error::${summary.failed} recurring schedule row(s) failed; see the step summary`);
    return 1;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
