/**
 * Host checks run-factory-core makes before a ClaudeAdapter leg, mirroring run-claude-cli's
 * lane-sandbox.cjs and lane-config.cjs: the adapter runs in sandbox mode `external`, so Claude Code's
 * own sandbox is its only isolation, and the read block it sets needs a CLI that honors it.
 */

import { spawnSync } from "node:child_process";
import { cliSupportsReadBlock, READ_BLOCK_MIN_CLI } from "./runner-root.ts";

const BWRAP_PROBE = ["--unshare-pid", "--dev-bind", "/", "/", "true"];

/**
 * @typedef {(command: string, args: readonly string[], options: { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) => { error?: (Error & { code?: string }) | undefined, status: number | null, stdout?: string | null }} PreflightSpawn
 */

/**
 * Return a failure for a host that cannot run a ClaudeAdapter leg safely, or undefined when it can.
 * @param {string} binary Claude Code CLI to check.
 * @param {PreflightSpawn} [spawn]
 * @returns {{ code: "sandbox-unavailable" | "install-failed", message: string } | undefined}
 */
export function claudeHostProblem(binary, spawn = spawnSync) {
  /** @param {string} command @param {readonly string[]} args */
  const run = (command, args) =>
    spawn(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  const bwrap = run("bwrap", BWRAP_PROBE);
  if (bwrap.error !== undefined || bwrap.status !== 0) {
    return {
      code: "sandbox-unavailable",
      message: `bwrap ${BWRAP_PROBE.join(" ")} failed (${bwrap.error?.code ?? `exit ${bwrap.status}`}): Claude Code's sandbox needs bubblewrap with PID namespaces (see .github/actions/install-subprocess-isolation)`,
    };
  }
  const socat = run("socat", ["-V"]);
  if (socat.error !== undefined || socat.status !== 0) {
    return {
      code: "sandbox-unavailable",
      message: `socat is missing or does not run (${socat.error?.code ?? `exit ${socat.status}`}): Claude Code's sandbox needs it for its network proxy`,
    };
  }
  const cli = run(binary, ["--version"]);
  const version =
    cli.error === undefined && cli.status === 0
      ? (String(cli.stdout ?? "")
          .trim()
          .split(/\s+/u)[0] ?? "")
      : "";
  if (!cliSupportsReadBlock(version)) {
    return {
      code: "install-failed",
      message: `ClaudeAdapter blocks reads outside the working directory, which needs Claude Code ${READ_BLOCK_MIN_CLI.join(".")} or later; ${binary} --version gave ${JSON.stringify(version)}`,
    };
  }
  return undefined;
}
