import { execFileSync } from "node:child_process";
import path from "node:path";

import { resolveBiomeInvocation } from "./tools/biome.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { checkKnip } from "./tools/knip.mjs";

export const locate = (findings) => findings.map(({ file, code }) => `${file} ${code}`).sort();

export function runKnip({ dir, gitEnv }, options = {}) {
  const logs = [];
  const result = checkKnip({
    rootDir: dir,
    env: gitEnv,
    mode: "auto",
    snapshot: createRepoSnapshot(dir, "HEAD"),
    log: (line) => logs.push(line),
    ...options,
  });
  return { result, logs };
}

export function runPrintedBiomeFix({ dir, standardsDir, gitEnv }, { message }) {
  const [biome] = resolveBiomeInvocation(dir, standardsDir, gitEnv).cmd;
  const [, fix] = /`(.*)`/u.exec(message) ?? [];
  execFileSync("bash", ["-ec", fix], {
    cwd: dir,
    env: {
      ...gitEnv,
      PATH: [path.dirname(biome), gitEnv.PATH].join(path.delimiter),
      STANDARDS_DIR: standardsDir,
    },
  });
}
