#!/usr/bin/env node
import { registerHooks } from "node:module";
import process from "node:process";

const WORKSPACE_FALLBACKS = new Map([
  [
    "@melodic-software/factory-core",
    new URL("../../factory-core/src/index.mjs", import.meta.url).href,
  ],
  [
    "@melodic-software/factory-core/config-resolver",
    new URL("../../factory-core/src/slices/config/index.mjs", import.meta.url)
      .href,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const fallbackUrl = WORKSPACE_FALLBACKS.get(specifier);
      if (
        fallbackUrl !== undefined &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_MODULE_NOT_FOUND"
      ) {
        return { url: fallbackUrl, shortCircuit: true };
      }
      throw error;
    }
  },
});

const { runCli } = await import("../src/cli.ts");

try {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
  if (result.close) {
    const shutdown = () => {
      void result.close?.().finally(() => {
        process.exit(0);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
} catch (error) {
  process.stderr.write(
    `factory-monitor: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
