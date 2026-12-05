/**
 * External sandbox middleware (`withExternalSandbox`):
 * Centralizes `mode: "external"` assertions and fail-closed `buildSandboxCommand` wrapping
 * across all concrete adapters (eliminating duplicated per-adapter sandbox boilerplate).
 */

import { err, ok } from "../../../shared/result.ts";
import type { AgentProviderId, SandboxPolicy } from "../../../shared/types.ts";
import { ADAPTER_ERROR_CODES, SANDBOX_MODES } from "../adapter-constants.mjs";
import { SecurityGuardError } from "../adapter-security.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";
import { buildSandboxCommand } from "../sandbox-command.mjs";

export interface ExternalSandboxMiddlewareOptions {
  readonly providerId: AgentProviderId;
  readonly providerLabel?: string;
  readonly requireExternal?: boolean;
  readonly egressDescription?: string;
  readonly binary?: string;
  readonly fixedArgs?: readonly string[];
  readonly hasBwrap?: () => boolean;
  readonly bwrapBinary?: string;
}

/**
 * Assert that a cloud-API adapter runs under `sandbox.mode === "external"`.
 * Offline `bwrap --unshare-net` blocks API egress and cannot filter hostnames.
 */
export function assertExternalSandbox(
  policy: SandboxPolicy,
  options: Pick<
    ExternalSandboxMiddlewareOptions,
    "providerId" | "providerLabel" | "egressDescription"
  >,
): void {
  const mode = policy.mode ?? SANDBOX_MODES.BWRAP;
  if (mode !== SANDBOX_MODES.EXTERNAL) {
    const label = options.providerLabel ?? `${options.providerId}Adapter`;
    const egress = options.egressDescription ?? "provider API egress";
    throw new SecurityGuardError(
      `${options.providerId}-requires-external-sandbox`,
      `${label} requires sandbox.mode === "external" (got "${String(mode)}"): offline bwrap (--unshare-net) blocks ${egress}`,
    );
  }
}

/**
 * Compose fail-closed sandbox enforcement for both `prepareSandbox` and `invoke`.
 * Rejects policy violations with `policy-denied` before any temp directory or subprocess runs.
 */
export function withExternalSandbox(
  options: ExternalSandboxMiddlewareOptions,
): AgentMiddleware {
  const requireExternal = options.requireExternal ?? false;
  const sandboxOpts = {
    ...(options.hasBwrap !== undefined ? { hasBwrap: options.hasBwrap } : {}),
    ...(options.bwrapBinary !== undefined
      ? { bwrapBinary: options.bwrapBinary }
      : {}),
  };

  const enforcePolicy = (
    policy: SandboxPolicy,
    command: string,
    args: readonly string[],
  ) => {
    if (requireExternal) {
      assertExternalSandbox(policy, options);
    }
    return buildSandboxCommand(policy, command, args, sandboxOpts);
  };

  const middleware: AgentMiddleware = async function externalSandboxMiddleware(
    ctx,
    next,
  ) {
    const command =
      ctx.commandSpec?.command ?? options.binary ?? ctx.providerId;
    const args = ctx.commandSpec?.args ?? options.fixedArgs ?? [];
    try {
      const wrapped = enforcePolicy(ctx.request.sandbox, command, args);
      ctx.sandboxCommand = wrapped;
    } catch (error) {
      return err({
        code: ADAPTER_ERROR_CODES.POLICY_DENIED,
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      });
    }
    return next(ctx);
  };

  middleware.prepareSandbox = async (policy, nextPrepare) => {
    const command = options.binary ?? options.providerId;
    const args = options.fixedArgs ?? [];
    try {
      enforcePolicy(policy, command, args);
    } catch (error) {
      return err({
        code: ADAPTER_ERROR_CODES.POLICY_DENIED,
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      });
    }
    if (nextPrepare) {
      return nextPrepare(policy);
    }
    return ok(undefined);
  };

  return middleware;
}
