import type { Rejection } from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  describeFound,
  ENTRY_IN_USE,
  type EnumSpec,
  isNonBlankString,
  readEnumValue,
  readRequiredText,
  rejectFound,
  type TextShape,
} from "./validators.ts";

export function acceptsList(
  value: unknown,
  path: string,
  items: string,
  rejections: Rejection[],
): value is readonly unknown[] {
  if (Array.isArray(value)) return true;
  rejectFound(
    value,
    path,
    {
      expected: `a list of ${items}`,
      fix: "write one object for each inside one pair of square brackets",
      notAFix: DEFAULT_THEN_APPLIES,
      code: "invalid-array",
    },
    rejections,
  );
  return false;
}

interface ListRules {
  readonly minItems?: number;
  readonly mayRepeat?: boolean;
  readonly item?: TextShape;
}

export const COMMAND_RULES: ListRules = { minItems: 1, mayRepeat: true };

export function readOptionalStringArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  rules?: ListRules,
): readonly string[] | undefined {
  const value = obj[key];
  return value === undefined
    ? undefined
    : readStringArray(value, `${pathPrefix}.${key}`, rejections, rules);
}

export const LIST_OF_TEXTS = {
  expected: "a list of texts",
  fix: "write each item as text inside one pair of square brackets",
  notAFix: DEFAULT_THEN_APPLIES,
  code: "invalid-string-array",
};

export const repeatedItemMessage = (item: unknown, path: string): string =>
  `${describeFound(item, path)} is already in the list. Fix: delete one of the two. Not a fix: another spelling of the same item`;

export const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export function rejectBlankItem(
  items: readonly string[],
  path: string,
  rejections: Rejection[],
): boolean {
  const blank = items.findIndex((item) => !isNonBlankString(item));
  if (blank < 0) return false;
  rejections.push({
    path: `${path}[${blank}]`,
    message:
      "Expected text, found an empty item. Fix: write the missing text, or delete the item. Not a fix: a placeholder",
    code: "invalid-string",
  });
  return true;
}

export function rejectRepeatedItem(
  items: readonly unknown[],
  path: string,
  rejections: Rejection[],
): boolean {
  const repeated = items.findIndex((item, index) => items.indexOf(item) !== index);
  if (repeated < 0) return false;
  const at = `${path}[${repeated}]`;
  rejections.push({
    path: at,
    message: repeatedItemMessage(items[repeated], at),
    code: "duplicate-items",
  });
  return true;
}

export function readStringArray(
  value: unknown,
  path: string,
  rejections: Rejection[],
  { minItems = 0, mayRepeat = false, item: itemShape }: ListRules = {},
): readonly string[] | undefined {
  if (!isTextList(value)) {
    return rejectFound(value, path, LIST_OF_TEXTS, rejections);
  }
  if (value.length < minItems) {
    rejections.push({
      path,
      message:
        "Expected at least one item, found an empty list. Fix: add an item, or delete the setting if it is optional. Not a fix: an item that names nothing",
      code: "invalid-string-array",
    });
    return undefined;
  }
  if (rejectBlankItem(value, path, rejections)) return undefined;
  if (!mayRepeat && rejectRepeatedItem(value, path, rejections)) return undefined;
  return itemShape === undefined
    ? value.map((item) => item.trim())
    : value.flatMap(
        (item, index) =>
          readRequiredText(item, `${path}[${index}]`, itemShape, ENTRY_IN_USE, rejections) ?? [],
      );
}

export function readEnumList<T extends string>(
  value: unknown,
  path: string,
  spec: EnumSpec<T>,
  rejections: Rejection[],
): readonly T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    return rejectFound(
      value,
      path,
      {
        expected: `a list that names each ${spec.label} once`,
        fix: `list any of ${spec.allowed.join(", ")} in square brackets`,
        notAFix: spec.notAFix,
        code: "invalid-array",
      },
      rejections,
    );
  }
  if (rejectRepeatedItem(value, path, rejections)) return undefined;
  return value.flatMap(
    (item, index) => readEnumValue(item, `${path}[${index}]`, spec, rejections) ?? [],
  );
}
