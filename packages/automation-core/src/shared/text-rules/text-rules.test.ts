import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ISSUE_RULES_FILE, PR_RULES_FILE, readTextNames, readTextRules } from "./index.ts";
import {
  makeRenamedCheckout,
  makeTextRulesCheckout,
  TEXT_NAMES,
  TEXT_RULES,
} from "./text-rules.fixture.ts";

type Change = Parameters<typeof makeTextRulesCheckout>[0];

function readChanged(change: Change): ReturnType<typeof readTextRules> {
  const { standardsDir, remove } = makeTextRulesCheckout(change);
  try {
    return readTextRules(standardsDir);
  } finally {
    remove();
  }
}

test("the rules give each name by its id", () => {
  assert.equal(TEXT_RULES.pullRequest.headings.risk, "Risk");
  assert.equal(TEXT_RULES.pullRequest.labels["blast-radius"], "Blast radius");
  assert.equal(TEXT_RULES.issue.headings["expected-behavior"], "Expected behavior");
  assert.equal(TEXT_RULES.issue.labels.steps, "Steps");
  assert.deepEqual(
    TEXT_RULES.openStates.map(({ id }) => id),
    ["unknown", "undecided", "unverified"],
  );
});

test("the required sections come from the policy, never from the list of headings", () => {
  assert.deepEqual(TEXT_RULES.requiredPrSections, ["Summary", "Verification"]);
  assert.throws(
    () => readChanged(({ policy }) => delete policy.body.requiredSections),
    /policy\.json .*body\.requiredSections/u,
  );
});

test("a writer gets names from the ids without usable rules, and the rules from a checkout", (t) => {
  for (const unset of [undefined, "", " "]) {
    assert.deepEqual(readTextNames(unset), TEXT_NAMES);
  }
  const { standardsDir, remove } = makeRenamedCheckout();
  const names = readTextNames(standardsDir);
  assert.equal(names.pullRequest.headings.risk, "Hazards");
  assert.equal(names.issue.headings.motivation, "Reason");
  remove();
  const logged = t.mock.method(console, "error", () => {}).mock;
  assert.deepEqual(readTextNames(standardsDir), TEXT_NAMES);
  assert.match(
    String(logged.calls[0]?.arguments[0]),
    /^::warning::This text takes its names from the ids: .*policy\.json/u,
  );
});

test("a renamed heading, label or state is read under the same id", () => {
  const { standardsDir, remove } = makeRenamedCheckout();
  const rules = readTextRules(standardsDir);
  remove();
  assert.equal(rules.pullRequest.headings.risk, "Hazards");
  assert.equal(rules.pullRequest.labels["blast-radius"], "Reach");
  assert.equal(rules.issue.headings.reproduction, "How to repeat it");
  assert.equal(rules.states["none-known"], "No hazard known");
});

test("the run stops when the folder or a file of the rules is missing, and names the files", () => {
  for (const unset of [undefined, "", " "]) {
    assert.throws(
      () => readTextRules(unset),
      (error: Error) =>
        [PR_RULES_FILE, ISSUE_RULES_FILE, "STANDARDS_DIR"].every((name) =>
          error.message.includes(name),
        ),
    );
  }
  const empty = mkdtempSync(path.join(tmpdir(), "text-rules-empty-"));
  assert.throws(() => readTextRules(empty), new RegExp(PR_RULES_FILE, "u"));
  rmSync(empty, { recursive: true });
});

const withoutId = (list: { id?: string }[], id: string): void => {
  list.splice(
    list.findIndex((entry) => entry.id === id),
    1,
  );
};

const MISSING: readonly (readonly [string, string, Change])[] = [
  ...["summary", "verification", "risk"].map(
    (id) =>
      [PR_RULES_FILE, id, ({ policy }) => delete policy.body.sectionIds[id]] as [
        string,
        string,
        Change,
      ],
  ),
  [
    PR_RULES_FILE,
    "unverified",
    ({ policy }) => withoutId(policy.body.sectionLines.Verification, "unverified"),
  ],
  ...["reversibility", "blast-radius", "loosened-checks"].map(
    (id) =>
      [PR_RULES_FILE, id, ({ policy }) => withoutId(policy.body.sectionLines.Risk, id)] as [
        string,
        string,
        Change,
      ],
  ),
  ...["unknown", "undecided", "unverified", "none-known"].map(
    (id) =>
      [PR_RULES_FILE, id, ({ policy }) => withoutId(policy.states, id)] as [string, string, Change],
  ),
  ...Object.keys(TEXT_RULES.issue.headings).map(
    (id) =>
      [ISSUE_RULES_FILE, id, ({ contract }) => delete contract.sections[id]] as [
        string,
        string,
        Change,
      ],
  ),
  [
    ISSUE_RULES_FILE,
    "steps",
    ({ contract }) => withoutId(contract.sections.reproduction.lines, "steps"),
  ],
];

for (const [file, id, change] of MISSING) {
  test(`the run stops when ${file} lacks the id ${id}, and names both`, () => {
    assert.throws(
      () => readChanged(change),
      (error: Error) => error.message.startsWith(file) && error.message.includes(`the id "${id}"`),
    );
  });
}

for (const id of ["summary", "motivation", "constraints", "out-of-scope", "context"]) {
  test(`without the id ${id}, which only writers use, a reader works and a writer takes the ids`, (t) => {
    const { standardsDir, remove } = makeTextRulesCheckout(({ contract }) => {
      delete contract.sections[id];
    });
    t.after(remove);
    const logged = t.mock.method(console, "error", () => {}).mock;
    assert.deepEqual(readTextRules(standardsDir), TEXT_RULES);
    assert.equal(logged.calls.length, 0);
    assert.deepEqual(readTextNames(standardsDir), TEXT_NAMES);
    assert.match(
      String(logged.calls[0]?.arguments[0]),
      new RegExp(`contract\\.json .*"${id}"`, "u"),
    );
  });
}

test("a state without isAnswer stops the run", () => {
  assert.throws(
    () => readChanged(({ policy }) => delete policy.states[0].isAnswer),
    /policy\.json .*"unknown" isAnswer/u,
  );
});
