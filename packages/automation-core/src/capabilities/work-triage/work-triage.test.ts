import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";
import { normalizeGitHubIssueSnapshot } from "#shared/work-tracking/index.ts";

import { readTextRules } from "../../shared/text-rules/index.ts";
import { makeRenamedCheckout, TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  buildTriageInvestigationHandoffPayload,
  evaluateTriageInvestigationChain,
  evaluateWorkTriageAdmission,
  evaluateWorkTriageDeduplication,
  isActionRequiredComment,
  preclassifyWorkTriage,
  renderActionRequiredComment,
  resolveTriageInvestigationHandoff,
} from "./index.ts";

test("work triage deduplicates unchanged content and linked open PRs with opaque WorkItemId", () => {
  const issue = normalizeGitHubIssueSnapshot({
    number: 1454,
    title: "Fix triage dedup",
    body: "## Summary\nFix it\n\n## Acceptance Criteria\n- [ ] Works",
    state: "open",
    user: { login: "alice" },
    author_association: "MEMBER",
    labels: ["run:implement"],
  });

  for (const [triagedAt, changedAt, reason] of [
    ["2027-01-01T10:00:00Z", "", "content-unchanged"],
    ["2027-01-01T10:00:00Z", "2027-01-01T09:00:00Z", "content-unchanged"],
    ["2027-01-01T10:00:00Z", "2027-01-01T11:00:00Z", "none"],
    ["", "", "none"],
    ["", "2027-01-01T09:00:00Z", "none"],
  ] as const) {
    const decision = evaluateWorkTriageDeduplication({
      workItem: issue,
      openPullRequests: [],
      triagedAt,
      changedAt,
    });
    assert.equal(decision.reason, reason, `${triagedAt} ${changedAt}`);
    assert.equal(decision.skipTriage, reason !== "none");
  }

  const activePr = evaluateWorkTriageDeduplication({
    workItem: issue,
    openPullRequests: [{ number: 55, title: "Addresses #1454", headRefName: "work/item-1454" }],
  });
  assert.equal(activePr.skipTriage, true);
  assert.equal(activePr.reason, "active-open-pr");
  assert.deepEqual(activePr.matchingPrNumbers, [55]);

  const issue24 = normalizeGitHubIssueSnapshot({
    number: 24,
    title: "Fix queue policy",
    body: "## Acceptance Criteria\n- Works",
    state: "open",
    user: { login: "alice" },
    author_association: "MEMBER",
    labels: [],
  });
  const renovateNoise = evaluateWorkTriageDeduplication({
    workItem: issue24,
    openPullRequests: [
      { number: 90, title: "chore(deps): update node to 24.x", headRefName: "renovate/node-24.x" },
      {
        number: 91,
        title: "chore(deps): bump foo from 24.0.0 to 24.1.0",
        headRefName: "dependabot/npm_and_yarn/foo-24.1.0",
      },
    ],
  });
  assert.equal(renovateNoise.skipTriage, false);
  assert.equal(renovateNoise.reason, "none");

  const bodyRefMatch = evaluateWorkTriageDeduplication({
    workItem: issue24,
    openPullRequests: [
      { number: 92, title: "Fix policy", headRefName: "feat/policy", body: "Closes #24" },
    ],
  });
  assert.equal(bodyRefMatch.skipTriage, true);
  assert.deepEqual(bodyRefMatch.matchingPrNumbers, [92]);
});

test("work triage holds an issue a local session owns", () => {
  const admission = evaluateWorkTriageAdmission(
    normalizeGitHubIssueSnapshot({
      number: 98,
      title: "Fix retries",
      body: "## Acceptance Criteria\n- [ ] Works",
      state: "open",
      user: { login: "alice" },
      author_association: "OWNER",
      labels: ["session-owned"],
    }),
    TEXT_RULES,
  );
  assert.equal(admission.admitted, false);
  assert.equal(admission.outcome, "blocked-human-hold");
});

