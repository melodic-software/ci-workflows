import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { executeCommandAsync } from "./cli.ts";

const require = createRequire(import.meta.url);
const { STANDARDS_DIR } = require("../../scripts/trusted-list-fixture.cjs");

const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");

type Ops = Record<string, (args: unknown) => Promise<void>>;

async function loadOps(): Promise<Ops> {
  return import(pathToFileURL(path.join(SCRIPTS, "automation-work-triage-ops.mjs")).href);
}

test("applyWorkTriage emits Work status 'ready' (2-stage funnel), normalizes legacy size, and populates handoff bodySha256/url", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-2stage-"));
  try {
    const ops = await loadOps();
    const triagePath = path.join(dir, "triage.json");
    writeFileSync(
      triagePath,
      JSON.stringify({
        issue_type: "Bug",
        priority: "high",
        size: "m",
        needs_human: false,
        conwip_eligible: true,
        labels: [],
        triage_summary: "Small clear bug.",
      }),
    );
    const postedValues: unknown[] = [];
    const github = {
      paginate: async () => [],
      rest: { issues: { addLabels: async () => ({}), update: async () => ({}) } },
      graphql: async () => ({
        repository: {
          issueFields: {
            nodes: [
              {
                fullDatabaseId: 101,
                name: "Work status",
                options: [{ name: "ready" }, { name: "agent-ready" }, { name: "needs-triage" }],
              },
              {
                fullDatabaseId: 102,
                name: "Size",
                options: [{ name: "small" }, { name: "medium" }, { name: "large" }],
              },
            ],
          },
        },
      }),
      request: async (_route: string, params: { issue_field_values: unknown[] }) => {
        postedValues.push(...params.issue_field_values);
        return {};
      },
    };
    assert.ok(ops.applyWorkTriage);
    await ops.applyWorkTriage({
      github,
      context: { repo: { owner: "melodic-software", repo: "test" } },
      core: { warning: () => {}, setOutput: () => {} },
      env: {
        ENABLED: "true",
        ISSUE_NUMBER: "44",
        OUTPUT_DIR: dir,
        ARTIFACT_NAME: "triage.json",
        TRUSTED_ORG_AUTHOR: "true",
        TRIAGE_ADMITTED: "true",
        ALLOWED_LABELS: "",
        COMMENT_PAYLOAD: path.join(dir, "comment.json"),
        COMMENT_OUT: path.join(dir, "comment.md"),
        SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      },
    });
    assert.deepEqual(postedValues, [
      { field_id: 101, value: "ready" },
      { field_id: 102, value: "medium" },
    ]);

    const handoffInputPath = path.join(dir, "handoff.json");
    writeFileSync(
      triagePath,
      JSON.stringify({
        issue_type: "Bug",
        labels: ["needs-exploration"],
        needs_human: false,
        conwip_eligible: false,
        escalation_reason: "",
        triage_summary: "Needs exploration.",
      }),
    );
    await ops.applyWorkTriage({
      github: {
        ...github,
        paginate: async () => [{ name: "needs-exploration" }],
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { warning: () => {}, setOutput: () => {} },
      env: {
        ENABLED: "true",
        ISSUE_NUMBER: "7",
        OUTPUT_DIR: dir,
        ARTIFACT_NAME: "triage.json",
        TRUSTED_ORG_AUTHOR: "true",
        TRIAGE_ADMITTED: "true",
        INVESTIGATION_ENABLED: "true",
        ALLOWED_LABELS: "needs-exploration",
        BODY_SHA256: "a".repeat(64),
        HANDOFF_INPUT: handoffInputPath,
        COMMENT_PAYLOAD: path.join(dir, "comment-2.json"),
        COMMENT_OUT: path.join(dir, "comment-2.md"),
        SUMMARY_PAYLOAD: path.join(dir, "summary-2.json"),
      },
    });
    assert.equal(existsSync(handoffInputPath), true);
    const handoff = JSON.parse(readFileSync(handoffInputPath, "utf8")) as {
      bodySha256?: string;
      url?: string;
    };
    assert.equal(handoff.bodySha256, "a".repeat(64));
    assert.equal(handoff.url, "https://github.com/acme/demo/issues/7");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preclassify-work-triage recognizes native GitHub Issue Type Feature without a feature label", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-native-feature-"));
  try {
    const res = await executeCommandAsync({
      command: "preclassify-work-triage",
      workspaceDir: dir,
      payload: {
        issueNumber: 88,
        title: "Fix onboarding wizard",
        issueTypeName: "Feature",
        labels: [],
        authorLogin: "member",
        authorTrusted: true,
      },
    });
    assert.equal(res.outputs["deterministic-feature"], "true");
    assert.match(res.outputs["preclassify-reason"] ?? "", /native-issue-type=Feature/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageWorkTriageContext deduplicates comment fetch and forwards openPullRequests, state, and url to dedup", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-stage-dedup-"));
  try {
    const ops = await loadOps();
    let restCommentsCalled = 0;
    const dedupFile = path.join(dir, "dedup.json");
    await ops.stageWorkTriageContext?.({
      github: {
        graphql: async (query: string) => ({
          repository: {
            issue: query.includes("comments(")
              ? { comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } }
              : { issueFieldValues: { nodes: [] } },
          },
        }),
        paginate: async () => {
          restCommentsCalled += 1;
          return [];
        },
        rest: {
          issues: {
            listComments: "comments",
            get: async () => ({
              data: {
                title: "Close me",
                body: "Body",
                state: "open",
                html_url: "https://github.com/acme/demo/issues/77",
                labels: [],
                user: { type: "User", login: "member" },
                author_association: "MEMBER",
              },
            }),
          },
          pulls: {
            list: async () => ({
              data: [
                {
                  number: 505,
                  title: "Fixes #77",
                  head: { ref: "automation/issue-77", repo: { full_name: "acme/demo" } },
                  user: { login: "member", type: "User" },
                  author_association: "MEMBER",
                  draft: false,
                },
              ],
            }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput() {}, warning() {} },
      env: {
        STANDARDS_DIR,
        ISSUE_NUMBER: "77",
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: path.join(dir, "ctx"),
        DEDUP_INPUT_FILE: dedupFile,
      },
    });
    assert.equal(restCommentsCalled, 0, "must not double-fetch issue comments via REST");
    const dedupInput = JSON.parse(readFileSync(dedupFile, "utf8"));
    assert.equal(dedupInput.state, "open");
    assert.equal(dedupInput.repository, "acme/demo");
    assert.equal(dedupInput.url, "https://github.com/acme/demo/issues/77");
    assert.equal(dedupInput.openPullRequests.length, 1);

    const dedupRes = await executeCommandAsync({
      command: "evaluate-work-triage-dedup",
      workspaceDir: dir,
      payloadFile: dedupFile,
    });
    assert.equal(dedupRes.outputs["already-triaged"], "true");
    assert.equal(dedupRes.outputs["dedup-reason"], "active-open-pr");

    const warnings: string[] = [];
    const failDedupFile = path.join(dir, "dedup-pr-fail.json");
    await ops.stageWorkTriageContext?.({
      github: {
        graphql: async (query: string) => ({
          repository: {
            issue: query.includes("comments(")
              ? { comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } }
              : { issueFieldValues: { nodes: [] } },
          },
        }),
        paginate: async () => {
          throw new Error("Resource not accessible by integration (403)");
        },
        rest: {
          issues: {
            get: async () => ({
              data: {
                title: "Open issue",
                body: "Body",
                state: "open",
                html_url: "https://github.com/acme/demo/issues/78",
                labels: [],
                user: { type: "User", login: "member" },
                author_association: "MEMBER",
              },
            }),
          },
          pulls: {
            list: () => {
              throw new Error("Resource not accessible by integration (403)");
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput() {},
        warning: (msg: string) => warnings.push(msg),
      },
      env: {
        STANDARDS_DIR,
        ISSUE_NUMBER: "78",
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: path.join(dir, "ctx-fail"),
        DEDUP_INPUT_FILE: failDedupFile,
      },
    });
    assert.ok(
      warnings.some((w) => /skipping active-open-pr dedup/u.test(w) && /403/u.test(w)),
      `expected open-PR failure warning, got: ${JSON.stringify(warnings)}`,
    );
    const failDedup = JSON.parse(readFileSync(failDedupFile, "utf8"));
    assert.deepEqual(failDedup.openPullRequests, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
