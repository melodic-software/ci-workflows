import path from "node:path";

import {
  type CheckoutRepository,
  locateRepository,
  withIsolatedGit,
} from "#automation-core/agent-execution/isolated-git";

import { captureGitConfiguration } from "./git-configuration.ts";

const MAX_LISTED_CHANGES = 20;

export interface TrustedCheckout {
  readonly checkout: string;
  readonly trustedRef: string;
  readonly home: string;
}

async function openTrustedRepository({
  checkout,
  trustedRef,
}: TrustedCheckout): Promise<CheckoutRepository> {
  const repository = await locateRepository(checkout);
  if (repository?.head === undefined || repository.head !== trustedRef) {
    throw new Error(
      `setup.preSandboxCommand runs only on the trusted default-branch commit "${trustedRef}", but the checkout is at "${repository?.head ?? "no commit"}"`,
    );
  }
  return repository;
}

async function assertUnchanged(repository: CheckoutRepository, problem: string): Promise<void> {
  const status = await withIsolatedGit(repository, "head", (git) => git(["status", "--porcelain"]));
  if (status.exitCode !== 0) {
    throw new Error("setup.preSandboxCommand: git could not read the status of the checkout");
  }
  const changes = status.stdout.split("\n").filter(Boolean);
  if (changes.length > 0) {
    const unlisted = changes.length - MAX_LISTED_CHANGES;
    const listed = changes.slice(0, MAX_LISTED_CHANGES).join(", ");
    throw new Error(`${problem}: ${listed}${unlisted > 0 ? `, and ${String(unlisted)} more` : ""}`);
  }
}

function runWithDisposableGitConfiguration<T>(
  repository: CheckoutRepository,
  home: string,
  setup: (env: Readonly<Record<string, string>>) => T,
): T {
  const configuration = captureGitConfiguration(path.dirname(repository.index), home);
  try {
    return setup(configuration.env);
  } finally {
    configuration.restore();
  }
}

/** Runs `setup` on the unchanged trusted commit, and leaves behind only files that this commit ignores. */
export async function withTrustedCheckout<T>(
  trusted: TrustedCheckout,
  setup: (env: Readonly<Record<string, string>>) => T,
): Promise<T> {
  const repository = await openTrustedRepository(trusted);
  await assertUnchanged(
    repository,
    "setup.preSandboxCommand refuses a checkout that differs from the trusted default-branch commit",
  );
  const result = runWithDisposableGitConfiguration(repository, trusted.home, setup);
  await assertUnchanged(
    repository,
    "setup.preSandboxCommand changed files that Git does not ignore. Fix: write only to paths that the default branch lists in .gitignore",
  );
  return result;
}
