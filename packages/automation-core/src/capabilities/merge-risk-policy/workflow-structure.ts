import type { WorkflowDocuments } from "./types.ts";

type YamlMapping = Readonly<Record<string, unknown>>;

interface KeyedStep {
  readonly key: string;
  readonly step: YamlMapping;
}

interface Leaf {
  readonly path: string;
  readonly text: string;
}

const PARALLEL_KEY = "parallel";
const STEPS_KEY = "steps";

const isCollection = (value: unknown): boolean => value !== null && typeof value === "object";

export function asMapping(value: unknown): YamlMapping {
  return isCollection(value) && !Array.isArray(value) ? (value as YamlMapping) : {};
}

export function asList(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function flattenSteps(steps: unknown): readonly YamlMapping[] {
  return asList(steps).flatMap((entry) => {
    const { [PARALLEL_KEY]: grouped, ...step } = asMapping(entry);
    const own = grouped === undefined || Object.keys(step).length > 0 ? [step] : [];
    return [...own, ...flattenSteps(grouped)];
  });
}

function identifyStep(step: YamlMapping): string {
  const action = String(step.uses ?? "").split("@")[0];
  return JSON.stringify([step.id, step.name, action, step.run]);
}

function keySteps(steps: unknown): readonly KeyedStep[] {
  const flattened = flattenSteps(steps);
  const identities = flattened.map(identifyStep);
  return flattened.map((step, index) => {
    const identity = identities[index] ?? "";
    const isUnique = identities.indexOf(identity) === identities.lastIndexOf(identity);
    return { key: isUnique ? identity : JSON.stringify(step), step };
  });
}

function collectNested(path: string, key: string, value: unknown, leaves: Leaf[]): void {
  if (key === STEPS_KEY) {
    for (const { key: stepKey, step } of keySteps(value)) {
      collectLeaves(`${path}/${stepKey}`, step, leaves);
    }
  } else if (isCollection(value)) {
    collectLeaves(path, value, leaves);
  }
}

function collectLeaves(path: string, node: unknown, leaves: Leaf[]): void {
  const entries: readonly (readonly [string, string, unknown])[] = Array.isArray(node)
    ? node.map((item) => ["[]", "- ", item])
    : Object.entries(asMapping(node)).map(([key, value]) => [key, `${key}: `, value]);
  for (const [key, prefix, value] of entries) {
    const child = `${path}/${key}`;
    leaves.push({ path: child, text: `${prefix}${isCollection(value) ? "" : (value ?? "")}` });
    collectNested(child, key, value, leaves);
  }
}

function listLeaves(document: unknown): readonly Leaf[] {
  const leaves: Leaf[] = [];
  collectLeaves("", document, leaves);
  return leaves;
}

const identifyLeaf = ({ path, text }: Leaf): string => `${path}\n${text}`;

export function hasNewMatchingLine(
  { base, head }: WorkflowDocuments,
  matches: (line: string) => boolean,
): boolean {
  const known = new Set(listLeaves(base).map(identifyLeaf));
  return listLeaves(head).some(
    (leaf) => !known.has(identifyLeaf(leaf)) && leaf.text.split("\n").some(matches),
  );
}
