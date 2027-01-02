import {
  type CheckoutRepository,
  locateRepository,
  withIsolatedGit,
} from "#automation-core/agent-execution/isolated-git";

import { withDisposableGitConfiguration } from "./git-configuration.ts";

const MAX_LISTED_CHANGES = 20;
const STATUS_ARGS = ["status", "--porcelain", "--ignore-submodules=dirty"] as const;

interface TrustedCheckout {
  readonly checkout: string;
  readonly trustedRef: string;
  readonly home: string;
  readonly setupHome: string;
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

async function assertUnchanged(
  repository: CheckoutRepository,
  phase: "before" | "after",
): Promise<void> {
  const status = await withIsolatedGit(repository, "fresh-index", (git) =>
    git(phase === "before" ? [...STATUS_ARGS, "--ignored"] : STATUS_ARGS),
  );
  const staged = await withIsolatedGit(repository, "checkout-index", (git) =>
    git(["diff", "--cached", "--name-only", "HEAD"]),
  );
  if (status.exitCode !== 0 || staged.exitCode !== 0) {
    throw new Error("setup.preSandboxCommand: git could not read the status of the checkout");
  }
  const changes = (status.stdout || staged.stdout).split("\n").filter(Boolean);
  if (changes.length > 0) {
    const problem =
      phase === "before"
        ? "setup.preSandboxCommand refuses a checkout that differs from the trusted default-branch commit"
        : "setup.preSandboxCommand changed files that Git does not ignore. Fix: write only to paths that the default branch lists in .gitignore";
    const unlisted = changes.length - MAX_LISTED_CHANGES;
    const listed = changes.slice(0, MAX_LISTED_CHANGES).join(", ");
    throw new Error(`${problem}: ${listed}${unlisted > 0 ? `, and ${String(unlisted)} more` : ""}`);
  }
}

export async function withTrustedCheckout<T>(
  trusted: TrustedCheckout,
  setup: (env: Readonly<Record<string, string>>) => T,
): Promise<T> {
  const repository = await openTrustedRepository(trusted);
  await assertUnchanged(repository, "before");
  const result = await withDisposableGitConfiguration(repository, trusted, setup);
  await assertUnchanged(repository, "after");
  await openTrustedRepository(trusted);
  return result;
}
