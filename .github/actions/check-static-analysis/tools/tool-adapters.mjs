import { AST_GREP, checkAstGrep } from "./ast-grep.mjs";
import { BIOME, checkBiome } from "./biome.mjs";
import { COMPLEXIPY, checkComplexipy } from "./complexipy.mjs";
import { checkGdscript, GDLINT } from "./gdscript.mjs";
import { checkGltf } from "./gltf.mjs";
import { checkGolangci, GOLANGCI_LINT } from "./golangci.mjs";
import { checkHadolint, HADOLINT } from "./hadolint.mjs";
import { checkJq } from "./jq.mjs";
import { checkKnip, KNIP } from "./knip.mjs";
import { checkOsvScanner, OSV_SCANNER } from "./osv.mjs";
import { checkRuff, RUFF } from "./ruff.mjs";
import { checkSqruff, SQRUFF } from "./sqruff.mjs";
import { checkTombi, TOMBI } from "./tombi.mjs";
import { checkTy, TY } from "./ty.mjs";
import { checkYamllint, YAMLLINT } from "./yamllint.mjs";

export const TOOL_ADAPTERS = {
  "osv-scanner": { check: checkOsvScanner, pin: OSV_SCANNER },
  biome: { check: checkBiome, pin: BIOME },
  ruff: { check: checkRuff, pin: RUFF },
  complexipy: { check: checkComplexipy, pin: COMPLEXIPY },
  golangci: { check: checkGolangci, pin: GOLANGCI_LINT },
  knip: { check: checkKnip, pin: KNIP },
  "ast-grep": { check: checkAstGrep, pin: AST_GREP },
  ty: { check: checkTy, pin: TY },
  hadolint: { check: checkHadolint, pin: HADOLINT },
  yamllint: { check: checkYamllint, pin: YAMLLINT },
  tombi: { check: checkTombi, pin: TOMBI },
  gdscript: { check: checkGdscript, pin: GDLINT },
  sqruff: { check: checkSqruff, pin: SQRUFF },
  jq: { check: checkJq },
  gltf: { check: checkGltf },
};

export const TOOL_PINS = Object.fromEntries(
  Object.entries(TOOL_ADAPTERS).flatMap(([tool, { pin }]) => (pin ? [[tool, pin]] : [])),
);
