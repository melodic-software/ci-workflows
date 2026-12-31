import { MAX_RESULT_LINE_BYTES } from "../constants.ts";
import type { TransportResponse } from "../transport.ts";
import type { ExecutionMiddleware } from "./types.ts";

function addResultLine(response: TransportResponse, resultLine: string): TransportResponse {
  const { stdout } = response;
  return Object.freeze({
    ...response,
    stdout: stdout.includes(resultLine) ? stdout : `${stdout}\n${resultLine}\n`,
    resultKept: true,
  });
}

export const withResultLine: ExecutionMiddleware = async (ctx, next) => {
  const isResultLine = ctx.driver?.isResultLine;
  if (isResultLine === undefined) return next();
  const { onStdoutLine } = ctx.transportRequest;
  let resultLine: string | undefined;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    onStdoutLine: (line: string) => {
      const mayBeLaterResult = Buffer.byteLength(line) > MAX_RESULT_LINE_BYTES;
      if (mayBeLaterResult) resultLine = undefined;
      else if (isResultLine(line)) resultLine = line;
      onStdoutLine?.(line);
    },
  });
  await next();
  if (ctx.transportResponse?.outputCut === "stdout" && resultLine !== undefined) {
    ctx.transportResponse = addResultLine(ctx.transportResponse, resultLine);
  }
};
