/**
 * Process runner binding signal handlers for the `automation-console` CLI entrypoint.
 */

import process from "node:process";
import { runCli } from "./cli.ts";

/** Run the `automation-console` CLI entrypoint process and bind shutdown signals. */
export async function runConsoleCliProcess(
  argv: readonly string[],
): Promise<void> {
  try {
    const result = await runCli(argv);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
    const closeServer = result.close;
    if (closeServer) {
      const shutdown = () => {
        void closeServer().finally(() => {
          process.exit(0);
        });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    }
  } catch (error) {
    process.stderr.write(
      `automation-console: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
