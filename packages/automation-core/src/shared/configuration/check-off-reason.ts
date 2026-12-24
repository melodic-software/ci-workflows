import type { Rejection } from "./types.ts";
import { isPlainObject, readCheckSwitch } from "./validators.ts";

const REASON_PATTERN =
  /^(?:outside-limit|false-positive|owner-keep): (?=\S).*[A-Za-z]{2}.*https?:\/\/\S/u;
const REASON_FORM =
  '"<category>: <why>: <link to the evidence>", where the category is outside-limit, false-positive or owner-keep';

export function parseRuleOffReason(
  reason: string,
  path: string,
  rejections: Rejection[],
): string | undefined {
  if (REASON_PATTERN.test(reason)) return reason.trim();
  rejections.push({
    path: `${path}.reason`,
    message: `Expected ${REASON_FORM}, beside "rule". Fix: correct the code that breaks the rule and remove the entry; only when a category applies, write its reason in this form. Not a fix: a reason that is not true, or removing "rule", which leaves out the files for every rule`,
    code: "invalid-reason",
  });
  return undefined;
}

export function parseCheckOffReason(
  raw: Readonly<Record<string, unknown>>,
  path: string,
  rejections: Rejection[],
): string | undefined {
  const { enabled, reason } = raw;
  if (reason === undefined) return undefined;
  if (typeof enabled !== "boolean" || enabled) {
    rejections.push({
      path: `${path}.reason`,
      message:
        'Expected "reason" only beside "enabled": false. Fix: delete the reason, because the check runs. Not a fix: switching the check off',
      code: "unexpected-reason",
    });
    return undefined;
  }
  if (typeof reason === "string" && REASON_PATTERN.test(reason)) return reason;
  rejections.push({
    path: `${path}.reason`,
    message: `Expected ${REASON_FORM}. Fix: switch the check on and correct what it reports; only when a category applies, write its reason in this form. Not a fix: a reason that is not true`,
    code: "invalid-reason",
  });
  return undefined;
}

export function parseCheckSwitch(
  value: unknown,
  path: string,
  rejections: Rejection[],
): boolean | undefined {
  if (!isPlainObject(value)) return readCheckSwitch(value, path, rejections);
  const isComplete =
    value.reason !== undefined &&
    Object.keys(value).every((key) => key === "enabled" || key === "reason");
  if (!isComplete) {
    rejections.push({
      path,
      message:
        'Expected true, false, or {"enabled": false, "reason": "..."}. Fix: write exactly these two keys. Not a fix: a placeholder reason',
      code: "invalid-object",
    });
    return undefined;
  }
  return parseCheckOffReason(value, path, rejections) === undefined ? undefined : false;
}