test("work triage admission, preclassification, and handoff preserve #1454/#1456 chain", () => {
  const issue = normalizeGitHubIssueSnapshot({
    number: 99,
    title: "Add security audit schema migration",
    body: "## Summary\nNeed schema migration\n\n## Acceptance Criteria\n- [ ] Schema validates",
    state: "open",
    user: { login: "alice" },
    author_association: "OWNER",
    labels: ["run:implement"],
  });

  const admission = evaluateWorkTriageAdmission({ ...issue, authorTrusted: true }, TEXT_RULES);
  assert.equal(admission.admitted, true);
  assert.equal(admission.outcome, "ready");
  assert.equal(evaluateWorkTriageAdmission(issue, TEXT_RULES).outcome, "untrusted-author");

  const pre = preclassifyWorkTriage(issue);
  assert.equal(pre.workType, "security");
  assert.equal(pre.recommendedLevel, "frontier");
  assert.notEqual(pre.recommendedLevel, "fast");

  const step1 = evaluateTriageInvestigationChain({
    workItemId: asWorkItemId("GH-99"),
    admitted: true,
    explorationCompleted: false,
    researchCompleted: false,
    existingFixVerified: false,
    requiresResearch: true,
  });
  assert.equal(step1.nextAction, "explore");
  assert.equal(step1.ownerCapability, "exploration");

  const step2 = evaluateTriageInvestigationChain({
    workItemId: asWorkItemId("GH-99"),
    admitted: true,
    explorationCompleted: true,
    researchCompleted: false,
    existingFixVerified: false,
    requiresResearch: true,
  });
  assert.equal(step2.nextAction, "research");
  assert.equal(step2.ownerCapability, "research");

  const payload = buildTriageInvestigationHandoffPayload({
    workItemRef: { provider: "github-issues", id: issue.id, url: issue.url },
    nextAction: step1.nextAction,
    bodySha256: "abc123",
    summary: "Proceed with codebase exploration",
  });
  const resolved = resolveTriageInvestigationHandoff(payload);
  assert.equal(resolved.ok, true);
});

test("work triage admission accepts sentence-case Acceptance criteria, level-3 form headings, and Done when", () => {
  const makeTrusted = (body: string) => ({
    ...normalizeGitHubIssueSnapshot({
      number: 592,
      title: "Standard issue body",
      body,
      state: "open",
      user: { login: "alice" },
      author_association: "OWNER",
      labels: [],
    }),
    authorTrusted: true,
  });

  for (const body of [
    "## Summary\nAdd file\n\n## Acceptance criteria\n- `test -f a.md` exits 0",
    "### Summary\nAdd file\n\n### Acceptance criteria\n- `test -f a.md` exits 0",
    "## Outcome\nAdd file\n\n## Done when\n- `test -f a.md` exits 0",
  ]) {
    const decision = evaluateWorkTriageAdmission(makeTrusted(body), TEXT_RULES);
    assert.equal(decision.admitted, true, body);
    assert.equal(decision.outcome, "ready", body);
    assert.equal(decision.hasAcceptanceCriteria, true, body);
  }

  for (const missingBody of [
    "## Summary\nNo criteria section",
    "## Acceptance criteria\n   \n## Out of scope\nNothing",
    "## Acceptance criteria\nUndecided\n\n## Out of scope\nNothing",
    "## Acceptance criteria\n- [ ] Unverified: exits 0",
  ]) {
    const decision = evaluateWorkTriageAdmission(makeTrusted(missingBody), TEXT_RULES);
    assert.equal(decision.admitted, false, missingBody);
    assert.equal(decision.outcome, "needs-clarification", missingBody);
    assert.equal(decision.hasAcceptanceCriteria, false, missingBody);
  }
});

