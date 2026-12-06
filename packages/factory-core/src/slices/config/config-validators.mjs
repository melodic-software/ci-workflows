/**
 * Pure-JS section parsers for `.factory.json` (`runner`, `checks`, `stages`, `routing`).
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG } from "./config-defaults.mjs";
import {
  applyVerifierRoutingPolicy,
  validateStageModelAndEscalation,
} from "./routing-policy.mjs";

/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").CheckTool} CheckTool */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */
/** @typedef {import("../../shared/types.js").StageRoutingConfig} StageRoutingConfig */

const ALLOWED_LANGUAGES = new Set([
  "shell",
  "javascript",
  "typescript",
  "python",
  "dotnet",
  "go",
  "powershell",
  "markdown",
  "yaml",
]);
const ALLOWED_CHECK_TOOLS = new Set([
  "shfmt",
  "typos",
  "ruff",
  "shellcheck",
  "zip",
]);
const BOT_LOGIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}(?:\[bot\])?$/u;
const ALLOWED_ADAPTERS = new Set([
  "claude",
  "codex",
  "gemini",
  "custom-command",
]);
const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "max"]);
const ALLOWED_MODES = new Set(["deterministic", "tiered", "llm"]);
const ALLOWED_BIDI = new Set(["off", "warn", "error"]);
const RUNNER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const PROMPT_PATH_PATTERN =
  /^(?:\.github\/prompts|packages\/factory-core\/src\/slices\/[a-z0-9-]+)\/[a-z0-9][a-z0-9-]*\.md$/u;

export class ConfigValidationError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {string} field @returns {Record<string, unknown>} */
export function expectRecord(value, field) {
  if (!isRecord(value)) {
    throw new ConfigValidationError(`${field} must be a JSON object`);
  }
  return value;
}

/** @param {Record<string, unknown>} obj @param {ReadonlySet<string>} allowed @param {string} field */
export function assertAllowedKeys(obj, allowed, field) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ConfigValidationError(`${field} has unknown key "${key}"`);
    }
  }
}

/** @param {unknown} value @param {ReadonlySet<string>} allowed @param {string} message */
function assertEnum(value, allowed, message) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new ConfigValidationError(message);
  }
}

