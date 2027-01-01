import { execFileSync } from "node:child_process";
import { enableCompileCache } from "node:module";
import path from "node:path";
import process from "node:process";

import { COMMAND_MODULE_SPECS } from "./command-modules.ts";

const { needsPackages, runsAgent } =
  COMMAND_MODULE_SPECS[process.env.AUTOMATION_COMMAND ?? ""] ?? {};

const INSTALLER_VARIABLES =
  /^(?:PATH|HOME|TMPDIR|RUNNER_TEMP|AUTOMATION_RUNTIME_DEPS_CACHE_DIR|AUTOMATION_CORE_ACTION_ROOT|NODE_EXTRA_CA_CERTS|NODE_DISABLE_COMPILE_CACHE|(?:HTTPS?|NO)_PROXY)$/iu;
const withoutCredentials = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => INSTALLER_VARIABLES.test(name)));

if (needsPackages) {
  const depsDir = execFileSync("bash", [path.join(import.meta.dirname, "ensure-runtime-deps.sh")], {
    encoding: "utf8",
    env: withoutCredentials(process.env),
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  if (depsDir) process.env.AUTOMATION_CORE_DEPS_DIR = depsDir;
}

if (!runsAgent && process.env.RUNNER_TEMP) {
  enableCompileCache(path.join(process.env.RUNNER_TEMP, "automation-core-compile-cache"));
}

const { runFromEnvironment } = await import("./cli.ts");
await runFromEnvironment();
