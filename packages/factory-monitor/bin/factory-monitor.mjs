#!/usr/bin/env node
import process from "node:process";
import { runCli } from "../src/cli.mjs";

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
