/**
 * Direct Decorator/Pipeline runner for vertical-sliced StageHandlers.
 * Executes handlers directly without mediator or command-calling-command indirection.
 */

import { err } from "../../shared/result.ts";
import type {
  Result,
  StageContext,
  StageHandler,
  StageMiddleware,
  StageReport,
} from "../../shared/types.ts";
import { assertSoundStageReport } from "./soundness-guards.ts";

/**
 * Execute a StageHandler wrapped in an ordered middleware chain.
 * Runs the self-checking soundness invariant on every successful StageReport.
 */
export async function runPipeline({
  handler,
  middlewares = [],
  ctx,
  requireRunProvenErrors = false,
}: {
  readonly handler: StageHandler;
  readonly middlewares?: readonly StageMiddleware[];
  readonly ctx: StageContext;
  readonly requireRunProvenErrors?: boolean;
}): Promise<Result<StageReport>> {
  let index = -1;

  async function dispatch(position: number): Promise<Result<StageReport>> {
    if (position <= index) {
      return err({
        code: "infra",
        message: `middleware at index ${position} called next() more than once`,
        retryable: false,
      });
    }
    index = position;
    const middleware = middlewares[position];
    if (middleware === undefined) {
      return handler.execute(ctx);
    }
    return middleware(ctx, () => dispatch(position + 1));
  }

  const outcome = await dispatch(0);
  if (outcome.ok) {
    assertSoundStageReport(outcome.value, { requireRunProvenErrors });
  }
  return outcome;
}
