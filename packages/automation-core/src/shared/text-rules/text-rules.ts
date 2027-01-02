export const PR_RULES_FILE = "components/pr-convention-policy/policy.json";
export const ISSUE_RULES_FILE = "components/issue-body-contract/contract.json";

const PR_SECTION_IDS = ["summary", "verification", "risk"] as const;
const PR_LINE_SECTIONS = {
  unverified: "verification",
  reversibility: "risk",
  "blast-radius": "risk",
  "loosened-checks": "risk",
} as const;
const WRITTEN_ISSUE_SECTION_IDS = [
  "summary",
  "motivation",
  "acceptance-criteria",
  "constraints",
  "out-of-scope",
  "context",
] as const;
const READ_ISSUE_SECTION_IDS = [
  "acceptance-criteria",
  "reproduction",
  "expected-behavior",
  "actual-behavior",
] as const;
const ISSUE_LINE_SECTIONS = {
  steps: "reproduction",
  trigger: "reproduction",
  frequency: "reproduction",
} as const;
const STATE_IDS = ["unknown", "undecided", "unverified", "none-known"] as const;

type PrSectionId = (typeof PR_SECTION_IDS)[number];
type PrLineId = keyof typeof PR_LINE_SECTIONS;
type WrittenIssueSectionId = (typeof WRITTEN_ISSUE_SECTION_IDS)[number];
export type ReadIssueSectionId = (typeof READ_ISSUE_SECTION_IDS)[number];
type IssueLineId = keyof typeof ISSUE_LINE_SECTIONS;
type TextStateId = (typeof STATE_IDS)[number];

export interface TextState {
  readonly id: string;
  readonly text: string;
  readonly isAnswer: boolean;
}

interface PrTextNames {
  readonly headings: Readonly<Record<PrSectionId, string>>;
  readonly labels: Readonly<Record<PrLineId, string>>;
}

export interface IssueTextNames {
  readonly headings: Readonly<Record<WrittenIssueSectionId, string>>;
}

interface IssueTextRules {
  readonly headings: Readonly<Record<ReadIssueSectionId, string>>;
  readonly labels: Readonly<Record<IssueLineId, string>>;
}

export interface PrTextRules {
  readonly pullRequest: PrTextNames;
  readonly states: Readonly<Record<TextStateId, string>>;
}

export interface TextNames extends PrTextRules {
  readonly issue: IssueTextNames;
}

export interface TextRules extends PrTextRules {
  readonly issue: IssueTextRules;
  readonly requiredPrSections: readonly string[];
  readonly openStates: readonly TextState[];
}

type JsonObject = Readonly<Record<string, unknown>>;

const asObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null ? (value as JsonObject) : {};

const asList = (value: unknown): readonly JsonObject[] =>
  Array.isArray(value) ? value.map(asObject) : [];

function requireName(value: unknown, file: string, place: string): string {
  if (typeof value === "string" && value.trim() !== "" && !/[\r\n]/u.test(value)) {
    return value.trim();
  }
  throw new Error(
    `${file} in melodic-software/standards has no one-line text for ${place}. Fix: add it there, or correct the id here if it changed there. Not a fix: writing the text into this repository.`,
  );
}

function mapIds<Id extends string>(
  ids: readonly Id[],
  read: (id: Id) => string,
): Readonly<Record<Id, string>> {
  return Object.freeze(
    Object.fromEntries(ids.map((id) => [id, read(id)])) as Readonly<Record<Id, string>>,
  );
}

const idsOf = <Id extends string>(record: Readonly<Record<Id, unknown>>): readonly Id[] =>
  Object.keys(record) as Id[];

const findById = (list: unknown, id: string): JsonObject =>
  asList(list).find((entry) => entry.id === id) ?? {};

const nameFromId = (id: string): string =>
  `${id.charAt(0).toUpperCase()}${id.slice(1).replaceAll("-", " ")}`;

export const TEXT_NAMES_FROM_IDS: TextNames = Object.freeze({
  pullRequest: Object.freeze({
    headings: mapIds(PR_SECTION_IDS, nameFromId),
    labels: mapIds(idsOf(PR_LINE_SECTIONS), nameFromId),
  }),
  issue: Object.freeze({ headings: mapIds(WRITTEN_ISSUE_SECTION_IDS, nameFromId) }),
  states: mapIds(STATE_IDS, nameFromId),
});

