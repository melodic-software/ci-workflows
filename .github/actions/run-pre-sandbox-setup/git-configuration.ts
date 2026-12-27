import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Git runs what these name: hooks, filters and monitors.
// https://git-scm.com/docs/gitrepository-layout
const REPOSITORY_CONFIGURATION = ["config", "config.worktree", "hooks", "info"] as const;

const USER_CONFIGURATION_FILES = [".config/git/config", ".gitconfig"] as const;

export interface GitConfigurationSnapshot {
  readonly env: Readonly<Record<string, string>>;
  readonly restore: () => void;
}

function replaceEntry(source: string, target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
  if (fs.existsSync(source)) {
    fs.cpSync(source, target, { recursive: true, preserveTimestamps: true });
  }
}

function writeDisposableUserConfiguration(file: string, home: string): void {
  const includes = USER_CONFIGURATION_FILES.map(
    (name) => `[include]\n\tpath = ${JSON.stringify(path.join(home, name))}\n`,
  );
  fs.writeFileSync(file, includes.join(""));
}

export function captureGitConfiguration(gitDir: string, home: string): GitConfigurationSnapshot {
  const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), "setup-git-configuration-"));
  const userConfiguration = path.join(snapshot, "user-configuration");
  writeDisposableUserConfiguration(userConfiguration, home);
  for (const name of REPOSITORY_CONFIGURATION) {
    replaceEntry(path.join(gitDir, name), path.join(snapshot, name));
  }
  return {
    env: { GIT_CONFIG_GLOBAL: userConfiguration },
    restore: () => {
      for (const name of REPOSITORY_CONFIGURATION) {
        replaceEntry(path.join(snapshot, name), path.join(gitDir, name));
      }
      fs.rmSync(snapshot, { recursive: true, force: true });
    },
  };
}
