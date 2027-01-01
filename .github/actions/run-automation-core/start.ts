import { execFileSync } from "node:child_process";
import { enableCompileCache } from "node:module";
import path from "node:path";
import process from "node:process";

import { COMMAND_MODULE_SPECS } from "./command-modules.ts";

const { needsPackages, runsAgent } =
  COMMAND_MODULE_SPECS[process.env.AUTOMATION_COMMAND ?? ""] ?? {};

if (needsPackages) {
  const depsDir = execFileSync("bash", [path.join(import.meta.dirname, "ensure-runtime-deps.sh")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  if (depsDir) process.env.AUTOMATION_CORE_DEPS_DIR = depsDir;
}

// A later step would run what an agent writes to this cache. So a job that runs an agent sets
// NODE_DISABLE_COMPILE_CACHE, which also turns the cache off for the steps after the agent.
if (!runsAgent && process.env.RUNNER_TEMP) {
  enableCompileCache(path.join(process.env.RUNNER_TEMP, "automation-core-compile-cache"));
}

const { runFromEnvironment } = await import("./cli.ts");
await runFromEnvironment();
