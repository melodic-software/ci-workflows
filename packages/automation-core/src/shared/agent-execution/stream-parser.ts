import type { HarnessId } from "#shared/kernel/index.ts";

import { DEFAULT_HARNESS_REGISTRY, type HarnessRegistry } from "./harnesses/registry.ts";
import type { HarnessDriver } from "./harnesses/types.ts";
import {
  type ParsedStreamResult,
  parseJsonLinesStream,
  type StreamEventHandler,
} from "./stream-state.ts";

export type { ParsedStreamResult };

export interface ParseAgentStreamOptions {
  readonly harness?: HarnessId | string | undefined;
  readonly driver?: HarnessDriver | undefined;
  readonly registry?: HarnessRegistry | undefined;
  readonly handleEvent?: StreamEventHandler | undefined;
  readonly resultKept?: boolean | undefined;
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
  return driver.parseStream(stdout, stdoutCut, options.resultKept);
}
