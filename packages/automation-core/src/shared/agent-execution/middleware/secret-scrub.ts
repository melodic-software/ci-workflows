/**
 * Step 7 innermost middleware: recursively gathers credential secret strings and masks stdout/stderr
 * BEFORE any parser, outcome writer, or telemetry exporter inspects execution output.
 */

import { collectSecretValues } from "#shared/secrets/index.ts";
import { scrubCredentials } from "../security.ts";
import type { ExecutionMiddleware } from "./types.ts";

export const withSecretScrub: ExecutionMiddleware = async (ctx, next) => {
  const secretSet = new Set<string>(
    collectSecretValues(ctx.invocation.credential),
  );
  if (ctx.mcpSecrets !== undefined) {
    for (const val of Object.values(ctx.mcpSecrets)) {
      if (val !== "") {
        secretSet.add(val);
      }
    }
  }
  ctx.secretsToScrub = Object.freeze(
    [...secretSet].sort((left, right) => right.length - left.length),
  );

  try {
    await next();
  } finally {
    if (ctx.transportResponse !== undefined) {
      ctx.transportResponse = Object.freeze({
        ...ctx.transportResponse,
        stdout: scrubCredentials(
          ctx.transportResponse.stdout,
          ctx.secretsToScrub,
        ),
        stderr: scrubCredentials(
          ctx.transportResponse.stderr,
          ctx.secretsToScrub,
        ),
      });
    }
  }
};
