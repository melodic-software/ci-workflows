import { MAX_RESULT_LINE_BYTES } from "../constants.ts";
import type { TransportResponse } from "../transport.ts";
import type { ExecutionMiddleware } from "./types.ts";

function addResultLine(
  response: TransportResponse,
  resultLine: string,
  isResultLine: (line: string) => boolean,
): TransportResponse {
  const { stdout } = response;
  const lastStored = stdout.split("\n").findLast((line) => isResultLine(line));
  return Object.freeze({
    ...response,
    stdout: lastStored === resultLine ? stdout : `${stdout}\n${resultLine}\n`,
    lastResult: "kept",
  });
}

export const withResultLine: ExecutionMiddleware = async (ctx, next) => {
  const isResultLine = ctx.driver?.isResultLine;
  if (isResultLine === undefined) return next();
  const { onStdoutLine } = ctx.transportRequest;
  let last: { readonly resultLine: string | undefined } | undefined;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    onStdoutLine: (line: string) => {
      const mayBeLaterResult = Buffer.byteLength(line) > MAX_RESULT_LINE_BYTES;
      if (mayBeLaterResult) last = { resultLine: undefined };
      else if (isResultLine(line)) last = { resultLine: line };
      onStdoutLine?.(line);
    },
  });
  await next();
  if (ctx.transportResponse?.outputCut !== "stdout" || last === undefined) return;
  ctx.transportResponse =
    last.resultLine === undefined
      ? Object.freeze({ ...ctx.transportResponse, lastResult: "lost" })
      : addResultLine(ctx.transportResponse, last.resultLine, isResultLine);
};
