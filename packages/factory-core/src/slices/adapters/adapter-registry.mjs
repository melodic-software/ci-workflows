/**
 * YAGNI AgentAdapter registry: ships ONLY the 2 concrete implementations
 * (`claude` + `custom-command`). Zero speculative provider shims.
 */

import { createClaudeAdapter } from "./claude-adapter.mjs";
import { createCustomCommandAdapter } from "./custom-command-adapter.mjs";

/** @typedef {import("../../shared/types.js").AgentAdapter} AgentAdapter */
/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */

export const SUPPORTED_PROVIDERS = Object.freeze(["claude", "custom-command"]);

/**
 * Resolve one of the two supported AgentAdapters by providerId.
 * @param {{
 *   readonly providerId: "claude" | "custom-command";
 *   readonly binary?: string;
 *   readonly command?: readonly string[];
 *   readonly runProcess?: ProcessRunner;
 *   readonly hasBwrap?: () => boolean;
 * }} spec
 * @returns {AgentAdapter}
 */
export function resolveAgentAdapter(spec) {
  if (spec.providerId === "claude") {
    return createClaudeAdapter({
      ...(spec.binary !== undefined ? { binary: spec.binary } : {}),
      ...(spec.runProcess !== undefined ? { runProcess: spec.runProcess } : {}),
      ...(spec.hasBwrap !== undefined ? { hasBwrap: spec.hasBwrap } : {}),
    });
  }
  if (spec.providerId === "custom-command") {
    if (!spec.command || spec.command.length === 0) {
      throw new TypeError(
        'custom-command adapter requires a non-empty "command" argv array',
      );
    }
    return createCustomCommandAdapter({
      command: spec.command,
      ...(spec.runProcess !== undefined ? { runProcess: spec.runProcess } : {}),
      ...(spec.hasBwrap !== undefined ? { hasBwrap: spec.hasBwrap } : {}),
    });
  }
  throw new RangeError(
    `unsupported agent provider "${String(spec.providerId)}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
  );
}
