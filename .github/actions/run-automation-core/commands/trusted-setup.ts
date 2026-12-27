import { execFileSync } from "node:child_process";

import { readSetupScript } from "#actions/run-pre-sandbox-setup/setup-script.ts";
import type { SetupConfig } from "#automation-core/config";

const GIT_TIMEOUT_MS = 5_000;

export interface TrustedSetup {
  readonly preSandboxCommand: string;
  readonly scriptSha256: string;
  readonly trustedRef: string;
  readonly installPlaywright: boolean;
}

export const NO_SETUP: TrustedSetup = Object.freeze({
  preSandboxCommand: "",
  scriptSha256: "",
  trustedRef: "",
  installPlaywright: false,
});

function readCheckedOutCommit(checkout: string): string {
  return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  }).trim();
}

/** Pins the setup command to the commit in `checkout`, which the caller checked out from the default branch. */
export function resolveTrustedSetup(
  checkout: string,
  { preSandboxCommand, installPlaywright }: SetupConfig,
): TrustedSetup {
  if (preSandboxCommand === undefined) {
    return { ...NO_SETUP, installPlaywright };
  }
  return {
    preSandboxCommand,
    scriptSha256: readSetupScript(checkout, preSandboxCommand).sha256,
    trustedRef: readCheckedOutCommit(checkout),
    installPlaywright,
  };
}