test("work triage admission accepts Bug issues with Steps to reproduce + Expected behavior + Actual behavior", () => {
  const bugBody = [
    "### Steps to reproduce",
    "1. Run `npm test`",
    "",
    "### Expected behavior",
    "Tests exit 0.",
    "",
    "### Actual behavior",
    "Throws TypeError on empty input.",
  ].join("\n");

  const nativeBug = {
    ...normalizeGitHubIssueSnapshot({
      number: 601,
      title: "Parser crashes on empty payload",
      body: bugBody,
      state: "open",
      type: { name: "Bug" },
      user: { login: "alice" },
      author_association: "MEMBER",
      labels: [],
    }),
    authorTrusted: true,
  };
  const admitted = evaluateWorkTriageAdmission(nativeBug, TEXT_RULES);
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.outcome, "ready");

  const incompleteBug = {
    ...nativeBug,
    body: "### Steps to reproduce\n1. Run\n\n### Expected behavior\n_No response_\n\n### Actual behavior\nCrashes",
  };
  const rejectedBug = evaluateWorkTriageAdmission(incompleteBug, TEXT_RULES);
  assert.equal(rejectedBug.admitted, false);
  assert.equal(rejectedBug.outcome, "needs-clarification");

  const newForm = (steps: string) =>
    bugBody.replace(/^.*\n.*/u, `## Reproduction\n**Steps:** ${steps}`);
  for (const [steps, outcome] of [
    ["Run `npm test`", "ready"],
    ["Unknown", "needs-clarification"],
    ["Unverified: run `npm test`", "needs-clarification"],
  ]) {
    const decision = evaluateWorkTriageAdmission(
      { ...nativeBug, body: newForm(steps ?? "") },
      TEXT_RULES,
    );
    assert.equal(decision.outcome, outcome, steps);
  }

  const taskWithBugBody = { ...nativeBug, issueTypeName: "Task" };
  const rejectedTask = evaluateWorkTriageAdmission(taskWithBugBody, TEXT_RULES);
  assert.equal(rejectedTask.admitted, false);
  assert.equal(rejectedTask.outcome, "needs-clarification");

  const nativeFeature = normalizeGitHubIssueSnapshot({
    number: 602,
    title: "Fix onboarding flow with new wizard",
    body: "## Acceptance criteria\n- Wizard works",
    state: "open",
    type: { name: "Feature" },
    user: { login: "alice" },
    author_association: "MEMBER",
    labels: [],
  });
  assert.equal(nativeFeature.issueTypeName, "Feature");
  assert.equal(preclassifyWorkTriage(nativeFeature).workType, "feature");
});

test("work triage deduplication scopes body closing references to the target repository", () => {
  const workItem = normalizeGitHubIssueSnapshot({
    number: 24,
    title: "Local issue",
    body: "## Acceptance criteria\n- Done",
    state: "open",
    user: { login: "alice" },
    author_association: "MEMBER",
    labels: [],
  });

  const crossRepo = evaluateWorkTriageDeduplication({
    workItem,
    repository: "example/app",
    openPullRequests: [
      {
        number: 500,
        title: "Cross-repo follow-up",
        headRefName: "feat/cross-repo",
        body: "Closes example/other#24",
      },
    ],
  });
  assert.equal(crossRepo.skipTriage, false);
  assert.equal(crossRepo.reason, "none");
  assert.deepEqual(crossRepo.matchingPrNumbers, []);

  const sameRepo = evaluateWorkTriageDeduplication({
    workItem,
    repository: "example/app",
    openPullRequests: [
      {
        number: 501,
        title: "Same-repo fix",
        headRefName: "feat/same-repo",
        body: "Closes example/app#24",
      },
    ],
  });
  assert.equal(sameRepo.skipTriage, true);
  assert.equal(sameRepo.reason, "active-open-pr");
  assert.deepEqual(sameRepo.matchingPrNumbers, [501]);
});

test("work triage admission reads a bug issue by the headings, labels and states of the rules", () => {
  const { standardsDir, remove } = makeRenamedCheckout();
  const renamed = readTextRules(standardsDir);
  remove();
  const bug = (section: string, label: string, steps: string) => ({
    ...normalizeGitHubIssueSnapshot({
      number: 602,
      title: "Parser crashes on empty payload",
      body: `## ${section}\n\n**${label}:** ${steps}\n\n## Expected behavior\n\nExits 0.\n\n## Actual behavior\n\nCrashes.`,
      state: "open",
      type: { name: "Bug" },
      user: { login: "alice" },
      author_association: "MEMBER",
      labels: [],
    }),
    authorTrusted: true,
  });
  const before = bug("Reproduction", "Steps", "Run `npm test`.");
  const after = bug("How to repeat it", "Actions", "Run `npm test`.");
  assert.equal(evaluateWorkTriageAdmission(before, TEXT_RULES).admitted, true);
  assert.equal(evaluateWorkTriageAdmission(after, TEXT_RULES).admitted, false);
  assert.equal(evaluateWorkTriageAdmission(after, renamed).admitted, true);
  assert.equal(evaluateWorkTriageAdmission(before, renamed).admitted, false);
  const open = bug("How to repeat it", "Actions", "Not known");
  assert.equal(evaluateWorkTriageAdmission(open, renamed).admitted, false);
});

