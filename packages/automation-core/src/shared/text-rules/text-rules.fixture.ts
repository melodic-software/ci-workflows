import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { findRepoRoot } from "../runtime/automation-schema.fixture.ts";
import { readTextRules } from "./read-text-rules.ts";
import { ISSUE_RULES_FILE, PR_RULES_FILE } from "./text-rules.ts";

/** Stands in for a checkout of `melodic-software/standards` that has the rules for texts. */
export const TEXT_RULES_STANDARDS_DIR: string = path.join(findRepoRoot(), "fixtures/text-rules");
export const TEXT_RULES = readTextRules(TEXT_RULES_STANDARDS_DIR);

type RulesFile = ReturnType<typeof JSON.parse>;

const readFixture = (file: string): RulesFile =>
  JSON.parse(readFileSync(path.join(TEXT_RULES_STANDARDS_DIR, file), "utf8"));

/** Writes the fixture with changes, as a commit in standards would make them. */
export function makeTextRulesCheckout(
  change: (files: { readonly policy: RulesFile; readonly contract: RulesFile }) => void,
): { readonly standardsDir: string; readonly remove: () => void } {
  const files = { policy: readFixture(PR_RULES_FILE), contract: readFixture(ISSUE_RULES_FILE) };
  change(files);
  const standardsDir = mkdtempSync(path.join(tmpdir(), "text-rules-"));
  for (const [file, content] of [
    [PR_RULES_FILE, files.policy],
    [ISSUE_RULES_FILE, files.contract],
  ] as const) {
    mkdirSync(path.join(standardsDir, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(standardsDir, file), JSON.stringify(content));
  }
  return { standardsDir, remove: () => rmSync(standardsDir, { recursive: true, force: true }) };
}

/** One heading and one label of each kind of text, and two states, have new names. */
export const makeRenamedCheckout = (): ReturnType<typeof makeTextRulesCheckout> =>
  makeTextRulesCheckout(({ policy, contract }) => {
    const { body } = policy;
    body.sectionIds.risk = "Hazards";
    body.sectionLines = {
      Verification: body.sectionLines.Verification,
      Hazards: body.sectionLines.Risk,
    };
    body.sectionLines.Hazards.find(({ id }: RulesFile) => id === "blast-radius").label = "Reach";
    for (const state of policy.states) {
      if (state.id === "none-known") state.text = "No hazard known";
      if (state.id === "unknown") state.text = "Not known";
    }
    contract.sections.reproduction.heading = "How to repeat it";
    contract.sections.reproduction.lines[0].label = "Actions";
    contract.comments.actionRequired.heading = "Your turn";
    contract.comments.actionRequired.lines[0].label = "Choice";
  });
