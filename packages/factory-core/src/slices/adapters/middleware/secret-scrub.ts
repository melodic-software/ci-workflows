/**
 * Secret scrubbing middleware (`withSecretScrub`):
 * Redacts explicit credential values and known token shapes from raw process stdout/stderr
 * and returned error messages before logging, writing transcripts, or returning to callers.
 */

import { err } from "../../../shared/result.ts";
import { holdsCredential, scrubCredentials } from "../adapter-security.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";

export interface SecretScrubMiddlewareOptions {
  readonly extraSecrets?: readonly string[];
}

/**
 * Collect unique non-empty secret strings from invocation context and options.
 */
function collectSecrets(
  ctxSecrets: readonly string[],
  credentialValue: string,
  extraSecrets: readonly string[] | undefined,
): readonly string[] {
  const unique = new Set<string>();
  for (const value of [
    ...ctxSecrets,
    credentialValue,
    ...(extraSecrets ?? []),
  ]) {
    if (typeof value === "string" && value.length > 0) {
      unique.add(value);
    }
  }
  return Object.freeze([...unique]);
}

/**
 * Compose credential redaction around process execution and result return.
 * Scrubs `ctx.rawExecution` (`stdout` / `stderr`) on the return path so downstream
 * middlewares (transcript writers, stream parsers, telemetry) never observe raw secrets.
 */
export function withSecretScrub(
  options: SecretScrubMiddlewareOptions = {},
): AgentMiddleware {
  return async function secretScrubMiddleware(ctx, next) {
    const secrets = collectSecrets(
      ctx.secretValues,
      ctx.request.credential.value,
      options.extraSecrets,
    );
    ctx.secretValues = secrets;

    const result = await next(ctx);

    if (ctx.rawExecution !== undefined) {
      ctx.metadata.rawTranscriptClean = !holdsCredential(
        ctx.rawExecution.stdout,
        secrets,
      );
      ctx.rawExecution = Object.freeze({
        ...ctx.rawExecution,
        stdout: scrubCredentials(ctx.rawExecution.stdout, secrets),
        stderr: scrubCredentials(ctx.rawExecution.stderr, secrets),
      });
    }

    if (!result.ok) {
      const scrubbedMessage = scrubCredentials(result.error.message, secrets);
      if (scrubbedMessage !== result.error.message) {
        return err({
          code: result.error.code,
          message: scrubbedMessage,
          retryable: result.error.retryable,
        });
      }
    }

    return result;
  };
}