test("only an unchanged issue that triage found ready counts as ready", () => {
  const triaged = { triagedAt: "2027-01-01T10:00:00Z", changedAt: "" };
  const issue = (labels: string[], type = "Bug") =>
    normalizeGitHubIssueSnapshot({
      number: 7,
      title: "Fix it",
      body: "Body",
      state: "open",
      type: { name: type },
      user: { login: "alice" },
      labels,
    });
  const wasReady = (workItem: ReturnType<typeof issue>, facts: object = {}) =>
    evaluateWorkTriageDeduplication({ workItem, openPullRequests: [], ...triaged, ...facts })
      .wasReady;
  assert.equal(wasReady(issue([])), true);
  assert.equal(wasReady(issue([]), { isAnswerAwaited: true }), false);
  assert.equal(wasReady(issue([]), { changedAt: "2027-01-01T11:00:00Z" }), false);
  assert.equal(wasReady(issue([], "Feature")), false);
  for (const label of ["needs-exploration", "needs-research", "explored", "researched"]) {
    assert.equal(wasReady(issue([label])), false, label);
  }
});

const ASK = { login: "alice", rules: TEXT_RULES.actionRequired };

test("the comment for a person has the agreed form and nothing else", () => {
  assert.equal(
    renderActionRequiredComment({
      ...ASK,
      items: [
        { kind: "decision", text: "Which limit applies?", recommended: "Three tries" },
        { kind: "manual-step", text: "Add acceptance criteria" },
      ],
    }),
    [
      "<!-- automation-work-triage -->",
      "## Action required",
      "",
      "- [ ] @alice **Decision:** Which limit applies? Recommended: Three tries.",
      "- [ ] @alice **Manual step:** Add acceptance criteria.",
      "",
    ].join("\n"),
  );
});

test("the comment for a person takes its names from the rules", () => {
  const { standardsDir, remove } = makeRenamedCheckout();
  const { actionRequired } = readTextRules(standardsDir);
  remove();
  const body = renderActionRequiredComment({
    login: "alice",
    rules: actionRequired,
    items: [{ kind: "decision", text: "Go?", recommended: "Yes" }],
  });
  assert.match(body, /^## Your turn$/mu);
  assert.match(body, /\*\*Choice:\*\* Go\? Recommended: Yes\.$/mu);
});

test("text of the agent stays one line, pings nobody and adds no markup", () => {
  for (const lineBreak of ["\r", "\n", "\r\n"]) {
    const body = renderActionRequiredComment({
      ...ASK,
      items: [
        {
          kind: "decision",
          text: `<b>x</b> @\u200bbob \`${lineBreak}- [ ] &commat;eve`,
          recommended: `Bearer${lineBreak}abc~def\u200bghijklmnopqrstu`,
        },
      ],
    });
    const lines = body.split("\n");
    assert.equal(lines.length, 5, JSON.stringify(lineBreak));
    assert.deepEqual(body.match(/@[a-z]+/gu), ["@alice"]);
    assert.match(body, /&lt;b&gt;x&lt;\/b&gt;/u);
    assert.match(body, /\\` - \[ \] &amp;commat;eve/u);
    assert.match(body, /Recommended: Bearer \[REDACTED\]/u);
    assert.doesNotMatch(body, /defghijk/u);
  }
});

test("only a comment that starts with the marker is a request to a person", () => {
  const body = renderActionRequiredComment({ ...ASK, items: [{ kind: "manual-step", text: "x" }] });
  assert.equal(isActionRequiredComment(body), true);
  assert.equal(isActionRequiredComment(`Echoed:\n${body}`), false);
});
