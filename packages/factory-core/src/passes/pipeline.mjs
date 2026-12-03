/**
 * Direct Decorator/Pipeline runner for vertical-sliced StageHandlers.
 * Zero MediatR ceremony, zero command-calling-command indirection.
 */

import { err } from "../ir/result.mjs";
import { assertSoundStageReport } from "./soundness.mjs";

/** @typedef {import("../types.js").Result<import("../types.js").StageReport>} StageResult */
/** @typedef {import("../types.js").StageContext} StageContext */
/** @typedef {import("../types.js").StageHandler} StageHandler */
/** @typedef {import("../types.js").StageMiddleware} StageMiddleware */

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
      const outcome = await handler.execute(ctx);
      if (outcome.ok) {
        assertSoundStageReport(outcome.value, { requireRunProvenErrors });
      }
      return outcome;
    }
    return middleware(ctx, () => dispatch(position + 1));
  }

  return dispatch(0);
}
