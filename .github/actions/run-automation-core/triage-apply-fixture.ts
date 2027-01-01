import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { LISTED_PERSON, STANDARDS_DIR } = require("../../scripts/trusted-list-fixture.cjs");
const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");

export const ops = await import(
  pathToFileURL(path.join(SCRIPTS, "automation-work-triage-ops.mjs")).href
);
export const PERSON: string = LISTED_PERSON.login;
const APP = "melodic-automation-lanes[bot]";

const AUTHOR = { id: LISTED_PERSON.databaseId, login: PERSON };
const READY = {
  issue_type: "Bug",
  priority: "high",
  size: "small",
  labels: [],
  duplicate: null,
  question: null,
  conwip_eligible: true,
  triage_summary: "A bug.",
};
const FIELDS = [
  { fullDatabaseId: 101, name: "Priority", options: [{ name: "High" }] },
  { fullDatabaseId: 102, name: "Size", options: [{ name: "Small" }] },
];
const LABELS = ["needs-research", "needs-exploration", "duplicate", "run:implement"];

export type Write = readonly [string, unknown?];
type Params = Record<string, unknown>;

export interface Scenario {
  readonly data?: object;
  readonly env?: Record<string, string>;
  readonly status?: string;
  readonly state?: string;
  readonly assignees?: readonly string[];
  readonly pinned?: string;
  readonly pinnedBy?: string;
  readonly reopened?: number;
  readonly refuse?: string;
  readonly ignore?: string;
}

function fakeGithub(scenario: Scenario, writes: Write[]) {
  const { status = "Backlog", state = "open", pinned, refuse, ignore } = scenario;
  const assignees = (scenario.assignees ?? []).map((login) => ({ login }));
  const write = <T>(name: string, value: unknown, done: T, undone?: T): T => {
    writes.push([name, value]);
    if (refuse === name) throw new Error("Resource not accessible by integration");
    return ignore === name && undone !== undefined ? undone : done;
  };
  const readIssue = () => ({
    pinnedIssueComment:
      pinned === undefined
        ? null
        : {
            issueComment: {
              fullDatabaseId: "501",
              body: pinned,
              author: { __typename: "Bot", login: scenario.pinnedBy ?? "melodic-automation-lanes" },
            },
          },
  });
  return {
    graphql: async (query: string, variables: Params) => {
      if (query.includes("issueFields")) return { repository: { issueFields: { nodes: FIELDS } } };
      if (query.includes("closeIssue")) {
        const closed = { state: "CLOSED", stateReason: "DUPLICATE" };
        const open = { state: "OPEN", stateReason: null };
        const issue = write("close", variables, variables.isSuggestion ? open : closed, open);
        return { closeIssue: { issue } };
      }
      if (query.includes("REOPENED_EVENT")) {
        return {
          repository: {
            issue: { id: "I_7", timelineItems: { totalCount: scenario.reopened ?? 0 } },
            original: { id: `I_${String(variables.original)}` },
          },
        };
      }
      return { repository: { issue: readIssue() } };
    },
    paginate: async (method: unknown) =>
      method === "events"
        ? assignees.map((assignee) => ({
            event: "assigned",
            assignee,
            assigner: { login: assignee.login === PERSON ? APP : "somebody" },
          }))
        : LABELS.map((name) => ({ name })),
    request: async (route: string, params: Params) => {
      if (route.endsWith("/pin")) {
        return write(route.startsWith("PUT") ? "pin" : "unpin", params.comment_id, {});
      }
      if (route.endsWith("/issue-field-values")) return write("fields", 2, {});
      if (route.startsWith("GET")) return { data: { state, status: { name: status } } };
      return write(
        "status",
        params.status,
        { data: { status: { name: params.status } } },
        { data: { status: { name: status } } },
      );
    },
    rest: {
      issues: {
        listEvents: "events",
        listLabelsForRepo: "labels",
        get: async () => ({ data: { state, user: AUTHOR, assignees } }),
        addLabels: async ({ labels }: Params) => write("labels", labels, {}),
        update: async ({ type }: Params) =>
          write("type", type, { data: { type: { name: type } } }, { data: { type: { name: "" } } }),
        addAssignees: async ({ assignees: added }: Params) =>
          write(
            "assign",
            added,
            { data: { assignees: (added as string[]).map((login) => ({ login })) } },
            { data: { assignees: [] } },
          ),
        removeAssignees: async ({ assignees: removed }: Params) =>
          write("unassign", removed, { data: { assignees: [] } }, { data: { assignees } }),
        createComment: async ({ body }: Params) => write("comment", body, { data: { id: 900 } }),
        updateComment: async ({ comment_id: id, body }: Params) => write("edit", [id, body], {}),
        deleteComment: async ({ comment_id: id }: Params) => write("delete", id, {}),
      },
    },
  };
}

export async function apply(root: string, scenario: Scenario = {}) {
  const dir = mkdtempSync(path.join(root, "case-"));
  writeFileSync(path.join(dir, "triage.json"), JSON.stringify({ ...READY, ...scenario.data }));
  const handoffInput = path.join(dir, "handoff.json");
  const outputs: Record<string, string> = {};
  const writes: Write[] = [];
  const warnings: string[] = [];
  let error: Error | undefined;
  try {
    await ops.applyWorkTriage({
      github: fakeGithub(scenario, writes),
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (name: string, value: string) => (outputs[name] = value),
        warning: (message: string) => warnings.push(message),
      },
      env: {
        STANDARDS_DIR,
        ENABLED: "true",
        ISSUE_NUMBER: "7",
        OUTPUT_DIR: dir,
        ARTIFACT_NAME: "triage.json",
        TRUSTED_ORG_AUTHOR: "true",
        TRIAGE_ADMITTED: "true",
        INVESTIGATION_ENABLED: "true",
        ALLOWED_LABELS: "needs-research,needs-exploration,run:implement",
        BODY_SHA256: "a".repeat(64),
        HANDOFF_INPUT: handoffInput,
        SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
        ...scenario.env,
      },
    });
  } catch (caught) {
    error = caught as Error;
  }
  const named = (name: string) =>
    writes.filter(([written]) => written === name).map(([, value]) => value);
  return {
    writes,
    steps: writes.map(([name]) => name),
    named,
    comment: String(named("comment")[0] ?? ""),
    outputs,
    warnings,
    error,
    handoff: existsSync(handoffInput) ? JSON.parse(readFileSync(handoffInput, "utf8")) : null,
  };
}

export const makeRoot = (): string => mkdtempSync(path.join(os.tmpdir(), "triage-apply-"));
