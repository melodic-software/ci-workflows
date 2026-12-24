import { AST_GREP } from "./ast-grep.mjs";
import { BIOME } from "./biome.mjs";
import { GOLANGCI_LINT } from "./golangci.mjs";
import { HADOLINT } from "./hadolint.mjs";
import { KNIP } from "./knip.mjs";
import { OSV_SCANNER } from "./osv.mjs";
import { RUFF } from "./ruff.mjs";
import { TOMBI } from "./tombi.mjs";
import { TY } from "./ty.mjs";
import { VULTURE } from "./vulture.mjs";
import { YAMLLINT } from "./yamllint.mjs";

export const TOOL_PINS = {
  "ast-grep": AST_GREP,
  biome: BIOME,
  golangci: GOLANGCI_LINT,
  hadolint: HADOLINT,
  knip: KNIP,
  "osv-scanner": OSV_SCANNER,
  ruff: RUFF,
  tombi: TOMBI,
  ty: TY,
  vulture: VULTURE,
  yamllint: YAMLLINT,
};