/** @param {unknown} value @param {string} message */
function assertPositiveInt(value, message) {
  if (!Number.isInteger(value) || /** @type {number} */ (value) < 1) {
    throw new ConfigValidationError(message);
  }
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["runner"]} */
export function parseRunner(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.runner;
  const obj = expectRecord(raw, "runner");
  assertAllowedKeys(obj, new Set(["default", "privateMicroMint"]), "runner");
  const def = obj.default ?? DEFAULT_FACTORY_CONFIG.runner.default;
  const micro =
    obj.privateMicroMint ?? DEFAULT_FACTORY_CONFIG.runner.privateMicroMint;
  if (typeof def !== "string" || !RUNNER_PATTERN.test(def)) {
    throw new ConfigValidationError("runner.default must be a valid label");
  }
  if (typeof micro !== "string" || !RUNNER_PATTERN.test(micro)) {
    throw new ConfigValidationError(
      "runner.privateMicroMint must be a valid label",
    );
  }
  return Object.freeze({ default: def, privateMicroMint: micro });
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["checks"]} */
export function parseChecks(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.checks;
  const obj = expectRecord(raw, "checks");
  assertAllowedKeys(
    obj,
    new Set(["languages", "tools", "affectedTestCommand", "ratchets"]),
    "checks",
  );
  let languages = DEFAULT_FACTORY_CONFIG.checks.languages;
  if (obj.languages !== undefined) {
    if (!Array.isArray(obj.languages)) {
      throw new ConfigValidationError("checks.languages must be an array");
    }
    for (const lang of obj.languages) {
      if (typeof lang !== "string" || !ALLOWED_LANGUAGES.has(lang)) {
        throw new ConfigValidationError(
          `checks.languages contains unsupported language "${String(lang)}"`,
        );
      }
    }
    languages = Object.freeze([...new Set(obj.languages)]);
  }
  let tools = DEFAULT_FACTORY_CONFIG.checks.tools;
  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) {
      throw new ConfigValidationError("checks.tools must be an array");
    }
    for (const tool of obj.tools) {
      if (typeof tool !== "string" || !ALLOWED_CHECK_TOOLS.has(tool)) {
        throw new ConfigValidationError(
          `checks.tools contains unsupported tool "${String(tool)}"`,
        );
      }
    }
    tools = Object.freeze(/** @type {CheckTool[]} */ ([...new Set(obj.tools)]));
  }
  const baseRatchets = DEFAULT_FACTORY_CONFIG.checks.ratchets;
  let ratchets = baseRatchets;
  if (obj.ratchets !== undefined) {
    const rawRatchets = expectRecord(obj.ratchets, "checks.ratchets");
    assertAllowedKeys(
      rawRatchets,
      new Set([
        "maxInlineRunLines",
        "maxParams",
        "bidiUnicode",
        "contextBudgetsKb",
      ]),
      "checks.ratchets",
    );
    const maxInlineRunLines =
      rawRatchets.maxInlineRunLines ?? baseRatchets.maxInlineRunLines;
    const maxParams = rawRatchets.maxParams ?? baseRatchets.maxParams;
    const bidiUnicode = rawRatchets.bidiUnicode ?? baseRatchets.bidiUnicode;
    assertPositiveInt(
      maxInlineRunLines,
      "checks.ratchets.maxInlineRunLines must be a positive integer",
    );
    assertPositiveInt(
      maxParams,
      "checks.ratchets.maxParams must be a positive integer",
    );
    assertEnum(
      bidiUnicode,
      ALLOWED_BIDI,
      "checks.ratchets.bidiUnicode must be off, warn, or error",
    );
    const budgets = { ...baseRatchets.contextBudgetsKb };
    if (rawRatchets.contextBudgetsKb !== undefined) {
      const budgetMap = expectRecord(
        rawRatchets.contextBudgetsKb,
        "checks.ratchets.contextBudgetsKb",
      );
      for (const [key, val] of Object.entries(budgetMap)) {
        assertPositiveInt(
          val,
          `checks.ratchets.contextBudgetsKb.${key} must be a positive integer`,
        );
        budgets[key] = /** @type {number} */ (val);
      }
    }
    ratchets = Object.freeze({
      maxInlineRunLines: /** @type {number} */ (maxInlineRunLines),
      maxParams: /** @type {number} */ (maxParams),
      bidiUnicode: /** @type {"off" | "warn" | "error"} */ (bidiUnicode),
      contextBudgetsKb: Object.freeze(budgets),
    });
  }
  if (obj.affectedTestCommand !== undefined) {
    if (
      typeof obj.affectedTestCommand !== "string" ||
      obj.affectedTestCommand.trim() === ""
    ) {
      throw new ConfigValidationError(
        "checks.affectedTestCommand must be a non-empty string",
      );
    }
    return Object.freeze({
      languages,
      tools,
      affectedTestCommand: obj.affectedTestCommand,
      ratchets,
    });
  }
  return Object.freeze({ languages, tools, ratchets });
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["reviewers"]} */
export function parseReviewers(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.reviewers;
  const obj = expectRecord(raw, "reviewers");
  assertAllowedKeys(obj, new Set(["trustedBots"]), "reviewers");
  if (obj.trustedBots === undefined) return DEFAULT_FACTORY_CONFIG.reviewers;
  if (!Array.isArray(obj.trustedBots)) {
    throw new ConfigValidationError("reviewers.trustedBots must be an array");
  }
  /** @type {string[]} */
  const normalized = [];
  const seen = new Set();
  for (const bot of obj.trustedBots) {
    if (typeof bot !== "string" || !BOT_LOGIN_PATTERN.test(bot.trim())) {
      throw new ConfigValidationError(
        `reviewers.trustedBots contains invalid bot login "${String(bot)}"`,
      );
    }
    const base = bot
      .trim()
      .replace(/\[bot\]$/iu, "")
      .toLowerCase();
    if (!seen.has(base)) {
      seen.add(base);
      normalized.push(base);
    }
  }
  return Object.freeze({ trustedBots: Object.freeze(normalized) });
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["stages"]} */
export function parseStages(raw) {
  /** @type {Record<string, { readonly enabled: boolean }>} */
  const merged = { ...DEFAULT_FACTORY_CONFIG.stages };
  if (raw === undefined) return Object.freeze(merged);
  const obj = expectRecord(raw, "stages");
  assertAllowedKeys(
    obj,
    new Set(Object.keys(DEFAULT_FACTORY_CONFIG.stages)),
    "stages",
  );
  for (const [name, entry] of Object.entries(obj)) {
    const toggle = expectRecord(entry, `stages.${name}`);
    assertAllowedKeys(toggle, new Set(["enabled"]), `stages.${name}`);
    if (toggle.enabled !== undefined && typeof toggle.enabled !== "boolean") {
      throw new ConfigValidationError(`stages.${name}.enabled must be boolean`);
    }
    merged[name] = Object.freeze({
      enabled: toggle.enabled ?? merged[name]?.enabled ?? false,
    });
  }
  return Object.freeze(merged);
}

