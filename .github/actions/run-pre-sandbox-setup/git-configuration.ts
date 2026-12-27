import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CheckoutRepository } from "#automation-core/agent-execution/isolated-git";

const SHARED_CONFIGURATION = ["config", "hooks", "info"] as const;
const USER_CONFIGURATION_FILES = [".config/git/config", ".gitconfig"] as const;

function copyEntry(source: string, target: string): void {
  if (fs.lstatSync(source, { throwIfNoEntry: false })) {
    fs.cpSync(source, target, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  }
}

function createSetupHome(snapshot: string, home: string): string {
  const setupHome = path.join(snapshot, "home");
  fs.mkdirSync(setupHome);
  const includes = USER_CONFIGURATION_FILES.map(
    (name) => `[include]\n\tpath = ${JSON.stringify(path.join(home, name))}\n`,
  );
  fs.writeFileSync(path.join(setupHome, ".gitconfig"), includes.join(""));
  return setupHome;
}

export async function withDisposableGitConfiguration<T>(
  repository: CheckoutRepository,
  home: string,
  setup: (env: Readonly<Record<string, string>>) => T,
): Promise<T> {
  const entries = [
    ...SHARED_CONFIGURATION.map((name) => path.join(repository.commonDir, name)),
    path.join(repository.gitDir, "config.worktree"),
  ];
  const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), "setup-git-configuration-"));
  try {
    const setupHome = createSetupHome(snapshot, home);
    for (const entry of entries) {
      copyEntry(entry, path.join(snapshot, path.basename(entry)));
    }
    try {
      return await setup({ HOME: setupHome });
    } finally {
      for (const entry of entries) {
        fs.rmSync(entry, { recursive: true, force: true });
        copyEntry(path.join(snapshot, path.basename(entry)), entry);
      }
    }
  } finally {
    fs.rmSync(snapshot, { recursive: true, force: true });
  }
}
