/**
 * Concrete AgentAdapter registry supporting 3 first-class presets
 * (`claude`, `codex`, `gemini`) plus generic `custom-command`.
 */

import { createClaudeAdapter } from "./claude-adapter.mjs";
import {
  CODEX_DEFAULT_CREDENTIAL_ENV,
  createCodexAdapter,
} from "./codex-adapter.mjs";
import {
  CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV,
  createCustomCommandAdapter,
} from "./custom-command-adapter.mjs";
import {
  createGeminiAdapter,
  GEMINI_DEFAULT_CREDENTIAL_ENV,
} from "./gemini-adapter.mjs";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

/** @type {readonly AgentProviderId[]} */
export const SUPPORTED_PROVIDERS = Object.freeze([
  "claude",
  "codex",
  "gemini",
  "custom-command",
]);

/** @type {Readonly<Record<AgentProviderId, string>>} */
export const PROVIDER_CREDENTIAL_ENV = Object.freeze({
  claude: "ANTHROPIC_API_KEY",
  codex: CODEX_DEFAULT_CREDENTIAL_ENV,
  gemini: GEMINI_DEFAULT_CREDENTIAL_ENV,
  "custom-command": CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV,
});

/**
 * Resolve effective adapter provider, command, credential env var, and stage overrides
 * purely from a resolved `.factory.json` config and stage key.
 * @param {Pick<ResolvedFactoryConfig, "routing">} config
 * @param {string} stageName
 */
export function resolveStageAdapterConfig(config, stageName) {
  const stageCfg = config.routing.stages[stageName];
  const providerId = stageCfg?.adapter ?? config.routing.defaultAdapter;
  if (!SUPPORTED_PROVIDERS.includes(providerId)) {
    throw new RangeError(
      `unsupported agent provider "${String(providerId)}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
    );
  }
  const command =
    stageCfg?.command && stageCfg.command.length > 0
      ? Object.freeze([...stageCfg.command])
      : undefined;
  if (providerId === "custom-command" && !command) {
    throw new TypeError(
      `stage "${stageName}" selects custom-command without a non-empty "command" argv array`,
    );
  }
  return Object.freeze({
    providerId,
    credentialEnvVar: PROVIDER_CREDENTIAL_ENV[providerId],
    ...(command !== undefined ? { command } : {}),
    ...(stageCfg?.model !== undefined ? { model: stageCfg.model } : {}),
    ...(stageCfg?.effort !== undefined ? { effort: stageCfg.effort } : {}),
    ...(stageCfg?.maxTurns !== undefined
      ? { maxTurns: stageCfg.maxTurns }
      : {}),
  });
}

/**
 * Resolve one of the supported AgentAdapters by providerId.
 * @param {{
 *   readonly providerId: AgentProviderId;
 *   readonly binary?: string;
 *   readonly command?: readonly string[];
 *   readonly runProcess?: ProcessRunner;
 *   readonly hasBwrap?: () => boolean;
 *   readonly timeoutMs?: number;
 *   readonly onTelemetry?: import("./pipeline-types.ts").StandardAdapterOptions["onTelemetry"];
 *   readonly otelOutputFile?: string;
 *   readonly middlewares?: readonly import("./pipeline-types.ts").AgentMiddleware[];
 *   readonly now?: () => number;
 * }} spec
 * @returns {AgentAdapter}
 */
export function resolveAgentAdapter(spec) {
  const common = {
    ...(spec.binary !== undefined ? { binary: spec.binary } : {}),
    ...(spec.runProcess !== undefined ? { runProcess: spec.runProcess } : {}),
    ...(spec.hasBwrap !== undefined ? { hasBwrap: spec.hasBwrap } : {}),
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    ...(spec.onTelemetry !== undefined
      ? { onTelemetry: spec.onTelemetry }
      : {}),
    ...(spec.otelOutputFile !== undefined
      ? { otelOutputFile: spec.otelOutputFile }
      : {}),
    ...(spec.middlewares !== undefined
      ? { middlewares: spec.middlewares }
      : {}),
    ...(spec.now !== undefined ? { now: spec.now } : {}),
  };
  if (spec.providerId === "claude") {
    return createClaudeAdapter(common);
  }
  if (spec.providerId === "codex") {
    return createCodexAdapter(common);
  }
  if (spec.providerId === "gemini") {
    return createGeminiAdapter(common);
  }
  if (spec.providerId === "custom-command") {
    if (!spec.command || spec.command.length === 0) {
      throw new TypeError(
        'custom-command adapter requires a non-empty "command" argv array',
      );
    }
    const { binary: _ignoredBinary, ...customCommon } = common;
    return createCustomCommandAdapter({
      command: spec.command,
      ...customCommon,
    });
  }
  throw new RangeError(
    `unsupported agent provider "${String(spec.providerId)}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
  );
}
