import defaults from "./review-policy.json" with { type: "json" };
import type { Rejection, ReviewPolicy } from "./types.ts";
import {
  type FieldReader,
  type FieldReaders,
  NUMBER_IN_RANGE,
  parseSection,
  readInteger,
  readWhen,
} from "./validators.ts";

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = Object.freeze(defaults);

export const REVIEW_POLICY_RANGES = Object.freeze({
  maxRepairRounds: { min: 0, max: 3 },
  authorCooldownMinutes: { min: 0, max: 1440 },
  maxPushFailuresPerCommit: { min: 1, max: 10 },
  riskConfidence: { min: 0, max: 1 },
  dependabotReviewsPerDay: { min: 1, max: 100 },
  convergeAfterRound: { min: 1, max: 20 },
} satisfies Record<keyof ReviewPolicy, { readonly min: number; readonly max: number }>);

export const REVIEW_POLICY_NAMES = Object.freeze(
  Object.keys(REVIEW_POLICY_RANGES) as (keyof ReviewPolicy)[],
);

const describeRange = (name: keyof ReviewPolicy): string =>
  `${name} (${REVIEW_POLICY_RANGES[name].min} to ${REVIEW_POLICY_RANGES[name].max})`;

const readUnitInterval: FieldReader<number> = readWhen(
  (value): value is number => typeof value === "number" && value >= 0 && value <= 1,
  { ...NUMBER_IN_RANGE, expected: "a number from 0 to 1", code: "out-of-range" },
);

const READERS: FieldReaders<ReviewPolicy> = {
  maxRepairRounds: readInteger(REVIEW_POLICY_RANGES.maxRepairRounds),
  authorCooldownMinutes: readInteger(REVIEW_POLICY_RANGES.authorCooldownMinutes),
  maxPushFailuresPerCommit: readInteger(REVIEW_POLICY_RANGES.maxPushFailuresPerCommit),
  riskConfidence: readUnitInterval,
  dependabotReviewsPerDay: readInteger(REVIEW_POLICY_RANGES.dependabotReviewsPerDay),
  convergeAfterRound: readInteger(REVIEW_POLICY_RANGES.convergeAfterRound),
};

const unknownValueMessage = (name: string): string =>
  `Unknown review policy value "${name}". Fix: use one of ${REVIEW_POLICY_NAMES.map(describeRange).join(", ")}. Not a fix: deleting it, because the default then applies`;

export function parseReviewPolicy(raw: unknown, rejections: Rejection[]): ReviewPolicy {
  const overrides = parseSection<Partial<ReviewPolicy>>(
    raw,
    "reviewPolicy",
    READERS,
    unknownValueMessage,
    rejections,
  );
  return Object.freeze({ ...DEFAULT_REVIEW_POLICY, ...overrides });
}

const MOVED_SETTINGS: ReadonlyMap<string, keyof ReviewPolicy> = new Map([
  ["activeAuthorCooldownMinutes", "authorCooldownMinutes"],
  ["confidenceThreshold", "riskConfidence"],
  ["convergeAfterRound", "convergeAfterRound"],
]);

export function movedSettingMessage(key: string): string | undefined {
  const name = MOVED_SETTINGS.get(key);
  return name === undefined
    ? undefined
    : `"${key}" is no longer a setting of a stage. Fix: move its value to the top-level block reviewPolicy as ${describeRange(name)}. Not a fix: deleting it, because the default then applies`;
}
