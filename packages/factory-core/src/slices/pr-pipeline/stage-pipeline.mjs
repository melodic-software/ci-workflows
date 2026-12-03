/**
 * Direct Decorator/Pipeline runner for vertical-sliced StageHandlers.
 * Executes handlers directly without mediator or command-calling-command indirection.
 */

import { err } from "../../shared/result.mjs";
import { assertSoundStageReport } from "./soundness-guards.mjs";

/** @typedef {import("../../shared/types.js").Result<import("../../shared/types.js").StageReport>} StageResult */
/** @typedef {import("../../shared/types.js").StageContext} StageContext */
/** @typedef {import("../../shared/types.js").StageHandler} StageHandler */
/** @typedef {import("../../shared/types.js").StageMiddleware} StageMiddleware */

/**
 * Execute a StageHandler wrapped in an ordered middleware chain.
 * Runs the self-checking soundness invariant on every successful StageReport.
 * @param {{
 *   readonly handler: StageHandler;
 *   readonly middlewares?: readonly StageMiddleware[];
 *   readonly ctx: StageContext;
 *   readonly requireRunProvenErrors?: boolean;
 * }} params
 * @returns {Promise<StageResult>}
 */
export async function runPipeline({
  handler,
  middlewares = [],
  ctx,
  requireRunProvenErrors = false,
}) {
  let index = -1;

  /** @param {number} position @returns {Promise<StageResult>} */
  async function dispatch(position) {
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
