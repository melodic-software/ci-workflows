/**
 * Concrete AgentAdapter registry supporting 3 first-class presets
 * (`claude`, `codex`, `gemini`) plus generic `custom-command`.
 */

import { createClaudeAdapter } from "./claude-adapter.mjs";
import { createCodexAdapter } from "./codex-adapter.mjs";
import { createCustomCommandAdapter } from "./custom-command-adapter.mjs";
import { createGeminiAdapter } from "./gemini-adapter.mjs";
import {
  getProviderMetadata,
  PROVIDER_CATALOG,
  PROVIDER_CREDENTIAL_ENV,
  SUPPORTED_PROVIDERS,
} from "./provider-catalog.ts";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */
/** @typedef {import("./pipeline-types.ts").StandardAdapterOptions} StandardAdapterOptions */

export { PROVIDER_CATALOG, PROVIDER_CREDENTIAL_ENV, SUPPORTED_PROVIDERS };

/**
 * Declarative provider factory dispatch table (OCP: register new providers here
 * alongside `PROVIDER_CATALOG` rather than adding `if`/`case` branches).
 * @type {Readonly<Record<AgentProviderId, (spec: { readonly command?: readonly string[] }, common: StandardAdapterOptions) => AgentAdapter>>}
 */
const PROVIDER_FACTORIES = Object.freeze({
  claude: (_spec, common) => createClaudeAdapter(common),
  codex: (_spec, common) => createCodexAdapter(common),
  gemini: (_spec, common) => createGeminiAdapter(common),
  "custom-command": (spec, common) => {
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
  },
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
  const meta = getProviderMetadata(providerId);
  const command =
    stageCfg?.command && stageCfg.command.length > 0
      ? Object.freeze([...stageCfg.command])
      : undefined;
  if (meta.requiresCommand && !command) {
    throw new TypeError(
      `stage "${stageName}" selects ${providerId} without a non-empty "command" argv array`,
    );
  }
  return Object.freeze({
    providerId: meta.id,
    credentialEnvVar: meta.credentialEnvVar,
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
 *   readonly onTelemetry?: StandardAdapterOptions["onTelemetry"];
 *   readonly otelOutputFile?: string;
 *   readonly enableOtlpReceiver?: boolean;
 *   readonly otlpReceiverOptions?: StandardAdapterOptions["otlpReceiverOptions"];
 *   readonly sealTranscript?: StandardAdapterOptions["sealTranscript"];
 *   readonly lane?: string;
 *   readonly role?: string;
 *   readonly middlewares?: readonly import("./pipeline-types.ts").AgentMiddleware[];
 *   readonly now?: () => number;
 * }} spec
 * @returns {AgentAdapter}
 */
export function resolveAgentAdapter(spec) {
  const meta = getProviderMetadata(spec.providerId);
  /** @type {StandardAdapterOptions} */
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
    ...(spec.enableOtlpReceiver !== undefined
      ? { enableOtlpReceiver: spec.enableOtlpReceiver }
      : {}),
    ...(spec.otlpReceiverOptions !== undefined
      ? { otlpReceiverOptions: spec.otlpReceiverOptions }
      : {}),
    ...(spec.sealTranscript !== undefined
      ? { sealTranscript: spec.sealTranscript }
      : {}),
    ...(spec.lane !== undefined ? { lane: spec.lane } : {}),
    ...(spec.role !== undefined ? { role: spec.role } : {}),
    ...(spec.middlewares !== undefined
      ? { middlewares: spec.middlewares }
      : {}),
    ...(spec.now !== undefined ? { now: spec.now } : {}),
  };
  return PROVIDER_FACTORIES[meta.id](spec, common);
}