/**
 * @param {unknown} raw
 * @param {Readonly<Record<string, { readonly enabled: boolean }>> | undefined} [stageToggles]
 * @returns {ResolvedFactoryConfig["routing"]}
 */
export function parseRouting(
  raw,
  stageToggles = DEFAULT_FACTORY_CONFIG.stages,
  options = {},
) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.routing;
  const obj = expectRecord(raw, "routing");
  assertAllowedKeys(obj, new Set(["defaultAdapter", "stages"]), "routing");
  const defaultAdapter =
    obj.defaultAdapter ?? DEFAULT_FACTORY_CONFIG.routing.defaultAdapter;
  if (
    typeof defaultAdapter !== "string" ||
    !ALLOWED_ADAPTERS.has(defaultAdapter)
  ) {
    throw new ConfigValidationError(
      'routing.defaultAdapter must be "claude", "codex", "gemini", or "custom-command"',
    );
  }
  /** @type {Record<string, StageRoutingConfig>} */
  const stages = {};
  if (obj.stages !== undefined) {
    const stageMap = expectRecord(obj.stages, "routing.stages");
    const allowedKeys = new Set([
      "enabled",
      "adapter",
      "command",
      "model",
      "effort",
      "maxTurns",
      "prompt",
      "mode",
      "escalateOn",
      "skipPaths",
      "prePushSimplify",
    ]);
    for (const [stageName, entry] of Object.entries(stageMap)) {
      const stageCfg = expectRecord(entry, `routing.stages.${stageName}`);
      assertAllowedKeys(stageCfg, allowedKeys, `routing.stages.${stageName}`);
      if (stageCfg.adapter !== undefined) {
        assertEnum(
          stageCfg.adapter,
          ALLOWED_ADAPTERS,
          `routing.stages.${stageName}.adapter must be "claude", "codex", "gemini", or "custom-command"`,
        );
      }
      const effectiveAdapter = /** @type {AgentProviderId} */ (
        stageCfg.adapter ?? defaultAdapter
      );
      const modelOrEscalationErr = validateStageModelAndEscalation(
        stageName,
        stageCfg,
        effectiveAdapter,
      );
      if (modelOrEscalationErr !== null) {
        throw new ConfigValidationError(modelOrEscalationErr);
      }
      if (stageCfg.effort !== undefined) {
        assertEnum(
          stageCfg.effort,
          ALLOWED_EFFORTS,
          `routing.stages.${stageName}.effort is invalid`,
        );
      }
      if (stageCfg.mode !== undefined) {
        assertEnum(
          stageCfg.mode,
          ALLOWED_MODES,
          `routing.stages.${stageName}.mode is invalid`,
        );
      }
      if (
        stageCfg.prompt !== undefined &&
        (typeof stageCfg.prompt !== "string" ||
          !PROMPT_PATH_PATTERN.test(stageCfg.prompt))
      ) {
        throw new ConfigValidationError(
          `routing.stages.${stageName}.prompt must match .github/prompts/<lane>.md or packages/factory-core/src/slices/<slice>/<lane>.md`,
        );
      }
      if (
        stageCfg.command !== undefined &&
        (!Array.isArray(stageCfg.command) ||
          stageCfg.command.length === 0 ||
          stageCfg.command.some(
            (part) => typeof part !== "string" || part.trim() === "",
          ))
      ) {
        throw new ConfigValidationError(
          `routing.stages.${stageName}.command must be a non-empty string array`,
        );
      }
      stages[stageName] = Object.freeze(
        /** @type {StageRoutingConfig} */ ({ ...stageCfg }),
      );
    }
  }
  const typedAdapter = /** @type {AgentProviderId} */ (defaultAdapter);
  const policy = applyVerifierRoutingPolicy(
    typedAdapter,
    stages,
    stageToggles,
    options,
  );
  if (policy.violations.length > 0) {
    throw new ConfigValidationError(
      /** @type {string} */ (policy.violations[0]),
    );
  }
  return Object.freeze({
    defaultAdapter: typedAdapter,
    stages: Object.freeze(policy.stages),
  });
}
