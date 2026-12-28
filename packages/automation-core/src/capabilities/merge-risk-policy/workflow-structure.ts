import type { WorkflowDocuments } from "./types.ts";

type YamlMapping = Readonly<Record<string, unknown>>;

interface FlatStep {
  readonly entry: YamlMapping;
  readonly step: YamlMapping;
  readonly group: YamlMapping;
}

interface KeyedStep {
  readonly key: string;
  readonly step: YamlMapping;
}

interface Leaf {
  readonly path: string;
  readonly text: string;
}

const PARALLEL_KEY = "parallel";
const STEP_LIST_PATH_RE = /^\/(?:jobs\/[^/]+|runs)\/steps$/u;

const isCollection = (value: unknown): boolean => value !== null && typeof value === "object";

export function asMapping(value: unknown): YamlMapping {
  return isCollection(value) && !Array.isArray(value) ? (value as YamlMapping) : {};
}

export function asList(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function flattenSteps(steps: unknown, group: YamlMapping = {}): readonly FlatStep[] {
  return asList(steps).flatMap((item) => {
    const entry = asMapping(item);
    const { [PARALLEL_KEY]: grouped, ...step } = entry;
    const own =
      grouped === undefined || Object.keys(step).length > 0 ? [{ entry, step, group }] : [];
    return [...own, ...flattenSteps(grouped, step)];
  });
}

function identifyStep(entry: YamlMapping): string {
  if (entry[PARALLEL_KEY] !== undefined) {
    const fields = Object.entries(entry).sort(([left], [right]) => left.localeCompare(right));
    return JSON.stringify(fields);
  }
  const action = String(entry.uses ?? "").split("@")[0];
  return JSON.stringify([entry.id, entry.name, action, entry.run]);
}

function keySteps(steps: unknown): readonly KeyedStep[] {
  const flattened = flattenSteps(steps);
  const identities = flattened.map(({ entry }) => identifyStep(entry));
  return flattened.map(({ entry, step, group }, index) => {
    const identity = identities[index] ?? "";
    const isUnique = identities.indexOf(identity) === identities.lastIndexOf(identity);
    return { key: isUnique ? identity : JSON.stringify([group, entry]), step };
  });
}

function collectNested(path: string, value: unknown, leaves: Leaf[]): void {
  if (STEP_LIST_PATH_RE.test(path)) {
    for (const { key: stepKey, step } of keySteps(value)) {
      collectLeaves(`${path}/${stepKey}`, step, leaves);
    }
  } else if (isCollection(value)) {
    collectLeaves(path, value, leaves);
  }
}

function collectLeaves(path: string, node: unknown, leaves: Leaf[]): void {
  const entries: readonly (readonly [string, string, unknown])[] = Array.isArray(node)
    ? node.map((item) => [`[${JSON.stringify(item)}]`, "- ", item])
    : Object.entries(asMapping(node)).map(([key, value]) => [key, `${key}: `, value]);
  for (const [key, prefix, value] of entries) {
    const child = `${path}/${key}`;
    leaves.push({ path: child, text: `${prefix}${isCollection(value) ? "" : (value ?? "")}` });
    collectNested(child, value, leaves);
  }
}

export function listLeaves(document: unknown): readonly Leaf[] {
  const leaves: Leaf[] = [];
  collectLeaves("", document, leaves);
  return leaves;
}

const identifyLeaf = ({ path, text }: Leaf): string => `${path}\n${text}`;

/**
 * Finds a matching line whose place is new. A place is the keys that lead to the line, and for a step
 * its `id`, `name`, action without version, and `run` text. Not seen: new steps in a job that already
 * had the permission, and other inputs of a step that keeps its name and command.
 */
export function hasNewMatchingLine(
  { base, head }: WorkflowDocuments,
  matches: (line: string) => boolean,
): boolean {
  const unmatched = listLeaves(base).map(identifyLeaf);
  const isMatching = ({ text }: Leaf) => text.split("\n").some(matches);
  return listLeaves(head)
    .filter(isMatching)
    .map(identifyLeaf)
    .some((leaf) => {
      const index = unmatched.indexOf(leaf);
      if (index >= 0) unmatched.splice(index, 1);
      return index < 0;
    });
}
