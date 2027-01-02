import type { HarnessId } from "#shared/kernel/index.ts";

import { DEFAULT_HARNESS_REGISTRY, type HarnessRegistry } from "./harnesses/registry.ts";
import type { HarnessDriver } from "./harnesses/types.ts";
import {
  type ParsedStreamResult,
  parseJsonLinesStream,
  type StreamEventHandler,
} from "./stream-state.ts";
import type { TransportResponse } from "./transport.ts";

export type { ParsedStreamResult };

export interface ParseAgentStreamOptions {
  readonly harness?: HarnessId | string | undefined;
  readonly driver?: HarnessDriver | undefined;
  readonly registry?: HarnessRegistry | undefined;
  readonly handleEvent?: StreamEventHandler | undefined;
  readonly lastResult?: TransportResponse["lastResult"];
}

export function parseAgentStream(
  stdout: string,
  stdoutCut = false,
  options: ParseAgentStreamOptions = {},
): ParsedStreamResult {
  const registry = options.registry ?? DEFAULT_HARNESS_REGISTRY;
  if (options.handleEvent !== undefined) {
    const harness = (options.harness ??
      options.driver?.id ??
      registry.defaultHarnessId) as HarnessId;
    return parseJsonLinesStream(stdout, stdoutCut, { harness, handleEvent: options.handleEvent });
  }
  const driver = options.driver ?? registry.getDriver(options.harness ?? registry.defaultHarnessId);
  const parsed = driver.parseStream(stdout, stdoutCut, options.lastResult === "kept");
  return options.lastResult === "lost"
    ? Object.freeze({ ...parsed, structuredOutput: undefined })
    : parsed;
}
