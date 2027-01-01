import type { PrContractChecksConfig } from "#shared/kernel/index.ts";

import { readStringArray } from "./list-readers.ts";
import type { Rejection } from "./types.ts";
import {
  type FieldReader,
  type FieldReaders,
  NON_EMPTY_TEXT,
  parseSection,
  readBoolean,
  readInteger,
  readOneOf,
  readShapedText,
  unknownKeyMessage,
} from "./validators.ts";

const readTextList: FieldReader<readonly string[]> = (value, path, rejections) =>
  readStringArray(value, path, rejections, { mayRepeat: true, item: NON_EMPTY_TEXT });

const readText: FieldReader<string> = (value, path, rejections) =>
  readShapedText(value, path, NON_EMPTY_TEXT, rejections);

const PR_CONTRACT_READERS: FieldReaders<PrContractChecksConfig> = {
  draft: readOneOf(["allow", "refuse"]),
  exemptAuthors: readTextList,
  enforceHoldLabel: readBoolean,
  allowForks: readBoolean,
  holdLabel: readText,
  titleMode: readOneOf(["enforce", "off"]),
  types: readTextList,
  requireScope: readBoolean,
  doNotMergeLabel: readText,
  linkageMode: readOneOf(["advisory", "enforce", "off"]),
  rateLimitWaitSeconds: readInteger({ min: 0, max: 3600 }),
};

export const parsePrContractChecksConfig = (
  raw: unknown,
  rejections: Rejection[],
): PrContractChecksConfig | undefined =>
  parseSection(
    raw,
    "checks.prContract",
    PR_CONTRACT_READERS,
    (key) => unknownKeyMessage("prContract property", key),
    rejections,
  );
