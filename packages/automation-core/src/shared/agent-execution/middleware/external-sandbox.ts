/**
 * Step 7 middleware: wraps process commands in Bubblewrap when enabled (protecting `.git/hooks`,
 * `.git/config`, and read-only mounts) or preserves direct execution inside external container sandboxes.
 */

import { buildSandboxCommand } from "../sandbox.ts";
import type { ExecutionMiddleware } from "./types.ts";

export const withExternalSandbox: ExecutionMiddleware = async (ctx, next) => {
  const usesNativeClaudeSandbox =
    ctx.harness === "claude-code" && ctx.invocation.sandbox.mode !== "external";
  if (
    !usesNativeClaudeSandbox &&
    ctx.transportRequest.kind === "process" &&
    ctx.transportRequest.command !== undefined
  ) {
    const wrapped = buildSandboxCommand({
      command: ctx.transportRequest.command,
      args: ctx.transportRequest.args ?? [],
      sandbox: ctx.invocation.sandbox,
      bwrapBinary: ctx.bwrapBinary,
    });
    ctx.transportRequest = Object.freeze({
      ...ctx.transportRequest,
      command: wrapped.command,
      args: wrapped.args,
    });
  }
  await next();
};