function parseRequiredPrSections(policy: unknown): readonly string[] {
  const { requiredSections } = asObject(asObject(policy).body);
  const place = "each entry in body.requiredSections";
  const listed: readonly unknown[] = Array.isArray(requiredSections) ? requiredSections : [];
  const sections = listed.map((section) => requireName(section, PR_RULES_FILE, place));
  return Object.freeze([requireName(sections[0], PR_RULES_FILE, place), ...sections.slice(1)]);
}

function parsePrTextNames(policy: unknown): PrTextNames {
  const { sectionIds, sectionLines } = asObject(asObject(policy).body);
  const headings = mapIds(PR_SECTION_IDS, (id) =>
    requireName(asObject(sectionIds)[id], PR_RULES_FILE, `the id "${id}" in body.sectionIds`),
  );
  const labels = mapIds(idsOf(PR_LINE_SECTIONS), (id) => {
    const heading = headings[PR_LINE_SECTIONS[id]];
    return requireName(
      findById(asObject(sectionLines)[heading], id).label,
      PR_RULES_FILE,
      `the label of the line with the id "${id}" in body.sectionLines["${heading}"]`,
    );
  });
  return Object.freeze({ headings, labels });
}

function parseIssueHeadings<Id extends string>(
  contract: unknown,
  ids: readonly Id[],
): Readonly<Record<Id, string>> {
  const sections = asObject(asObject(contract).sections);
  return mapIds(ids, (id) =>
    requireName(
      asObject(sections[id]).heading,
      ISSUE_RULES_FILE,
      `the heading of the id "${id}" in sections`,
    ),
  );
}

export function parseIssueTextNames(contract: unknown): IssueTextNames {
  return Object.freeze({ headings: parseIssueHeadings(contract, WRITTEN_ISSUE_SECTION_IDS) });
}

function parseIssueTextRules(contract: unknown): IssueTextRules {
  const sections = asObject(asObject(contract).sections);
  return Object.freeze({
    headings: parseIssueHeadings(contract, READ_ISSUE_SECTION_IDS),
    labels: mapIds(idsOf(ISSUE_LINE_SECTIONS), (id) => {
      const section = ISSUE_LINE_SECTIONS[id];
      return requireName(
        findById(asObject(sections[section]).lines, id).label,
        ISSUE_RULES_FILE,
        `the label of the line with the id "${id}" in sections["${section}"].lines`,
      );
    }),
  });
}

function parseStates(policy: unknown): readonly TextState[] {
  return asList(asObject(policy).states).map(({ id, text, isAnswer }, index) => {
    const name = requireName(id, PR_RULES_FILE, `the id of entry ${index + 1} in states`);
    if (typeof isAnswer !== "boolean") {
      throw new Error(
        `${PR_RULES_FILE} in melodic-software/standards does not say with true or false whether the state with the id "${name}" isAnswer. Fix: add it there.`,
      );
    }
    return Object.freeze({
      id: name,
      text: requireName(text, PR_RULES_FILE, `the state with the id "${name}"`),
      isAnswer,
    });
  });
}

interface RulesFiles {
  readonly policy: unknown;
  readonly contract: unknown;
}

function parsePrTextRules(policy: unknown, states: readonly TextState[]): PrTextRules {
  return {
    pullRequest: parsePrTextNames(policy),
    states: mapIds(STATE_IDS, (id) =>
      requireName(
        states.find((state) => state.id === id)?.text,
        PR_RULES_FILE,
        `the state with the id "${id}" in states`,
      ),
    ),
  };
}

export function parseTextNames({ policy, contract }: RulesFiles): TextNames {
  return Object.freeze({
    ...parsePrTextRules(policy, parseStates(policy)),
    issue: parseIssueTextNames(contract),
  });
}

export function parseTextRules({ policy, contract }: RulesFiles): TextRules {
  const states = parseStates(policy);
  return Object.freeze({
    ...parsePrTextRules(policy, states),
    issue: parseIssueTextRules(contract),
    requiredPrSections: parseRequiredPrSections(policy),
    openStates: Object.freeze(states.filter((state) => !state.isAnswer)),
  });
}
