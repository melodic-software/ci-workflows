import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { checkKnip } from "./tools/knip.mjs";

export const locate = (findings) => findings.map(({ file, code }) => `${file} ${code}`).sort();

export function runKnip({ dir, gitEnv }, options = {}) {
  const logs = [];
  const result = checkKnip({
    rootDir: dir,
    env: gitEnv,
    mode: "auto",
    snapshot: createRepoSnapshot(dir, "HEAD", { skippedFolders: ["fixtures", "vendor"] }),
    log: (line) => logs.push(line),
    ...options,
  });
  return { result, logs };
}
